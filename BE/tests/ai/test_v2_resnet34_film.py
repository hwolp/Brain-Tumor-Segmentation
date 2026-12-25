"""Tests for V2 4-MRI + 4-TDA ResNet-34 FiLM (DualBranchTDAFiLMUNet) model, adapter, and worker."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx
import nibabel as nib
import numpy as np
import pytest
import torch

_BE_DIR = Path(__file__).resolve().parents[2]
if str(_BE_DIR) not in sys.path:
    sys.path.insert(0, str(_BE_DIR))

from worker import (  # noqa: E402
    DualBranchTDAFiLMUNet,
    FiLMLayer,
    InputGeometryError,
    compute_sha256,
    load_manifest,
    load_model_from_manifest,
    predict_with_tta,
    run_case,
)
from worker.service import InferenceWorker  # noqa: E402

REPO_ROOT = _BE_DIR.parent
MANIFEST_PATH = _BE_DIR / "worker" / "manifest.json"
V2_CHECKPOINT = Path(r"D:\Nam4\Ky1\PBL6\Demo2\outputs\resnet34_film_v2_live\best_tc_et.pt")
BRATS_CASE_001_DIR = Path(
    r"D:\Nam4\Ky1\PBL6\BraTS2020_TrainingData\MICCAI_BraTS2020_TrainingData\BraTS20_Training_001"
)


def _write_nifti(path: Path, data: np.ndarray, affine: np.ndarray) -> Path:
    img = nib.Nifti1Image(data, affine)
    img.header.set_xyzt_units("mm", "unknown")
    img.set_qform(affine, code=1)
    img.set_sform(affine, code=1)
    nib.save(img, str(path))
    return path


def _save_v2_dummy_checkpoint(path: Path, *, zero_predict_empty: bool = False) -> Path:
    model = DualBranchTDAFiLMUNet(
        mri_channels=4,
        tda_channels=4,
        num_classes=4,
        topo_dim=64,
        grid_size=32,
    )
    if zero_predict_empty:
        with torch.no_grad():
            model.out.weight.zero_()
            model.out.bias.copy_(torch.tensor([5.0, -5.0, -5.0, -5.0]))
    torch.save({"epoch": 12, "model": model.state_dict()}, path)
    return path


def _make_v2_manifest(ckpt_path: Path, *, use_tta: bool = False) -> dict:
    manifest, _ = load_manifest(MANIFEST_PATH)
    manifest["default_checkpoint_path"] = str(ckpt_path)
    manifest["checkpoint_sha256"] = compute_sha256(ckpt_path)
    manifest["inference_config"] = {"use_tta": use_tta}
    return manifest


def test_dual_branch_tda_film_unet_structure_zero_init_and_tta() -> None:
    film = FiLMLayer(cond_dim=64, num_channels=128)
    feat = torch.randn(2, 128, 8, 8)
    cond = torch.randn(2, 64)
    # Zero-initialized FiLM must act as exact identity before fine-tuning
    assert torch.allclose(film(feat, cond), feat)

    model = DualBranchTDAFiLMUNet(mri_channels=4, tda_channels=4, num_classes=4)
    assert sum(p.numel() for p in model.parameters()) == 22_437_620
    assert len(model.state_dict()) == 276

    model.eval()
    x = torch.randn(1, 8, 128, 128)
    with torch.inference_mode():
        out = model(x)
        tta_out = predict_with_tta(model, x)
    assert out.shape == (1, 4, 128, 128)
    assert tta_out.shape == (1, 4, 128, 128)
    assert torch.all(torch.isfinite(out))
    assert torch.all(torch.isfinite(tta_out))


def test_v2_manifest_loads_real_checkpoint_and_runs_brats_case_001(tmp_path: Path) -> None:
    if not V2_CHECKPOINT.is_file():
        pytest.skip(f"Real V2 checkpoint not available at {V2_CHECKPOINT}")
    required = {
        mod: BRATS_CASE_001_DIR / f"BraTS20_Training_001_{mod}.nii"
        for mod in ("flair", "t1ce", "t1", "t2")
    }
    if not all(p.is_file() for p in required.values()):
        pytest.skip("BraTS20_Training_001 4 modalities not available")

    model = load_model_from_manifest(MANIFEST_PATH, device="cpu", checkpoint_path=V2_CHECKPOINT)
    assert isinstance(model, DualBranchTDAFiLMUNet)

    result = run_case(
        flair_path=required["flair"],
        t1ce_path=required["t1ce"],
        t1_path=required["t1"],
        t2_path=required["t2"],
        model_manifest=MANIFEST_PATH,
        output_dir=tmp_path / "out_v2_real",
        device="cpu",
        slice_indices=[70, 75],
        checkpoint_path=V2_CHECKPOINT,
        preloaded_model=model,
    )
    assert result.output_shape == (240, 240, 155)
    assert result.evaluated_slices == 2
    meta = json.loads(result.metadata_path.read_text(encoding="utf-8"))
    assert meta["architecture"] == "DualBranchTDAFiLMUNet"
    assert meta["required_modalities"] == ["flair", "t1ce", "t1", "t2"]


def test_v2_run_case_four_modalities_validation_and_tta(tmp_path: Path) -> None:
    ckpt = _save_v2_dummy_checkpoint(tmp_path / "v2_dummy.pt", zero_predict_empty=True)
    manifest = _make_v2_manifest(ckpt, use_tta=True)

    affine = np.eye(4, dtype=np.float64)
    vol_data = np.zeros((240, 240, 155), dtype=np.float32)
    vol_data[100:140, 100:140, 5] = 12.0

    paths = {
        mod: _write_nifti(tmp_path / f"{mod}.nii.gz", vol_data, affine)
        for mod in ("flair", "t1ce", "t1", "t2")
    }

    # Missing t1/t2 must fail cleanly for DualBranchTDAFiLMUNet
    with pytest.raises(InputGeometryError, match="Missing required modality input path: t1"):
        run_case(
            flair_path=paths["flair"],
            t1ce_path=paths["t1ce"],
            t2_path=paths["t2"],
            model_manifest=manifest,
            output_dir=tmp_path / "missing_t1",
            slice_indices=[5],
            checkpoint_path=ckpt,
        )

    # Geometry mismatch in T2 must be rejected
    bad_t2 = _write_nifti(
        tmp_path / "bad_t2.nii.gz",
        np.zeros((128, 128, 155), dtype=np.float32),
        affine,
    )
    with pytest.raises(InputGeometryError, match="profile"):
        run_case(
            flair_path=paths["flair"],
            t1ce_path=paths["t1ce"],
            t1_path=paths["t1"],
            t2_path=bad_t2,
            model_manifest=manifest,
            output_dir=tmp_path / "bad_t2_out",
            slice_indices=[5],
            checkpoint_path=ckpt,
        )

    result = run_case(
        flair_path=paths["flair"],
        t1ce_path=paths["t1ce"],
        extra_modality_paths={"t1": paths["t1"], "t2": paths["t2"]},
        model_manifest=manifest,
        output_dir=tmp_path / "ok_v2",
        slice_indices=[0, 5],
        checkpoint_path=ckpt,
    )
    assert result.mask_path.is_file()
    meta = json.loads(result.metadata_path.read_text(encoding="utf-8"))
    assert meta["architecture"] == "DualBranchTDAFiLMUNet"
    assert meta["required_modalities"] == ["flair", "t1ce", "t1", "t2"]
    assert meta["use_tta"] is True


def test_inference_worker_run_claim_passes_t1_and_t2_extra_modality_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ckpt = _save_v2_dummy_checkpoint(tmp_path / "v2_worker.pt", zero_predict_empty=True)
    manifest = _make_v2_manifest(ckpt, use_tta=False)
    manifest_file = tmp_path / "manifest.json"
    manifest_file.write_text(json.dumps(manifest), encoding="utf-8")

    affine = np.eye(4, dtype=np.float64)
    nifti_path = _write_nifti(
        tmp_path / "sample.nii.gz",
        np.zeros((240, 240, 155), dtype=np.float32),
        affine,
    )
    nifti_bytes = nifti_path.read_bytes()
    nifti_sha = compute_sha256(nifti_path)

    captured_kwargs: dict[str, object] = {}
    complete_payload: dict[str, object] = {}

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/worker/claim"):
            return httpx.Response(
                200,
                json={
                    "job_id": "job-v2",
                    "attempt_id": "att-v2",
                    "attempt_number": 1,
                    "lease_token": "l" * 40,
                    "lease_expires_at": "2026-12-31T00:00:00Z",
                    "model_version_id": "tda-resnet34-4mri-film:v2-ep12",
                    "manifest": manifest,
                    "files": [
                        {
                            "volume_id": f"v-{mod}",
                            "file_id": f"f-{mod}",
                            "modality": mod,
                            "sha256": nifti_sha,
                            "extension": "nii.gz",
                        }
                        for mod in ("flair", "t1ce", "t1", "t2")
                    ],
                },
            )
        if "/files/" in path:
            return httpx.Response(200, content=nifti_bytes)
        if path.endswith("/heartbeat"):
            return httpx.Response(200, json={"ok": True})
        if path.endswith("/complete"):
            complete_payload["submitted"] = True
            return httpx.Response(200, json={"job": {"state": "succeeded"}})
        return httpx.Response(404)

    def _fake_run_case(*args, **kwargs):
        captured_kwargs.update(kwargs)
        out_dir = Path(kwargs.get("output_dir", args[3]))
        out_dir.mkdir(parents=True, exist_ok=True)
        mask_p = out_dir / "pred.nii.gz"
        cov_p = out_dir / "coverage.json"
        meta_p = out_dir / "metadata.json"
        mask_p.write_bytes(nifti_bytes)
        cov_p.write_text('{"total_slices": 155, "evaluated_slices": 155}', encoding="utf-8")
        meta_p.write_text('{"architecture": "DualBranchTDAFiLMUNet"}', encoding="utf-8")
        from worker.adapter import AdapterResult

        return AdapterResult(
            mask_path=mask_p,
            coverage_path=cov_p,
            metadata_path=meta_p,
            output_shape=(240, 240, 155),
            dtype="uint8",
            affine=np.eye(4).tolist(),
            zooms_mm=(1.0, 1.0, 1.0),
            label_voxel_counts={"0": 1, "1": 0, "2": 0, "4": 0},
            label_volumes_mm3={"0": 1.0, "1": 0.0, "2": 0.0, "4": 0.0},
            group_volumes_mm3={"WT": 0.0, "TC": 0.0, "ET": 0.0},
            stage_timings_ms={},
            peak_ram_mb=1.0,
            device="cpu",
            evaluated_slices=155,
            total_slices=155,
            empty_slices=0,
            metadata={},
            coverage={},
        )

    monkeypatch.setattr("worker.service.run_case", _fake_run_case)

    worker = InferenceWorker(
        api_base_url="http://worker.test",
        token="secret-worker-token",
        worker_id="w-v2",
        manifest_path=manifest_file,
        checkpoint_path=ckpt,
        device="cpu",
    )
    worker.api.client = httpx.Client(
        transport=httpx.MockTransport(_mock_handler),
        headers={"X-Worker-Token": "secret-worker-token"},
    )
    try:
        claim = worker._claim()
        assert claim is not None
        worker._run_claim(claim)
    finally:
        worker.api.close()

    extra = captured_kwargs.get("extra_modality_paths")
    assert isinstance(extra, dict)
    assert set(extra.keys()) == {"t1", "t2"}
    assert complete_payload.get("submitted") is True
