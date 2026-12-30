"""Unit and service-level tests for Layer 1 duplicate MRI volume content guard."""

from __future__ import annotations

import gzip
import io
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import nibabel as nib
import numpy as np
import pytest
from starlette.datastructures import UploadFile

from app.core.config import Settings
from app.core.errors import AppError
from app.core.storage import LocalStorageAdapter, StagedFile
from app.services.admin_benchmark_service import AdminBenchmarkService
from app.services.volume_service import VolumeService
from app.validators.nifti_validator import (
    ValidatedNiftiUpload,
    check_duplicate_benchmark_volumes,
    check_duplicate_volume_content,
    validate_and_stage_nifti_upload,
)


@pytest.fixture()
def anyio_backend() -> str:
    return "asyncio"


def _make_nifti_bytes(
    data: np.ndarray,
    *,
    compressed: bool = True,
    compresslevel: int = 1,
    slope: float | None = None,
    inter: float | None = None,
    dtype_override: Any = None,
) -> bytes:
    affine = np.eye(4, dtype=np.float64)
    img = nib.Nifti1Image(data, affine)
    if dtype_override is not None:
        img.set_data_dtype(dtype_override)
    img.header.set_xyzt_units("mm", "sec")
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    if slope is not None or inter is not None:
        img.header.set_slope_inter(slope, inter)
    bio = io.BytesIO()
    fmap = img.make_file_map({"image": bio, "header": bio})
    img.to_file_map(fmap)
    raw = bio.getvalue()
    if compressed:
        return gzip.compress(raw, compresslevel=compresslevel)
    return raw


def _make_upload(filename: str, payload: bytes) -> UploadFile:
    return UploadFile(filename=filename, file=io.BytesIO(payload))


def _fake_validated(
    *,
    sha256: str,
    content_sha256: str,
    shape: list[int] | None = None,
) -> ValidatedNiftiUpload:
    return ValidatedNiftiUpload(
        staged_file=StagedFile(
            staging_key="k",
            size_bytes=123,
            sha256=sha256,
        ),
        media_type="application/gzip",
        shape=shape or [240, 240, 155],
        spacing_mm=[1.0, 1.0, 1.0],
        affine=np.eye(4, dtype=np.float64).tolist(),
        orientation="RAS",
        datatype="float32",
        size_bytes=123,
        sha256=sha256,
        content_sha256=content_sha256,
    )


@pytest.mark.anyio
async def test_content_sha256_canonicalizes_compression_endianness_and_detects_edits(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")

    rng = np.random.default_rng(42)
    base_f32 = rng.normal(loc=100.0, scale=25.0, size=(32, 32, 16)).astype("<f4")

    raw_nii = _make_nifti_bytes(base_f32, compressed=False)
    gz_lvl1 = _make_nifti_bytes(base_f32, compressed=True, compresslevel=1)
    gz_lvl9 = _make_nifti_bytes(base_f32, compressed=True, compresslevel=9)
    be_nii = _make_nifti_bytes(base_f32.astype(">f4"), compressed=False, dtype_override=">f4")

    res_raw = await validate_and_stage_nifti_upload(
        upload=_make_upload("scan_a.nii", raw_nii), storage=storage
    )
    res_gz1 = await validate_and_stage_nifti_upload(
        upload=_make_upload("scan_a.nii.gz", gz_lvl1), storage=storage
    )
    res_gz9 = await validate_and_stage_nifti_upload(
        upload=_make_upload("scan_a_9.nii.gz", gz_lvl9), storage=storage
    )
    res_be = await validate_and_stage_nifti_upload(
        upload=_make_upload("scan_a_be.nii", be_nii), storage=storage
    )

    for r in (res_raw, res_gz1, res_gz9, res_be):
        assert len(r.content_sha256) == 64

    # Wire hashes differ across .nii vs .nii.gz (lvl 1 vs 9), while content_sha256 matches
    assert res_raw.sha256 != res_gz1.sha256
    assert res_gz1.sha256 != res_gz9.sha256
    assert res_raw.content_sha256 == res_gz1.content_sha256
    assert res_gz1.content_sha256 == res_gz9.content_sha256
    assert res_gz9.content_sha256 == res_be.content_sha256

    # Int16 endianness canonicalization
    base_i16 = np.arange(32 * 32 * 16, dtype="<i2").reshape((32, 32, 16))
    i16_le = await validate_and_stage_nifti_upload(
        upload=_make_upload("i16_le.nii.gz", _make_nifti_bytes(base_i16, compressed=True)),
        storage=storage,
    )
    i16_be = await validate_and_stage_nifti_upload(
        upload=_make_upload(
            "i16_be.nii",
            _make_nifti_bytes(base_i16.astype(">i2"), compressed=False, dtype_override=">i2"),
        ),
        storage=storage,
    )
    assert len(i16_le.content_sha256) == 64
    assert i16_le.content_sha256 == i16_be.content_sha256

    # Single-voxel edit across 1 MiB chunk boundary changes content_sha256
    big_base = np.zeros(600_000, dtype=np.float32).reshape((100, 100, 60), order="F")
    res_big_1 = await validate_and_stage_nifti_upload(
        upload=_make_upload("big1.nii.gz", _make_nifti_bytes(big_base, compressed=True)),
        storage=storage,
    )
    big_edited = big_base.reshape(-1).copy()
    big_edited[262_144 + 19] = 1.0
    res_big_2 = await validate_and_stage_nifti_upload(
        upload=_make_upload(
            "big2.nii.gz",
            _make_nifti_bytes(big_edited.reshape((100, 100, 60), order="F"), compressed=True),
        ),
        storage=storage,
    )
    assert res_big_1.content_sha256 != res_big_2.content_sha256

    # Slope/inter difference changes content_sha256
    res_scaled = await validate_and_stage_nifti_upload(
        upload=_make_upload(
            "scaled.nii.gz",
            _make_nifti_bytes(base_f32, compressed=True, slope=2.0, inter=0.5),
        ),
        storage=storage,
    )
    assert res_scaled.content_sha256 != res_gz1.content_sha256


def test_check_duplicate_volume_content_handles_legacy_wire_and_canonical_hashes() -> None:
    # 1. Legacy row (content_sha256=None) with identical wire sha256 -> 422 duplicate_volume_content
    legacy_sibling = SimpleNamespace(modality="flair", sha256="a" * 64, content_sha256=None)
    with pytest.raises(AppError) as exc_wire:
        check_duplicate_volume_content(
            existing_volumes=[legacy_sibling],
            incoming_sha256="a" * 64,
            incoming_content_sha256="c" * 64,
        )
    assert exc_wire.value.status_code == 422
    assert exc_wire.value.code == "duplicate_volume_content"
    assert "FLAIR" in exc_wire.value.message

    # 2. Different wire sha256 (.nii vs .nii.gz) but matching content_sha256 -> 422
    gzip_sibling = SimpleNamespace(modality="t1ce", sha256="b" * 64, content_sha256="same" * 16)
    with pytest.raises(AppError) as exc_content:
        check_duplicate_volume_content(
            existing_volumes=[gzip_sibling],
            incoming_sha256="other" * 16,
            incoming_content_sha256="same" * 16,
        )
    assert exc_content.value.status_code == 422
    assert exc_content.value.code == "duplicate_volume_content"
    assert "T1ce" in exc_content.value.message
    assert exc_content.value.details[0]["matched_modality"] == "t1ce"

    # 3. Distinct wire and content hashes -> passes cleanly
    check_duplicate_volume_content(
        existing_volumes=[gzip_sibling],
        incoming_sha256="x" * 64,
        incoming_content_sha256="y" * 64,
    )


def test_check_duplicate_benchmark_volumes_detects_wire_or_content_collisions() -> None:
    # Distinct 4 modalities pass cleanly
    check_duplicate_benchmark_volumes(
        [
            ("flair", _fake_validated(sha256="1" * 64, content_sha256="a" * 64)),
            ("t1ce", _fake_validated(sha256="2" * 64, content_sha256="b" * 64)),
            ("t1", _fake_validated(sha256="3" * 64, content_sha256="c" * 64)),
            ("t2", _fake_validated(sha256="4" * 64, content_sha256="d" * 64)),
        ]
    )

    # Same content_sha256 between t1ce and t1 even with different wire sha256 -> 422
    with pytest.raises(AppError) as exc_info:
        check_duplicate_benchmark_volumes(
            [
                ("flair", _fake_validated(sha256="1" * 64, content_sha256="a" * 64)),
                ("t1ce", _fake_validated(sha256="2" * 64, content_sha256="same" * 16)),
                ("t1", _fake_validated(sha256="9" * 64, content_sha256="same" * 16)),
                ("t2", _fake_validated(sha256="4" * 64, content_sha256="d" * 64)),
            ]
        )
    assert exc_info.value.status_code == 422
    assert exc_info.value.code == "duplicate_volume_content"
    assert "T1" in exc_info.value.message
    assert "T1ce" in exc_info.value.message
    assert exc_info.value.details[0]["field"] == "t1"
    assert exc_info.value.details[0]["matched_modality"] == "t1ce"


@pytest.mark.anyio
async def test_volume_service_rejects_duplicate_content_and_cleans_staging(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")
    settings = Settings(_env_file=None, APP_ENV="test", STORAGE_ROOT=tmp_path / "storage")
    doctor_id = uuid.uuid4()
    case_id = uuid.uuid4()

    voxels = np.zeros((16, 16, 16), dtype=np.float32)
    voxels[4:8, 4:8, 4:8] = 42.0
    flair_raw = _make_nifti_bytes(voxels, compressed=False)
    t1ce_gz = _make_nifti_bytes(voxels, compressed=True)

    fake_case = SimpleNamespace(
        id=case_id,
        inputs_locked_at=None,
        latest_mask_version_id=None,
        reference_volume_id=None,
        input_revision=0,
        readiness="missing_inputs",
    )
    persisted_volumes: list[Any] = []

    db = MagicMock()
    service = VolumeService(db=db, storage=storage, settings=settings)
    service.cases = MagicMock()
    service.cases.get_active_for_owner.return_value = fake_case
    service.cases.get_active_for_owner_for_update.return_value = fake_case
    service.cases.has_locking_job.return_value = False

    service.volumes = MagicMock()
    service.volumes.get_active_by_modality.side_effect = (
        lambda _cid, mod: next((v for v in persisted_volumes if v.modality == mod), None)
    )
    service.volumes.list_active_for_case.side_effect = lambda _cid: list(persisted_volumes)

    service.files = MagicMock()
    service.files.get_committed_usage_bytes.return_value = (0, 0)
    service.system_settings = MagicMock()
    service.system_settings.get_by_key.return_value = None
    service.audits = MagicMock()

    def _capture_add(obj: Any) -> None:
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        if hasattr(obj, "modality") and hasattr(obj, "sha256"):
            obj.created_at = fake_case  # ensure fields exist; VolumeOut is patched below
            persisted_volumes.append(obj)

    db.add.side_effect = _capture_add
    service._to_volume_out = MagicMock(side_effect=lambda vol, filename=None: vol)  # type: ignore[method-assign]

    # Step 1: Upload FLAIR (.nii) succeeds
    r1 = await service.upload_volume(
        doctor_id=doctor_id,
        case_id=case_id,
        modality="flair",
        file=_make_upload("patient_flair.nii", flair_raw),
        request_id="req-1",
        ip_address="127.0.0.1",
    )
    assert r1.modality == "flair"
    assert len(persisted_volumes) == 1
    assert list(storage.staging_root.iterdir()) == []
    objects_before = list(storage.objects_root.rglob("*"))
    committed_before = [p for p in objects_before if p.is_file()]
    assert len(committed_before) == 1

    # Step 2: Upload exact same voxels as T1ce (.nii.gz) -> 422 duplicate_volume_content
    with pytest.raises(AppError) as exc_info:
        await service.upload_volume(
            doctor_id=doctor_id,
            case_id=case_id,
            modality="t1ce",
            file=_make_upload("patient_t1ce.nii.gz", t1ce_gz),
            request_id="req-2",
            ip_address="127.0.0.1",
        )
    assert exc_info.value.status_code == 422
    assert exc_info.value.code == "duplicate_volume_content"
    assert "FLAIR" in exc_info.value.message
    assert len(persisted_volumes) == 1
    assert list(storage.staging_root.iterdir()) == []
    committed_after = [p for p in storage.objects_root.rglob("*") if p.is_file()]
    assert committed_after == committed_before


@pytest.mark.anyio
async def test_admin_benchmark_service_rejects_duplicate_content_and_cleans_staging(
    tmp_path: Path,
) -> None:
    storage = LocalStorageAdapter(tmp_path / "storage")
    settings = Settings(_env_file=None, APP_ENV="test", STORAGE_ROOT=tmp_path / "storage")
    admin_user = SimpleNamespace(id=uuid.uuid4(), username="admin")

    db = MagicMock()
    db.get.return_value = SimpleNamespace(worker_id="w-v2-1")
    service = AdminBenchmarkService(db=db, storage=storage, settings=settings)
    service.system_settings = MagicMock()
    service.system_settings.get_by_key.return_value = None

    shape = (32, 32, 16)
    flair = np.full(shape, 10.0, dtype=np.float32)
    t1ce_and_t1 = np.full(shape, 25.0, dtype=np.float32)
    t2 = np.full(shape, 40.0, dtype=np.float32)
    gt = np.zeros(shape, dtype=np.uint8)
    gt[8:12, 8:12, 8] = 1

    flair_payload = _make_nifti_bytes(flair, compressed=True)
    with pytest.raises(AppError) as exc_info:
        await service.create_benchmark(
            admin=admin_user,  # type: ignore[arg-type]
            title="Duplicate Check Benchmark",
            target_worker_id="w-v2-1",
            notes=None,
            flair_upload=_make_upload("case_flair.nii.gz", flair_payload),
            t1ce_upload=_make_upload(
                "case_t1ce.nii", _make_nifti_bytes(t1ce_and_t1, compressed=False)
            ),
            t1_upload=_make_upload(
                "case_t1.nii.gz", _make_nifti_bytes(t1ce_and_t1, compressed=True)
            ),
            t2_upload=_make_upload("case_t2.nii.gz", _make_nifti_bytes(t2, compressed=True)),
            gt_mask_upload=_make_upload("case_seg.nii.gz", _make_nifti_bytes(gt, compressed=True)),
            request_id="req-bench-dup",
            ip_address="127.0.0.1",
        )
    assert exc_info.value.status_code == 422
    assert exc_info.value.code == "duplicate_volume_content"
    assert "T1" in exc_info.value.message
    assert "T1ce" in exc_info.value.message
    assert exc_info.value.details[0]["field"] == "t1"
    assert exc_info.value.details[0]["matched_modality"] == "t1ce"
    assert list(storage.staging_root.iterdir()) == []
    assert [p for p in storage.objects_root.rglob("*") if p.is_file()] == []
