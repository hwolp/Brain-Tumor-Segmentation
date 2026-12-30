"""NIfTI upload streaming, decompression bomb guard, and geometry validation."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import io
import json
import math
import os
import struct
import tempfile
import time
import uuid
import zlib
from collections.abc import Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from fastapi import UploadFile

from app.core.errors import AppError
from app.core.storage import LocalStorageAdapter, StagedFile

DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024
DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024
_CHUNK_SIZE = 1024 * 1024
_SPATIAL_UNIT_SCALE_TO_MM: dict[str, float] = {
    "mm": 1.0,
    "meter": 1000.0,
    "micron": 0.001,
    "unknown": 1.0,
}
_VALID_AXCODES = frozenset({"R", "L", "A", "P", "S", "I"})
_AXCODE_AXIS_GROUP: dict[str, str] = {
    "R": "LR",
    "L": "LR",
    "A": "AP",
    "P": "AP",
    "S": "SI",
    "I": "SI",
}
_NIFTI_HEADER_ERRORS = (
    nib.filebasedimages.ImageFileError,
    nib.spatialimages.HeaderDataError,
    nib.spatialimages.HeaderTypeError,
    OSError,
    ValueError,
    TypeError,
    OverflowError,
    EOFError,
    struct.error,
)
_DEFAULT_MANIFEST_PATH = Path(__file__).resolve().parents[2] / "worker" / "manifest.json"
SUPPORTED_MODALITIES: tuple[str, ...] = ("flair", "t1ce", "t1", "t2")
LEGACY_REQUIRED_MODALITIES: tuple[str, ...] = ("flair", "t1ce")


@dataclass(frozen=True, slots=True)
class VolumeGeometry:
    """Normalized 3D volume geometry in millimeters."""

    shape: list[int]
    spacing_mm: list[float]
    affine: list[list[float]]


@dataclass(frozen=True, slots=True)
class ValidatedNiftiUpload:
    """Result of streaming, decompressing, and validating an uploaded NIfTI volume."""

    staged_file: StagedFile
    media_type: str
    shape: list[int]
    spacing_mm: list[float]
    affine: list[list[float]]
    orientation: str
    datatype: str
    size_bytes: int
    sha256: str
    content_sha256: str = ""
    stage_ms: float = 0.0
    validate_ms: float = 0.0


def is_axis_aligned_affine(
    affine: list[list[float]] | np.ndarray,
    *,
    tol: float = 1e-4,
) -> bool:
    """Return True if the 3x3 linear block of affine has no oblique rotation or shear."""
    arr = np.asarray(affine, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] < 3 or arr.shape[1] < 3:
        return False
    mat = arr[:3, :3]
    if not np.isfinite(mat).all():
        return False
    dom_rows: set[int] = set()
    for col_idx in range(3):
        col_abs = np.abs(mat[:, col_idx])
        dom_row = int(np.argmax(col_abs))
        dom_val = float(col_abs[dom_row])
        if dom_val <= 0.0:
            return False
        for row_idx in range(3):
            if row_idx != dom_row and float(col_abs[row_idx]) > tol:
                return False
        dom_rows.add(dom_row)
    return len(dom_rows) == 3


def extract_valid_orientation(affine_mm: np.ndarray) -> tuple[tuple[str, str, str], str]:
    """Extract 3 independent anatomical axis codes from affine_mm or raise 422 invalid_nifti."""
    try:
        axcodes = nib.orientations.aff2axcodes(affine_mm, tol=1e-3)
    except Exception as exc:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Không thể xác định hướng giải phẫu từ affine.",
        ) from exc

    if (
        len(axcodes) != 3
        or any(not isinstance(code, str) or code not in _VALID_AXCODES for code in axcodes)
        or len({_AXCODE_AXIS_GROUP[str(code)] for code in axcodes}) != 3
    ):
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Không thể xác định 3 trục hướng giải phẫu độc lập từ affine.",
        )
    typed_codes = (str(axcodes[0]), str(axcodes[1]), str(axcodes[2]))
    return typed_codes, "".join(typed_codes)


@lru_cache(maxsize=4)
def _load_manifest_profile(manifest_path_str: str) -> tuple[list[int], list[float], float, int]:
    path = Path(manifest_path_str)
    if not path.is_file():
        return [240, 240, 155], [1.0, 1.0, 1.0], 1e-4, 2
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        profile = data.get("input_profile", {})
        shape = [int(v) for v in profile.get("shape", [240, 240, 155])]
        spacing = [float(v) for v in profile.get("spacing_mm", [1.0, 1.0, 1.0])]
        tol = float(profile.get("geometry_tolerance_mm", 1e-4))
        slice_axis = int(profile.get("slice_axis", 2))
        return shape, spacing, tol, slice_axis
    except (OSError, json.JSONDecodeError, ValueError, TypeError, KeyError):
        return [240, 240, 155], [1.0, 1.0, 1.0], 1e-4, 2


def extract_required_modalities(manifest: dict[str, Any] | None) -> tuple[str, ...]:
    """Return canonical required MRI modalities declared by a manifest (2-MRI V1 or 4-MRI V2)."""
    if manifest is None:
        return SUPPORTED_MODALITIES
    if isinstance(manifest, dict):
        raw = manifest.get("required_modalities")
        if isinstance(raw, (list, tuple)) and len(raw) > 0:
            normalized: list[str] = []
            for item in raw:
                mod = str(item).strip().lower()
                if mod in SUPPORTED_MODALITIES and mod not in normalized:
                    normalized.append(mod)
            if normalized:
                return tuple(normalized)
        arch = manifest.get("architecture")
        if isinstance(arch, dict) and (
            arch.get("class_name") == "DualBranchTDAFiLMUNet"
            or arch.get("mri_channels") == 4
            or arch.get("in_channels") == 8
        ):
            return SUPPORTED_MODALITIES
        return LEGACY_REQUIRED_MODALITIES
    return SUPPORTED_MODALITIES


def resolve_manifest_required_modalities(manifest_path: Path | None = None) -> tuple[str, ...]:
    """Read required MRI modalities from manifest JSON on disk (falling back to 4-MRI V2)."""
    path = manifest_path if manifest_path is not None else _DEFAULT_MANIFEST_PATH
    if not path.is_file():
        return SUPPORTED_MODALITIES
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return extract_required_modalities(data)
    except (OSError, json.JSONDecodeError, ValueError, TypeError):
        pass
    return SUPPORTED_MODALITIES


def check_model_profile(
    *,
    shape: list[int],
    spacing_mm: list[float],
    affine: list[list[float]] | None = None,
    orientation: str | None = None,
    manifest_path: Path | None = None,
) -> tuple[bool, list[str]]:
    """Compare validated NIfTI geometry against the active AI model input profile."""
    resolved_manifest = manifest_path if manifest_path is not None else _DEFAULT_MANIFEST_PATH
    expected_shape, expected_spacing, tol, slice_axis = _load_manifest_profile(
        str(resolved_manifest)
    )

    warnings: list[str] = []
    if shape != expected_shape:
        warnings.append(
            f"Kích thước volume {tuple(shape)} khác cấu hình mô hình AI {tuple(expected_shape)}."
        )
    if not np.allclose(
        np.asarray(spacing_mm, dtype=np.float64),
        np.asarray(expected_spacing, dtype=np.float64),
        rtol=0.0,
        atol=tol,
    ):
        warnings.append(
            f"Voxel spacing {spacing_mm} mm khác cấu hình mô hình AI {expected_spacing} mm."
        )
    if affine is not None and not is_axis_aligned_affine(affine, tol=tol):
        warnings.append(
            "Ma trận affine bị nghiêng (oblique/shear), không thẳng trục với cấu hình mô hình AI."
        )
    else:
        resolved_orientation = orientation
        if resolved_orientation is None and affine is not None:
            try:
                _, resolved_orientation = extract_valid_orientation(
                    np.asarray(affine, dtype=np.float64)
                )
            except AppError:
                resolved_orientation = None
        if resolved_orientation is not None and (
            len(resolved_orientation) != 3
            or not (0 <= slice_axis < 3)
            or resolved_orientation[slice_axis] not in {"S", "I"}
        ):
            warnings.append(
                f"Hướng giải phẫu ({resolved_orientation}) không có trục lát cắt axial (S/I) "
                f"tại slice_axis={slice_axis}."
            )
    return len(warnings) == 0, warnings


def check_geometry_compatibility(
    expected: VolumeGeometry,
    actual: VolumeGeometry,
    *,
    tol_mm: float = 1e-4,
) -> None:
    """Ensure a sibling modality matches the existing volume's shape, spacing, and affine."""
    if expected.shape != actual.shape:
        raise AppError(
            status_code=422,
            code="geometry_mismatch",
            message="Hình dạng volume (shape) không khớp với modality đã có của ca.",
            details=[
                {
                    "field": "shape",
                    "reason": f"expected {expected.shape}, got {actual.shape}",
                    "type": "geometry_mismatch",
                }
            ],
        )

    if not np.allclose(
        np.asarray(expected.spacing_mm, dtype=np.float64),
        np.asarray(actual.spacing_mm, dtype=np.float64),
        rtol=0.0,
        atol=tol_mm,
    ):
        raise AppError(
            status_code=422,
            code="geometry_mismatch",
            message="Voxel spacing (mm) không khớp với modality đã có của ca.",
            details=[
                {
                    "field": "spacing_mm",
                    "reason": "Voxel spacing exceeds 1e-4 mm tolerance",
                    "type": "geometry_mismatch",
                }
            ],
        )

    if not np.allclose(
        np.asarray(expected.affine, dtype=np.float64),
        np.asarray(actual.affine, dtype=np.float64),
        rtol=0.0,
        atol=tol_mm,
    ):
        raise AppError(
            status_code=422,
            code="geometry_mismatch",
            message="Ma trận tọa độ affine (mm) không khớp với modality đã có của ca.",
            details=[
                {
                    "field": "affine",
                    "reason": "Affine matrix exceeds 1e-4 mm tolerance",
                    "type": "geometry_mismatch",
                }
            ],
        )


def _format_modality_label(modality: str) -> str:
    return "T1ce" if modality.lower() == "t1ce" else modality.upper()


def check_duplicate_volume_content(
    *,
    existing_volumes: Sequence[Any],
    incoming_sha256: str,
    incoming_content_sha256: str,
) -> None:
    """Reject a case volume whose raw file or voxel hash matches an existing modality."""
    for sibling in existing_volumes:
        sibling_sha256 = getattr(sibling, "sha256", None)
        sibling_content_sha256 = getattr(sibling, "content_sha256", None)
        wire_match = bool(sibling_sha256 and incoming_sha256 and sibling_sha256 == incoming_sha256)
        content_match = bool(
            sibling_content_sha256
            and incoming_content_sha256
            and sibling_content_sha256 == incoming_content_sha256
        )
        if wire_match or content_match:
            sibling_modality = str(getattr(sibling, "modality", ""))
            label = _format_modality_label(sibling_modality)
            raise AppError(
                status_code=422,
                code="duplicate_volume_content",
                message=(
                    f"Nội dung ảnh MRI trùng hệt với xung {label} đã tải lên của ca chụp. "
                    "Vui lòng kiểm tra để tránh tải nhầm cùng một tệp cho hai xung khác nhau."
                ),
                details=[
                    {
                        "field": "file",
                        "reason": (
                            f"Duplicate MRI content matches existing modality '{sibling_modality}'"
                        ),
                        "type": "duplicate_volume_content",
                        "matched_modality": sibling_modality,
                    }
                ],
            )


def check_duplicate_benchmark_volumes(
    volumes_by_modality: Sequence[tuple[str, ValidatedNiftiUpload]],
) -> None:
    """Reject a benchmark upload batch if any two MRI modalities contain identical image data."""
    seen_wire: dict[str, str] = {}
    seen_content: dict[str, str] = {}
    for modality, validated in volumes_by_modality:
        matched = seen_wire.get(validated.sha256)
        if matched is None and validated.content_sha256:
            matched = seen_content.get(validated.content_sha256)
        if matched is not None:
            cur_label = _format_modality_label(modality)
            prev_label = _format_modality_label(matched)
            raise AppError(
                status_code=422,
                code="duplicate_volume_content",
                message=(
                    f"Xung {cur_label} có nội dung ảnh MRI trùng hệt với xung {prev_label}. "
                    "Vui lòng kiểm tra để tránh chọn nhầm cùng một tệp cho hai xung khác nhau."
                ),
                details=[
                    {
                        "field": modality,
                        "reason": f"Duplicate MRI content matches modality '{matched}'",
                        "type": "duplicate_volume_content",
                        "matched_modality": matched,
                    }
                ],
            )
        seen_wire[validated.sha256] = modality
        if validated.content_sha256:
            seen_content[validated.content_sha256] = modality


def _detect_nifti_extension(filename: str | None) -> tuple[bool, str]:
    if not filename or not filename.strip():
        raise AppError(
            status_code=422,
            code="invalid_file_extension",
            message="Tên tệp tải lên không hợp lệ; chỉ chấp nhận .nii hoặc .nii.gz.",
        )
    lower_name = Path(filename.strip()).name.lower()
    if lower_name.endswith(".nii.gz"):
        return True, "application/gzip"
    if lower_name.endswith(".nii"):
        return False, "application/octet-stream"
    raise AppError(
        status_code=422,
        code="invalid_file_extension",
        message="Định dạng tệp không hợp lệ; chỉ chấp nhận .nii hoặc .nii.gz.",
    )


def _flush_and_fsync(handle: Any) -> None:
    handle.flush()
    os.fsync(handle.fileno())


async def _stream_upload_to_staging(
    *,
    upload: UploadFile,
    storage: LocalStorageAdapter,
    max_upload_bytes: int,
) -> tuple[StagedFile, Path]:
    staging_key = str(uuid.uuid4())
    validated_key, staged_path = storage._resolve_under(storage.staging_root, staging_key)
    storage._ensure_layout()

    digest = hashlib.sha256()
    total_bytes = 0
    handle = await asyncio.to_thread(open, staged_path, "wb")
    try:
        while True:
            chunk = await upload.read(_CHUNK_SIZE)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > max_upload_bytes:
                raise AppError(
                    status_code=413,
                    code="payload_too_large",
                    message="Dung lượng tệp tải lên vượt quá giới hạn cho phép.",
                )
            await asyncio.to_thread(handle.write, chunk)
            digest.update(chunk)
        await asyncio.to_thread(_flush_and_fsync, handle)
    except Exception:
        await asyncio.to_thread(handle.close)
        staged_path.unlink(missing_ok=True)
        raise
    else:
        await asyncio.to_thread(handle.close)

    if total_bytes == 0:
        staged_path.unlink(missing_ok=True)
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Tệp NIfTI rỗng.",
        )

    storage._chmod_file(staged_path)
    return (
        StagedFile(
            staging_key=validated_key,
            sha256=digest.hexdigest(),
            size_bytes=total_bytes,
        ),
        staged_path,
    )


def _decompress_gzip_bounded(
    src_path: Path,
    *,
    max_decompressed_bytes: int,
    temp_dir: Path | None = None,
) -> Path:
    with open(src_path, "rb") as magic_probe:
        magic = magic_probe.read(2)
    if magic != b"\x1f\x8b":
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Tệp .nii.gz không đúng chữ ký nén gzip.",
        )

    if temp_dir is not None:
        temp_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix="nifti-decomp-",
        suffix=".nii",
        dir=str(temp_dir) if temp_dir is not None else None,
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    if os.name != "nt":
        os.chmod(tmp_path, 0o600)
    total_out = 0
    try:
        with gzip.GzipFile(filename=src_path, mode="rb") as gz, open(tmp_path, "wb") as out_file:
            while True:
                try:
                    chunk = gz.read(_CHUNK_SIZE)
                except (EOFError, OSError, gzip.BadGzipFile, zlib.error) as exc:
                    raise AppError(
                        status_code=422,
                        code="invalid_nifti",
                        message="Tệp .nii.gz bị hỏng hoặc cắt cụt.",
                    ) from exc
                if not chunk:
                    break
                total_out += len(chunk)
                if total_out > max_decompressed_bytes:
                    raise AppError(
                        status_code=413,
                        code="payload_too_large",
                        message="Kích thước sau giải nén vượt quá giới hạn an toàn.",
                    )
                out_file.write(chunk)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return tmp_path


def _probe_single_file_nifti_class(nii_path: Path) -> type[nib.Nifti1Image | nib.Nifti2Image]:
    """Verify sizeof_hdr and single-file NIfTI magic bytes (n+1\\0 or n+2\\0\\r\\n\\x1a\\n)."""
    with open(nii_path, "rb") as probe:
        head = probe.read(540)
    if len(head) < 4:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Tệp NIfTI quá ngắn, không có header hợp lệ.",
        )
    size_le = struct.unpack("<i", head[:4])[0]
    size_be = struct.unpack(">i", head[:4])[0]
    if 348 in (size_le, size_be):
        if len(head) < 348 or head[344:348] != b"n+1\x00":
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp NIfTI-1 không đúng chữ ký single-file (n+1\\x00).",
            )
        return nib.Nifti1Image
    if 540 in (size_le, size_be):
        if len(head) < 540 or head[4:12] != b"n+2\x00\r\n\x1a\n":
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp NIfTI-2 không đúng chữ ký single-file (n+2).",
            )
        return nib.Nifti2Image
    raise AppError(
        status_code=422,
        code="invalid_nifti",
        message="Header NIfTI không đúng kích thước chuẩn (348 hoặc 540 bytes).",
    )


def _probe_nifti_header_class(
    head: bytes,
) -> tuple[type[nib.Nifti1Header | nib.Nifti2Header], int]:
    if len(head) < 4:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Tệp NIfTI quá ngắn, không có header hợp lệ.",
        )
    size_le = struct.unpack("<i", head[:4])[0]
    size_be = struct.unpack(">i", head[:4])[0]
    if 348 in (size_le, size_be):
        if len(head) < 348 or head[344:348] != b"n+1\x00":
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp NIfTI-1 không đúng chữ ký single-file (n+1\\x00).",
            )
        return nib.Nifti1Header, 348
    if 540 in (size_le, size_be):
        if len(head) < 540 or head[4:12] != b"n+2\x00\r\n\x1a\n":
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp NIfTI-2 không đúng chữ ký single-file (n+2).",
            )
        return nib.Nifti2Header, 540
    raise AppError(
        status_code=422,
        code="invalid_nifti",
        message="Header NIfTI không đúng kích thước chuẩn (348 hoặc 540 bytes).",
    )


def _validate_nifti_header(
    header_cls: type[nib.Nifti1Header | nib.Nifti2Header],
    header_bytes: bytes,
    min_hdr: int,
) -> tuple[list[int], list[float], np.ndarray, str, np.dtype[Any], int, int, float, float]:
    try:
        header = header_cls.from_fileobj(io.BytesIO(header_bytes))
    except _NIFTI_HEADER_ERRORS as exc:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Không thể đọc header NIfTI hợp lệ.",
        ) from exc

    try:
        shape = [int(dim) for dim in header.get_data_shape()]
        if len(shape) != 3 or any(dim <= 0 for dim in shape):
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Chỉ chấp nhận ảnh NIfTI scalar 3D có kích thước dương.",
            )

        dtype = header.get_data_dtype()
        if dtype.fields is not None or dtype.kind not in {"i", "u", "f"}:
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message=(
                    "Chỉ chấp nhận dữ liệu cường độ số thực hoặc số nguyên "
                    "(không nhận RGB/complex)."
                ),
            )

        spatial_unit, _ = header.get_xyzt_units()
        unit_scale = _SPATIAL_UNIT_SCALE_TO_MM.get(str(spatial_unit))
        if unit_scale is None:
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Đơn vị không gian NIfTI không xác định hoặc không được hỗ trợ.",
            )

        qform_raw, qcode = header.get_qform(coded=True)
        sform_raw, scode = header.get_sform(coded=True)
        qcode_int = int(qcode)
        scode_int = int(scode)
        if qcode_int < 0 or scode_int < 0:
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Mã qform_code/sform_code của NIfTI không hợp lệ.",
            )
        if qcode_int == 0 and scode_int == 0:
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp NIfTI thiếu hệ tọa độ không gian vật lý (qform/sform).",
            )

        raw_vox_offset = int(header.get_data_offset())
        single_vox_offset = int(header.single_vox_offset)
        raw_slope, raw_inter = header.get_slope_inter()
    except AppError:
        raise
    except _NIFTI_HEADER_ERRORS as exc:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Header NIfTI chứa trường dữ liệu không hợp lệ hoặc bị hỏng.",
        ) from exc

    qform_mm: np.ndarray | None = None
    if qcode_int > 0 and qform_raw is not None:
        qform_mm = np.array(qform_raw, dtype=np.float64, copy=True)
        qform_mm[:3, :] *= unit_scale

    sform_mm: np.ndarray | None = None
    if scode_int > 0 and sform_raw is not None:
        sform_mm = np.array(sform_raw, dtype=np.float64, copy=True)
        sform_mm[:3, :] *= unit_scale

    if qform_mm is not None and sform_mm is not None:
        if not np.allclose(qform_mm, sform_mm, rtol=0.0, atol=1e-2):
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Ma trận qform và sform của NIfTI mâu thuẫn đáng kể.",
            )

    affine_mm = sform_mm if sform_mm is not None else qform_mm
    if affine_mm is None or affine_mm.shape != (4, 4) or not np.isfinite(affine_mm).all():
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Ma trận affine không hợp lệ.",
        )

    det = abs(float(np.linalg.det(affine_mm[:3, :3])))
    if not np.isfinite(det) or det <= 1e-8:
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Ma trận affine suy biến (không khả nghịch).",
        )

    spacing_mm = [float(np.linalg.norm(affine_mm[:3, idx])) for idx in range(3)]
    if any(not np.isfinite(s) or s <= 0.0 for s in spacing_mm):
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Voxel spacing phải dương và hữu hạn.",
        )

    _, orientation = extract_valid_orientation(affine_mm)

    num_voxels = math.prod(shape)
    raw_voxel_bytes = num_voxels * max(1, int(dtype.itemsize))
    if raw_vox_offset < 0 or (0 < raw_vox_offset < min_hdr):
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message="Header NIfTI có vox_offset không hợp lệ.",
        )
    effective_vox_offset = raw_vox_offset if raw_vox_offset > 0 else single_vox_offset
    slope = 1.0 if raw_slope is None else float(raw_slope)
    inter = 0.0 if raw_inter is None else float(raw_inter)

    return (
        shape,
        spacing_mm,
        affine_mm,
        orientation,
        dtype,
        effective_vox_offset,
        raw_voxel_bytes,
        slope,
        inter,
    )


def _check_voxel_chunk_finite(
    aligned_bytes: bytes,
    *,
    dtype: np.dtype[Any],
    slope: float,
    inter: float,
    needs_scaled_check: bool,
) -> None:
    arr = np.frombuffer(aligned_bytes, dtype=dtype)
    if dtype.kind == "f" and not np.isfinite(arr).all():
        raise AppError(
            status_code=422,
            code="non_finite_intensity",
            message="Dữ liệu cường độ chứa giá trị NaN hoặc Inf không hợp lệ.",
        )
    if needs_scaled_check:
        scaled = arr.astype(np.float64) * slope + inter
        if not np.isfinite(scaled).all():
            raise AppError(
                status_code=422,
                code="non_finite_intensity",
                message="Dữ liệu cường độ chứa giá trị NaN hoặc Inf không hợp lệ.",
            )


def _read_stream_chunk(stream: Any, size: int, is_gzip: bool) -> bytes:
    try:
        return stream.read(size)
    except (EOFError, OSError, gzip.BadGzipFile, zlib.error) as exc:
        msg = "Tệp .nii.gz bị hỏng hoặc cắt cụt." if is_gzip else "Tệp NIfTI bị hỏng hoặc cắt cụt."
        raise AppError(
            status_code=422,
            code="invalid_nifti",
            message=msg,
        ) from exc


def _inspect_nifti_stream(
    staged_path: Path,
    *,
    is_gzip: bool,
    max_decompressed_bytes: int = DEFAULT_MAX_DECOMPRESSED_BYTES,
) -> tuple[list[int], list[float], list[list[float]], str, str, str]:
    """Validate a staged .nii or .nii.gz in a single streaming pass with zero temp files."""
    raw_file_size = 0
    if is_gzip:
        with open(staged_path, "rb") as magic_probe:
            magic = magic_probe.read(2)
        if magic != b"\x1f\x8b":
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message="Tệp .nii.gz không đúng chữ ký nén gzip.",
            )
        stream_ctx: Any = gzip.GzipFile(filename=staged_path, mode="rb")
    else:
        raw_file_size = staged_path.stat().st_size
        stream_ctx = open(staged_path, "rb")

    with stream_ctx as stream:
        head_buf = bytearray()
        while len(head_buf) < 540:
            piece = _read_stream_chunk(stream, 540 - len(head_buf), is_gzip)
            if not piece:
                break
            head_buf.extend(piece)
            if len(head_buf) > max_decompressed_bytes:
                raise AppError(
                    status_code=413,
                    code="payload_too_large",
                    message="Kích thước sau giải nén vượt quá giới hạn an toàn.",
                )

        head = bytes(head_buf)
        stream_pos = len(head)
        header_cls, min_hdr = _probe_nifti_header_class(head)
        (
            shape,
            spacing_mm,
            affine_mm,
            orientation,
            dtype,
            effective_vox_offset,
            raw_voxel_bytes,
            slope,
            inter,
        ) = _validate_nifti_header(header_cls, head[:min_hdr], min_hdr)

        vox_start = effective_vox_offset
        vox_end = effective_vox_offset + raw_voxel_bytes

        # For uncompressed .nii check real file size first so forged giant dims return 422 not 413.
        if not is_gzip:
            if vox_end > raw_file_size:
                raise AppError(
                    status_code=422,
                    code="invalid_nifti",
                    message=(
                        "Header NIfTI khai báo kích thước voxel vượt quá dung lượng tệp thực tế."
                    ),
                )
            if raw_voxel_bytes > max_decompressed_bytes:
                raise AppError(
                    status_code=413,
                    code="payload_too_large",
                    message="Kích thước dữ liệu voxel vượt quá giới hạn an toàn.",
                )

        scaling_is_non_finite = not (math.isfinite(slope) and math.isfinite(inter))
        needs_scaled_check = (
            scaling_is_non_finite
            or (dtype.kind == "f" and dtype.itemsize >= 8 and (slope != 1.0 or inter != 0.0))
            or abs(slope) > 1e100
            or abs(inter) > 1e100
        )
        needs_voxel_scan = (dtype.kind == "f") or needs_scaled_check

        canonical_dtype = dtype.newbyteorder("<") if dtype.itemsize > 1 else dtype
        norm_slope = 0.0 if slope == 0.0 else float(slope)
        norm_inter = 0.0 if inter == 0.0 else float(inter)
        content_digest = hashlib.sha256()
        content_digest.update(
            f"nifti-voxel-v1|shape={','.join(map(str, shape))}|dtype={canonical_dtype.str}"
            f"|slope={norm_slope!r}|inter={norm_inter!r}|".encode("ascii")
        )
        needs_byteswap = dtype.itemsize > 1 and dtype != canonical_dtype
        hash_rem = b""

        itemsize = max(1, int(dtype.itemsize))
        rem = b""

        def _process_chunk(chunk_start: int, chunk_bytes: bytes) -> None:
            nonlocal rem, hash_rem
            if not chunk_bytes:
                return
            chunk_end = chunk_start + len(chunk_bytes)
            overlap_start = max(chunk_start, vox_start)
            overlap_end = min(chunk_end, vox_end)
            if overlap_start >= overlap_end:
                return
            piece = chunk_bytes[overlap_start - chunk_start : overlap_end - chunk_start]
            if needs_byteswap:
                h_data = hash_rem + piece if hash_rem else piece
                h_rem_len = len(h_data) % itemsize
                if h_rem_len:
                    aligned_hash = h_data[:-h_rem_len]
                    hash_rem = h_data[-h_rem_len:]
                else:
                    aligned_hash = h_data
                    hash_rem = b""
                if aligned_hash:
                    content_digest.update(
                        np.frombuffer(aligned_hash, dtype=dtype).byteswap().tobytes()
                    )
            else:
                content_digest.update(piece)

            if not needs_voxel_scan:
                return
            data = rem + piece if rem else piece
            rem_len = len(data) % itemsize
            if rem_len:
                aligned = data[:-rem_len]
                rem = data[-rem_len:]
            else:
                aligned = data
                rem = b""
            if aligned:
                _check_voxel_chunk_finite(
                    aligned,
                    dtype=dtype,
                    slope=slope,
                    inter=inter,
                    needs_scaled_check=needs_scaled_check,
                )

        if len(head) > min_hdr:
            _process_chunk(min_hdr, head[min_hdr:])

        while True:
            chunk = _read_stream_chunk(stream, _CHUNK_SIZE, is_gzip)
            if not chunk:
                break
            chunk_start = stream_pos
            stream_pos += len(chunk)
            if stream_pos > max_decompressed_bytes:
                raise AppError(
                    status_code=413,
                    code="payload_too_large",
                    message="Kích thước sau giải nén vượt quá giới hạn an toàn.",
                )
            _process_chunk(chunk_start, chunk)

        if stream_pos < vox_end:
            raise AppError(
                status_code=422,
                code="invalid_nifti",
                message=("Header NIfTI khai báo kích thước voxel vượt quá dung lượng tệp thực tế."),
            )
        if raw_voxel_bytes > max_decompressed_bytes:
            raise AppError(
                status_code=413,
                code="payload_too_large",
                message="Kích thước dữ liệu voxel vượt quá giới hạn an toàn.",
            )

        return (
            shape,
            [float(s) for s in spacing_mm],
            [[float(cell) for cell in row] for row in affine_mm.tolist()],
            orientation,
            str(dtype),
            content_digest.hexdigest(),
        )


def _decompress_and_inspect_sync(
    *,
    staged_path: Path,
    staging_root: Path,  # retained for call-site compatibility
    is_gzip: bool,
    max_decompressed_bytes: int,
) -> tuple[list[int], list[float], list[list[float]], str, str, str]:
    _ = staging_root
    try:
        return _inspect_nifti_stream(
            staged_path,
            is_gzip=is_gzip,
            max_decompressed_bytes=max_decompressed_bytes,
        )
    except Exception:
        staged_path.unlink(missing_ok=True)
        raise


async def validate_and_stage_nifti_upload(
    *,
    upload: UploadFile,
    storage: LocalStorageAdapter,
    max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES,
    max_decompressed_bytes: int = DEFAULT_MAX_DECOMPRESSED_BYTES,
) -> ValidatedNiftiUpload:
    """Stream an uploaded NIfTI file to staging and validate in a single pass."""
    is_gzip, media_type = _detect_nifti_extension(upload.filename)
    t_stage_start = time.perf_counter()
    staged_file, staged_path = await _stream_upload_to_staging(
        upload=upload,
        storage=storage,
        max_upload_bytes=max_upload_bytes,
    )
    stage_ms = (time.perf_counter() - t_stage_start) * 1000.0

    t_val_start = time.perf_counter()
    shape, spacing_mm, affine, orientation, datatype, content_sha256 = await asyncio.to_thread(
        _decompress_and_inspect_sync,
        staged_path=staged_path,
        staging_root=storage.staging_root,
        is_gzip=is_gzip,
        max_decompressed_bytes=max_decompressed_bytes,
    )
    validate_ms = (time.perf_counter() - t_val_start) * 1000.0

    return ValidatedNiftiUpload(
        staged_file=staged_file,
        media_type=media_type,
        shape=shape,
        spacing_mm=spacing_mm,
        affine=affine,
        orientation=orientation,
        datatype=datatype,
        size_bytes=staged_file.size_bytes,
        sha256=staged_file.sha256,
        content_sha256=content_sha256,
        stage_ms=stage_ms,
        validate_ms=validate_ms,
    )
