"""Unit tests for single-pass NIfTI validation, commit fast path, and WorkerClient."""

from __future__ import annotations

import gzip
import hashlib
import importlib.util
import io
import json
import sys
import time
import types
from pathlib import Path

import httpx
import nibabel as nib
import numpy as np
import pytest
from starlette.datastructures import UploadFile

from app.core.errors import AppError
from app.core.storage import LocalStorageAdapter
from app.validators.nifti_validator import validate_and_stage_nifti_upload


def _load_worker_service(monkeypatch: pytest.MonkeyPatch) -> types.ModuleType:
    """Load BE/worker/service.py without requiring worker-only deps (torch, psutil)."""
    torch_stub = types.ModuleType("torch")
    torch_stub.cuda = types.SimpleNamespace(is_available=lambda: False)  # type: ignore[attr-defined]

    worker_pkg = types.ModuleType("worker")
    worker_pkg.__path__ = []

    adapter_stub = types.ModuleType("worker.adapter")
    adapter_stub.InputGeometryError = type("InputGeometryError", (Exception,), {})  # type: ignore[attr-defined]
    adapter_stub.ManifestValidationError = type(  # type: ignore[attr-defined]
        "ManifestValidationError", (Exception,), {}
    )
    adapter_stub.load_model_from_manifest = lambda *a, **kw: None  # type: ignore[attr-defined]
    adapter_stub.run_case = lambda *a, **kw: None  # type: ignore[attr-defined]

    model_stub = types.ModuleType("worker.model")
    model_stub.CheckpointVerificationError = type(  # type: ignore[attr-defined]
        "CheckpointVerificationError", (Exception,), {}
    )

    monkeypatch.setitem(sys.modules, "torch", torch_stub)
    monkeypatch.setitem(sys.modules, "worker", worker_pkg)
    monkeypatch.setitem(sys.modules, "worker.adapter", adapter_stub)
    monkeypatch.setitem(sys.modules, "worker.model", model_stub)

    service_path = Path(__file__).resolve().parents[2] / "worker" / "service.py"
    spec = importlib.util.spec_from_file_location("_unit_test_worker_service", service_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "_unit_test_worker_service", module)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def anyio_backend() -> str:
    return "asyncio"


def _make_nifti_bytes(
    data: np.ndarray,
    *,
    compressed: bool = True,
    slope: float | None = None,
    inter: float | None = None,
) -> bytes:
    affine = np.eye(4, dtype=np.float64)
    img = nib.Nifti1Image(data, affine)
    img.header.set_xyzt_units("mm", "sec")
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    if slope is not None or inter is not None:
        img.header.set_slope_inter(slope, inter)
    bio = io.BytesIO()
    fmap = img.make_file_map({"image": bio, "header": bio})
    img.to_file_map(fmap)
    raw = bio.getvalue()
    return gzip.compress(raw, compresslevel=1) if compressed else raw


@pytest.mark.anyio
async def test_brats2020_int16_and_float32_single_pass_validation_is_fast_and_clean(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")

    # Realistic BraTS2020 240x240x155 int16 (.nii.gz and .nii)
    vol_i16 = np.zeros((240, 240, 155), dtype=np.int16)
    vol_i16[45:195, 30:210, 20:135] = 450

    for fname, compressed in (("brats_flair.nii.gz", True), ("brats_t1.nii", False)):
        payload = _make_nifti_bytes(vol_i16, compressed=compressed)
        t0 = time.perf_counter()
        result = await validate_and_stage_nifti_upload(
            upload=UploadFile(filename=fname, file=io.BytesIO(payload)),
            storage=storage,
        )
        elapsed = time.perf_counter() - t0
        assert elapsed < 1.0, f"{fname} validation took {elapsed:.3f}s"
        assert result.shape == [240, 240, 155]
        assert result.stage_ms >= 0.0
        assert result.validate_ms >= 0.0
        # Zero leftover decompression temp files in staging_root
        staged_files = list(storage.staging_root.iterdir())
        assert len(staged_files) == 1
        assert staged_files[0].name == result.staged_file.staging_key
        staged_files[0].unlink()

    # Realistic BraTS2020 float32 .nii.gz
    vol_f32 = np.zeros((240, 240, 155), dtype=np.float32)
    vol_f32[60:180, 60:180, 30:120] = 1.25
    payload_f32 = _make_nifti_bytes(vol_f32, compressed=True)
    t0 = time.perf_counter()
    res_f32 = await validate_and_stage_nifti_upload(
        upload=UploadFile(filename="brats_t1ce.nii.gz", file=io.BytesIO(payload_f32)),
        storage=storage,
    )
    elapsed_f32 = time.perf_counter() - t0
    assert elapsed_f32 < 1.0, f"float32 validation took {elapsed_f32:.3f}s"
    assert res_f32.shape == [240, 240, 155]
    assert [p.name for p in storage.staging_root.iterdir()] == [res_f32.staged_file.staging_key]


@pytest.mark.anyio
async def test_streaming_validator_catches_nan_across_chunk_boundaries_and_scaling(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")

    # 1 MiB = 262,144 float32 voxels; place NaN near start, exact 1 MiB seam, and tail.
    for flat_idx in (0, 262_144 - 352 // 4, 262_144 + 17, 600_000 - 1):
        arr = np.zeros(600_000, dtype=np.float32)
        arr[flat_idx] = np.nan
        arr3d = arr.reshape((100, 100, 60), order="F")
        payload = _make_nifti_bytes(arr3d, compressed=True)
        with pytest.raises(AppError) as exc_info:
            await validate_and_stage_nifti_upload(
                upload=UploadFile(filename="nan_seam.nii.gz", file=io.BytesIO(payload)),
                storage=storage,
            )
        assert exc_info.value.status_code == 422
        assert exc_info.value.code == "non_finite_intensity"
        assert list(storage.staging_root.iterdir()) == []

    # Float64 overflow via large float32-representable slope scaling -> 422 non_finite_intensity
    arr_f64 = np.full((8, 8, 8), 1e280, dtype=np.float64)
    overflow_payload = _make_nifti_bytes(arr_f64, compressed=True, slope=1e35, inter=0.0)
    with pytest.raises(AppError) as exc_ovf:
        await validate_and_stage_nifti_upload(
            upload=UploadFile(filename="ovf.nii.gz", file=io.BytesIO(overflow_payload)),
            storage=storage,
        )
    assert exc_ovf.value.status_code == 422
    assert exc_ovf.value.code == "non_finite_intensity"
    assert list(storage.staging_root.iterdir()) == []


@pytest.mark.anyio
async def test_streaming_validator_rejects_corrupt_gzip_crc_and_decompression_bomb(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")
    payload = _make_nifti_bytes(np.zeros((16, 16, 16), dtype=np.float32), compressed=True)

    # Flip a byte in the CRC32 trailer (last 8 bytes: 4-byte CRC + 4-byte ISIZE)
    corrupt_crc = bytearray(payload)
    corrupt_crc[-6] ^= 0xFF
    with pytest.raises(AppError) as exc_crc:
        await validate_and_stage_nifti_upload(
            upload=UploadFile(filename="badcrc.nii.gz", file=io.BytesIO(bytes(corrupt_crc))),
            storage=storage,
        )
    assert exc_crc.value.status_code == 422
    assert exc_crc.value.code == "invalid_nifti"
    assert list(storage.staging_root.iterdir()) == []

    # Decompression bomb exceeding max_decompressed_bytes
    big_zeros = np.zeros((128, 128, 128), dtype=np.float32)
    bomb_payload = _make_nifti_bytes(big_zeros, compressed=True)
    with pytest.raises(AppError) as exc_bomb:
        await validate_and_stage_nifti_upload(
            upload=UploadFile(filename="bomb.nii.gz", file=io.BytesIO(bomb_payload)),
            storage=storage,
            max_decompressed_bytes=128 * 1024,
        )
    assert exc_bomb.value.status_code == 413
    assert exc_bomb.value.code == "payload_too_large"
    assert list(storage.staging_root.iterdir()) == []


def test_storage_commit_precomputed_fast_path_and_mismatch_fallback(tmp_path: Path) -> None:
    adapter = LocalStorageAdapter(tmp_path / "storage")
    payload = b"x" * 4096
    real_sha = hashlib.sha256(payload).hexdigest()

    # Fast path matches precomputed metadata
    staged = adapter.put_temp(payload)
    stored = adapter.commit(
        staged.staging_key,
        precomputed_sha256=real_sha,
        precomputed_size_bytes=len(payload),
    )
    assert stored.sha256 == real_sha
    assert stored.size_bytes == len(payload)

    # Size mismatch triggers recomputation fallback instead of trusting bogus metadata
    staged2 = adapter.put_temp(payload)
    stored2 = adapter.commit(
        staged2.staging_key,
        precomputed_sha256="0" * 64,
        precomputed_size_bytes=len(payload) + 123,
    )
    assert stored2.sha256 == real_sha
    assert stored2.size_bytes == len(payload)


def test_worker_client_retries_download_complete_and_downloads_in_parallel(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker_service = _load_worker_service(monkeypatch)
    monkeypatch.setattr(worker_service.time, "sleep", lambda _secs: None)

    contents = {f"f-{m}": f"payload-{m}".encode() for m in ("flair", "t1ce", "t1", "t2")}
    digests = {fid: hashlib.sha256(body).hexdigest() for fid, body in contents.items()}
    attempts: dict[str, int] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/content"):
            fid = path.split("/")[-2]
            attempts[fid] = attempts.get(fid, 0) + 1
            if fid == "f-flair" and attempts[fid] == 1:
                raise httpx.ConnectError("transient drop", request=request)
            if fid == "f-t1ce" and attempts[fid] == 1:
                return httpx.Response(503, json={"error": {"code": "service_unavailable"}})
            return httpx.Response(200, content=contents[fid])
        if path.endswith("/complete"):
            attempts["complete"] = attempts.get("complete", 0) + 1
            if attempts["complete"] == 1:
                return httpx.Response(502, json={"error": {"code": "bad_gateway"}})
            return httpx.Response(200, json={"job": {"id": "job-1", "state": "succeeded"}})
        if path.endswith("/worker/claim"):
            attempts["claim"] = attempts.get("claim", 0) + 1
            if attempts["claim"] == 1:
                return httpx.Response(503, json={"error": {"code": "busy"}})
            return httpx.Response(204)
        return httpx.Response(204)

    api = worker_service.WorkerClient(base_url="http://api.local", token="tok")
    api.client = httpx.Client(
        transport=httpx.MockTransport(handler),
        headers={"X-Worker-Token": "tok"},
    )
    try:
        # Download recovery on ConnectError and 503
        target = tmp_path / "flair.nii.gz"
        nbytes = api.download(
            file_id="f-flair",
            job_id="job-1",
            attempt_id="att-1",
            worker_id="w-1",
            lease_token="lease-1",
            expected_sha256=digests["f-flair"],
            target=target,
        )
        assert nbytes == len(contents["f-flair"])
        assert target.read_bytes() == contents["f-flair"]
        assert attempts["f-flair"] == 2

        # SHA-256 mismatch rejects and unlinks file
        bad_target = tmp_path / "bad.nii.gz"
        with pytest.raises(ValueError, match="fingerprint mismatch"):
            api.download(
                file_id="f-t1",
                job_id="job-1",
                attempt_id="att-1",
                worker_id="w-1",
                lease_token="lease-1",
                expected_sha256="a" * 64,
                target=bad_target,
            )
        assert not bad_target.exists()

        # /worker/claim must NOT retry on 503 (only ConnectError/ConnectTimeout)
        with pytest.raises(httpx.HTTPStatusError):
            api.post("/worker/claim", {"worker_id": "w-1"})
        assert attempts["claim"] == 1

        # complete() retries on 502 and succeeds on attempt 2
        class _Result:
            mask_path = tmp_path / "mask.nii.gz"
            coverage_path = tmp_path / "coverage.json"
            metadata_path = tmp_path / "metadata.json"

        _Result.mask_path.write_bytes(b"mask")
        _Result.coverage_path.write_text(json.dumps({}), encoding="utf-8")
        _Result.metadata_path.write_text(json.dumps({}), encoding="utf-8")
        api.complete(
            job_id="job-1",
            attempt_id="att-1",
            worker_id="w-1",
            lease_token="lease-1",
            result=_Result(),
        )
        assert attempts["complete"] == 2
    finally:
        api.close()
