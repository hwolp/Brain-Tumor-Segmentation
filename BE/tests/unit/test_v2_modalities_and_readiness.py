"""Unit tests for V2 4-MRI modalities, manifest resolution, readiness, and schemas."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from pathlib import Path

from app.core.config import Settings
from app.core.storage import LocalStorageAdapter
from app.models.inference_job import ModelVersion
from app.models.volume import Volume
from app.schemas.admin_benchmark import AdminBenchmarkDetailOut
from app.schemas.jobs import AdminModelOut, SystemAvailabilityOut, WorkerInputFile
from app.services.case_service import compute_case_inference_status
from app.services.system_monitoring_service import SystemMonitoringService
from app.services.volume_service import _select_reference_volume_id
from app.validators.nifti_validator import (
    LEGACY_REQUIRED_MODALITIES,
    SUPPORTED_MODALITIES,
    extract_required_modalities,
    resolve_manifest_required_modalities,
)


def _dummy_volume(modality: str, *, shape: list[int] | None = None, valid: bool = True) -> Volume:
    return Volume(
        id=uuid.uuid4(),
        case_id=uuid.uuid4(),
        modality=modality,
        file_id=uuid.uuid4(),
        shape=shape or [240, 240, 155],
        spacing_mm=[1.0, 1.0, 1.0],
        affine=[
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        orientation="RAS",
        datatype="float32",
        size_bytes=1024,
        sha256="a" * 64,
        validation_status="valid" if valid else "invalid",
        validation_errors=[] if valid else ["invalid"],
    )


def test_extract_required_modalities_v2_legacy_and_fallback(tmp_path: Path) -> None:
    assert extract_required_modalities(None) == SUPPORTED_MODALITIES
    assert extract_required_modalities({"model_id": "tda-seg-unet"}) == LEGACY_REQUIRED_MODALITIES
    assert (
        extract_required_modalities({"architecture": {"class_name": "DualBranchTDAFiLMUNet"}})
        == SUPPORTED_MODALITIES
    )
    assert (
        extract_required_modalities(
            {"required_modalities": ["FLAIR", "t1ce", "unknown", "t1", "flair", "T2"]}
        )
        == SUPPORTED_MODALITIES
    )

    default_manifest = Path(__file__).resolve().parents[2] / "worker" / "manifest.json"
    assert resolve_manifest_required_modalities(default_manifest) == SUPPORTED_MODALITIES

    legacy_path = tmp_path / "legacy_manifest.json"
    legacy_path.write_text(
        json.dumps({"model_id": "tda-seg-unet", "architecture": {"class_name": "TDASegUNet"}}),
        encoding="utf-8",
    )
    assert resolve_manifest_required_modalities(legacy_path) == LEGACY_REQUIRED_MODALITIES


def test_compute_case_inference_status_v2_vs_legacy(tmp_path: Path) -> None:
    v2_manifest = tmp_path / "v2.json"
    v2_manifest.write_text(
        json.dumps(
            {
                "input_profile": {"shape": [240, 240, 155], "spacing_mm": [1.0, 1.0, 1.0]},
                "required_modalities": ["flair", "t1ce", "t1", "t2"],
            }
        ),
        encoding="utf-8",
    )
    v1_manifest = tmp_path / "v1.json"
    v1_manifest.write_text(
        json.dumps(
            {
                "input_profile": {"shape": [240, 240, 155], "spacing_mm": [1.0, 1.0, 1.0]},
                "required_modalities": ["flair", "t1ce"],
            }
        ),
        encoding="utf-8",
    )

    two_vols = [_dummy_volume("flair"), _dummy_volume("t1ce")]
    readiness_2, can_run_2, reasons_2 = compute_case_inference_status(
        two_vols, manifest_path=v2_manifest
    )
    assert readiness_2 == "missing_inputs"
    assert can_run_2 is False
    assert len(reasons_2) == 2
    assert any("T1" in r for r in reasons_2)
    assert any("T2" in r for r in reasons_2)

    assert compute_case_inference_status(two_vols, manifest_path=v1_manifest) == ("ready", True, [])

    four_vols = [*two_vols, _dummy_volume("t1"), _dummy_volume("t2")]
    assert compute_case_inference_status(four_vols, manifest_path=v2_manifest) == (
        "ready",
        True,
        [],
    )


def test_select_reference_volume_priority_and_schemas() -> None:
    t2_v = _dummy_volume("t2")
    t1_v = _dummy_volume("t1")
    t1ce_v = _dummy_volume("t1ce")
    flair_v = _dummy_volume("flair")

    assert _select_reference_volume_id([t2_v, t1_v]) == t1_v.id
    assert _select_reference_volume_id([t2_v, t1_v, t1ce_v]) == t1ce_v.id
    assert _select_reference_volume_id([t2_v, t1_v, t1ce_v, flair_v]) == flair_v.id
    assert _select_reference_volume_id([]) is None

    for mod in ("flair", "t1ce", "t1", "t2"):
        item = WorkerInputFile(
            volume_id=uuid.uuid4(),
            file_id=uuid.uuid4(),
            modality=mod,  # type: ignore[arg-type]
            sha256="b" * 64,
            extension="nii.gz",
        )
        assert item.modality == mod

    avail = SystemAvailabilityOut(
        accepting_jobs=True,
        worker_online=True,
        active_model_id="tda-resnet34-4mri-film:v2-ep12",
        updated_at=datetime.now(UTC),
    )
    assert avail.required_modalities == ["flair", "t1ce", "t1", "t2"]

    model_out = AdminModelOut(
        id="tda-resnet34-4mri-film:v2-ep12",
        name="ResNet34 FiLM V2",
        version="v2-ep12",
        checkpoint_sha256="c" * 64,
        expected_shape=[240, 240, 155],
        expected_spacing_mm=[1.0, 1.0, 1.0],
        is_active=True,
        verified=True,
    )
    assert model_out.required_modalities == ["flair", "t1ce", "t1", "t2"]

    bench = AdminBenchmarkDetailOut(
        id=uuid.uuid4(),
        title="Bench V2",
        notes=None,
        target_worker_id="w1",
        executed_worker_id=None,
        worker_device_type=None,
        model_version_id=None,
        state="queued",
        stage="queued",
        completed_slices=None,
        total_slices=None,
        error_code=None,
        mean_dice_brats=None,
        wt_dice=None,
        tc_dice=None,
        et_dice=None,
        inference_duration_ms=None,
        created_at=datetime.now(UTC),
        started_at=None,
        finished_at=None,
        shape=[240, 240, 155],
        spacing_mm=[1.0, 1.0, 1.0],
        affine=[[1.0, 0.0, 0.0, 0.0]],
        metrics=None,
        coverage=None,
        has_pred_mask=False,
        has_t1=True,
        has_t2=True,
        created_by_username="admin",
    )
    assert bench.has_t1 is True and bench.has_t2 is True


class _FakeScalarsResult:
    def __init__(self, rows: list[ModelVersion]) -> None:
        self._rows = rows

    def all(self) -> list[ModelVersion]:
        return list(self._rows)


class _FakeModelDb:
    def __init__(self, rows: list[ModelVersion]) -> None:
        self._rows = rows

    def scalars(self, _stmt: object) -> _FakeScalarsResult:
        return _FakeScalarsResult(self._rows)


def test_list_models_hides_retired_tda_seg_unet_when_v2_active(tmp_path: Path) -> None:
    manifest_path = Path(__file__).resolve().parents[2] / "worker" / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    v2_id = f"{manifest['model_id']}:{manifest['version']}"

    rows = [
        ModelVersion(
            id=v2_id,
            model_id=manifest["model_id"],
            name=manifest.get("display_name", "TDA-ResNet34-FiLM V2 (4 MRI + 4 TDA)"),
            version=manifest["version"],
            pipeline_version=manifest.get("pipeline_version", "v2-2d-brats2020-4mri-4tda"),
            checkpoint_sha256=manifest["checkpoint_sha256"],
            expected_shape_json=[240, 240, 155],
            expected_spacing_mm_json=[1.0, 1.0, 1.0],
            manifest_json=manifest,
            verified=True,
            is_active=True,
        ),
        ModelVersion(
            id="tda-seg-unet:cce-dice-ep136",
            model_id="tda-seg-unet",
            name="tda-seg-unet",
            version="cce-dice-ep136",
            pipeline_version="v1-2d-brats2020-2ch",
            checkpoint_sha256="6" * 64,
            expected_shape_json=[240, 240, 155],
            expected_spacing_mm_json=[1.0, 1.0, 1.0],
            manifest_json={"model_id": "tda-seg-unet"},
            verified=True,
            is_active=False,
        ),
        ModelVersion(
            id="tda-resnet34-4mri-film:v2-ep23-et-global",
            model_id="tda-resnet34-4mri-film",
            name="TDA-ResNet34-FiLM V2 (ET Global)",
            version="v2-ep23-et-global",
            pipeline_version=manifest.get("pipeline_version", "v2-2d-brats2020-4mri-4tda"),
            checkpoint_sha256="3" * 64,
            expected_shape_json=[240, 240, 155],
            expected_spacing_mm_json=[1.0, 1.0, 1.0],
            manifest_json={"required_modalities": ["flair", "t1ce", "t1", "t2"]},
            verified=True,
            is_active=False,
        ),
    ]
    cfg = Settings(
        _env_file=None,
        APP_ENV="local",
        MODEL_MANIFEST_PATH=manifest_path,
        STORAGE_ROOT=tmp_path / "storage",
    )
    svc = SystemMonitoringService(
        _FakeModelDb(rows),  # type: ignore[arg-type]
        LocalStorageAdapter(tmp_path / "storage"),
        cfg,
    )

    models = svc.list_models()
    model_ids = [item.id for item in models]
    assert v2_id in model_ids
    assert "tda-resnet34-4mri-film:v2-ep23-et-global" in model_ids
    assert "tda-seg-unet:cce-dice-ep136" not in model_ids

