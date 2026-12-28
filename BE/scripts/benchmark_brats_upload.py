"""End-to-end throughput benchmark for BraTS2020 4-MRI and 5-file benchmark uploads."""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import io
import time
import uuid
from collections.abc import Iterator

import httpx
import nibabel as nib
import numpy as np


def _build_realistic_brats_dataset() -> tuple[dict[str, bytes], bytes]:
    """Generate realistic 240x240x155 BraTS2020 int16 MRI volumes and uint8 seg mask."""
    shape = (240, 240, 155)
    affine = np.array(
        [
            [1.0, 0.0, 0.0, -120.0],
            [0.0, 1.0, 0.0, -120.0],
            [0.0, 0.0, 1.0, -78.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )

    zz, yy, xx = np.ogrid[: shape[0], : shape[1], : shape[2]]
    brain_mask = (
        ((xx - 77.5) / 58.0) ** 2 + ((yy - 120.0) / 90.0) ** 2 + ((zz - 120.0) / 76.0) ** 2
    ) <= 1.0
    rng = np.random.default_rng(42)
    mri_raw: dict[str, bytes] = {}
    for mod, base_val in (("flair", 350), ("t1ce", 420), ("t1", 390), ("t2", 480)):
        arr = np.zeros(shape, dtype=np.int16)
        noise = rng.integers(0, 1800, size=int(brain_mask.sum()), dtype=np.int16)
        arr[brain_mask] = base_val + noise
        img = nib.Nifti1Image(arr, affine)
        img.header.set_xyzt_units("mm", "sec")
        img.set_qform(affine, code=1)
        img.set_sform(affine, code=1)
        bio = io.BytesIO()
        fmap = img.make_file_map({"image": bio, "header": bio})
        img.to_file_map(fmap)
        mri_raw[mod] = bio.getvalue()

    seg = np.zeros(shape, dtype=np.uint8)
    seg[100:135, 95:130, 65:90] = 2
    seg[108:127, 103:122, 70:85] = 1
    seg[112:123, 107:118, 74:81] = 4
    seg_img = nib.Nifti1Image(seg, affine)
    seg_img.header.set_xyzt_units("mm", "sec")
    seg_img.set_qform(affine, code=1)
    seg_img.set_sform(affine, code=1)
    seg_bio = io.BytesIO()
    seg_fmap = seg_img.make_file_map({"image": seg_bio, "header": seg_bio})
    seg_img.to_file_map(seg_fmap)
    return mri_raw, seg_bio.getvalue()


def _rate_limited_stream(data: bytes, bytes_per_sec: float) -> Iterator[bytes]:
    chunk_size = 65536
    start = time.perf_counter()
    sent = 0
    for offset in range(0, len(data), chunk_size):
        chunk = data[offset : offset + chunk_size]
        yield chunk
        sent += len(chunk)
        if bytes_per_sec > 0:
            expected = sent / bytes_per_sec
            delay = expected - (time.perf_counter() - start)
            if delay > 0:
                time.sleep(delay)


def _login(client: httpx.Client, base_url: str, username: str, password: str) -> str:
    resp = client.post(
        f"{base_url}/api/v1/auth/login",
        json={"username": username, "password": password},
    )
    resp.raise_for_status()
    return str(resp.json()["access_token"])


def _compress_parallel(raw_map: dict[str, bytes]) -> tuple[dict[str, bytes], float]:
    t0 = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(raw_map)) as pool:
        futs = {
            k: pool.submit(gzip.compress, v, 6)
            for k, v in raw_map.items()
        }
        out = {k: fut.result() for k, fut in futs.items()}
    return out, time.perf_counter() - t0


def _build_multipart_bytes(
    fields: dict[str, str],
    files: list[tuple[str, str, str, bytes]],
) -> tuple[bytes, str]:
    boundary = f"----btsbench{uuid.uuid4().hex}"
    buf = io.BytesIO()
    for name, value in fields.items():
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        buf.write(f"{value}\r\n".encode())
    for field_name, filename, content_type, content in files:
        buf.write(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
        buf.write(disp.encode())
        buf.write(f"Content-Type: {content_type}\r\n\r\n".encode())
        buf.write(content)
        buf.write(b"\r\n")
    buf.write(f"--{boundary}--\r\n".encode())
    return buf.getvalue(), f"multipart/form-data; boundary={boundary}"


def main() -> int:
    parser = argparse.ArgumentParser(description="Benchmark BraTS2020 uploads against BTS API.")
    parser.add_argument("--base-url", default="http://127.0.0.1:18080")
    parser.add_argument("--doctor-user", default="bench_doc")
    parser.add_argument("--doctor-pass", default="BenchPass123!")
    parser.add_argument("--admin-user", default="bench_admin")
    parser.add_argument("--admin-pass", default="BenchPass123!")
    parser.add_argument("--worker-id", default="bench-worker-1")
    parser.add_argument("--rate-limit-mbps", type=float, default=0.0)
    parser.add_argument("--limit-seconds", type=float, default=10.0)
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    print("Generating realistic BraTS2020 240x240x155 dataset in memory...")
    mri_raw, seg_raw = _build_realistic_brats_dataset()
    raw_4_total = sum(len(v) for v in mri_raw.values())
    raw_5_total = raw_4_total + len(seg_raw)

    gz_4, comp_4_s = _compress_parallel(mri_raw)
    gz_5, comp_5_s = _compress_parallel({**mri_raw, "seg": seg_raw})
    gz_4_total = sum(len(v) for v in gz_4.values())
    gz_5_total = sum(len(v) for v in gz_5.values())

    print(
        f"4-MRI: raw={raw_4_total / 1048576:.2f} MiB -> gz={gz_4_total / 1048576:.2f} MiB "
        f"({(1 - gz_4_total / raw_4_total) * 100:.1f}% saved) in {comp_4_s:.2f}s"
    )
    print(
        f"5-File: raw={raw_5_total / 1048576:.2f} MiB -> gz={gz_5_total / 1048576:.2f} MiB "
        f"({(1 - gz_5_total / raw_5_total) * 100:.1f}% saved) in {comp_5_s:.2f}s"
    )

    total_bps = (args.rate_limit_mbps * 1_000_000 / 8.0) if args.rate_limit_mbps > 0 else 0.0
    if total_bps > 0:
        print(f"Simulated WAN uplink rate limit: {args.rate_limit_mbps:.1f} Mbps")

    timeout = httpx.Timeout(120.0, connect=10.0)
    with httpx.Client(timeout=timeout) as client:
        doc_tok = _login(client, base_url, args.doctor_user, args.doctor_pass)
        doc_headers = {"Authorization": f"Bearer {doc_tok}"}

        # Create patient & case for benchmark
        pat_resp = client.post(
            f"{base_url}/api/v1/patients",
            headers=doc_headers,
            json={
                "patient_code": f"BENCH-{uuid.uuid4().hex[:8]}",
                "full_name": "Benchmark BraTS2020",
                "birth_year": 1980,
                "sex": "unknown",
            },
        )
        pat_resp.raise_for_status()
        patient_id = pat_resp.json()["id"]

        case_resp = client.post(
            f"{base_url}/api/v1/patients/{patient_id}/cases",
            headers={**doc_headers, "Idempotency-Key": str(uuid.uuid4())},
            json={"study_date": "2026-12-01", "notes": "Benchmark"},
        )
        case_resp.raise_for_status()
        case_id = case_resp.json()["id"]

        # 1. Doctor 4-MRI parallel upload
        per_conn_bps = total_bps / 4.0 if total_bps > 0 else 0.0
        t_doc_start = time.perf_counter()

        def _upload_one(mod: str) -> tuple[str, float, str]:
            body, ctype = _build_multipart_bytes(
                {"modality": mod},
                [("file", f"brats_{mod}.nii.gz", "application/gzip", gz_4[mod])],
            )
            t0 = time.perf_counter()
            with httpx.Client(timeout=timeout) as c:
                r = c.post(
                    f"{base_url}/api/v1/cases/{case_id}/volumes",
                    headers={**doc_headers, "Content-Type": ctype},
                    content=_rate_limited_stream(body, per_conn_bps)
                    if per_conn_bps > 0
                    else body,
                )
                r.raise_for_status()
                return mod, time.perf_counter() - t0, r.headers.get("Server-Timing", "")

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(_upload_one, mod) for mod in ("flair", "t1ce", "t1", "t2")]
            doc_results = [fut.result() for fut in futs]
        doc_upload_s = time.perf_counter() - t_doc_start
        doc_e2e_s = comp_4_s + doc_upload_s

        print(f"Doctor 4-MRI upload: {doc_upload_s:.2f}s (with compress: {doc_e2e_s:.2f}s)")
        for mod, dur, st in doc_results:
            print(f"  [{mod}] {dur:.2f}s  Server-Timing: {st}")

        # 2. Admin 5-file benchmark upload
        admin_tok = _login(client, base_url, args.admin_user, args.admin_pass)
        admin_headers = {"Authorization": f"Bearer {admin_tok}"}
        bench_body, bench_ctype = _build_multipart_bytes(
            {
                "title": f"BraTS2020_Bench_{uuid.uuid4().hex[:6]}",
                "target_worker_id": args.worker_id,
            },
            [
                ("flair", "brats_flair.nii.gz", "application/gzip", gz_5["flair"]),
                ("t1ce", "brats_t1ce.nii.gz", "application/gzip", gz_5["t1ce"]),
                ("t1", "brats_t1.nii.gz", "application/gzip", gz_5["t1"]),
                ("t2", "brats_t2.nii.gz", "application/gzip", gz_5["t2"]),
                ("gt_mask", "brats_seg.nii.gz", "application/gzip", gz_5["seg"]),
            ],
        )
        t_bench_start = time.perf_counter()
        bench_resp = client.post(
            f"{base_url}/api/v1/admin/benchmarks",
            headers={**admin_headers, "Content-Type": bench_ctype},
            content=_rate_limited_stream(bench_body, total_bps) if total_bps > 0 else bench_body,
        )
        bench_resp.raise_for_status()
        bench_upload_s = time.perf_counter() - t_bench_start
        bench_e2e_s = comp_5_s + bench_upload_s
        bench_id = bench_resp.json()["id"]
        print(
            f"Admin 5-file benchmark upload: {bench_upload_s:.2f}s "
            f"(with compress: {bench_e2e_s:.2f}s)"
        )
        print(f"  Server-Timing: {bench_resp.headers.get('Server-Timing', '')}")

        # Clean up created resources
        client.delete(f"{base_url}/api/v1/admin/benchmarks/{bench_id}", headers=admin_headers)
        client.delete(f"{base_url}/api/v1/patients/{patient_id}", headers=doc_headers)

    if doc_e2e_s >= args.limit_seconds or bench_e2e_s >= args.limit_seconds:
        print(
            f"FAIL: exceeded {args.limit_seconds:.1f}s limit "
            f"(doc={doc_e2e_s:.2f}s, bench={bench_e2e_s:.2f}s)"
        )
        return 1
    print(f"PASS: both flows completed under {args.limit_seconds:.1f}s!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
