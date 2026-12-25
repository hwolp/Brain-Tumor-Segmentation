from __future__ import annotations

import hashlib
import hmac
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import torch
from torch import nn
from torch.nn import functional as F


class CheckpointVerificationError(RuntimeError):
    """Raised when a model checkpoint fails integrity or architecture verification."""


class DoubleConv(nn.Module):
    """Two 3x3 conv-BN-ReLU blocks followed by 2D spatial dropout."""

    def __init__(self, in_channels: int, out_channels: int, dropout: float) -> None:
        super().__init__()
        self.block = nn.Sequential(
            nn.Conv2d(in_channels, out_channels, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(out_channels),
            nn.ReLU(inplace=True),
            nn.Conv2d(out_channels, out_channels, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(out_channels),
            nn.ReLU(inplace=True),
            nn.Dropout2d(dropout) if dropout > 0 else nn.Identity(),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.block(x)


class Down(nn.Module):
    """Encoder stage: 2x2 max-pooling followed by DoubleConv."""

    def __init__(self, in_channels: int, out_channels: int, dropout: float) -> None:
        super().__init__()
        self.block = nn.Sequential(
            nn.MaxPool2d(2),
            DoubleConv(in_channels, out_channels, dropout),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.block(x)


class Up(nn.Module):
    """Decoder stage: 2x2 transposed conv, skip alignment padding, and DoubleConv."""

    def __init__(self, in_channels: int, skip_channels: int, out_channels: int, dropout: float) -> None:
        super().__init__()
        self.up = nn.ConvTranspose2d(in_channels, in_channels // 2, kernel_size=2, stride=2)
        self.conv = DoubleConv(in_channels // 2 + skip_channels, out_channels, dropout)

    def forward(self, x: torch.Tensor, skip: torch.Tensor) -> torch.Tensor:
        x = self.up(x)
        dy = skip.size(2) - x.size(2)
        dx = skip.size(3) - x.size(3)
        if dy != 0 or dx != 0:
            x = F.pad(x, [dx // 2, dx - dx // 2, dy // 2, dy - dy // 2])
        return self.conv(torch.cat([skip, x], dim=1))


class TDASegUNet(nn.Module):
    """2D U-Net with 6 input channels: [FLAIR, T1ce, FLAIR-H0, FLAIR-H1, T1ce-H0, T1ce-H1].

    Layer names (`i`, `d1`..`d4`, `u1`..`u4`, `out`) match the verified Demo2 checkpoint.
    """

    def __init__(self, in_channels: int = 6, num_classes: int = 4, base: int = 16) -> None:
        super().__init__()
        if in_channels <= 0 or num_classes <= 0 or base <= 0:
            raise ValueError("in_channels, num_classes, and base must be positive integers")
        self.in_channels = in_channels
        self.num_classes = num_classes
        self.base = base
        self.checkpoint_sha256: str | None = None

        self.i = DoubleConv(in_channels, base, 0.2)
        self.d1 = Down(base, base * 2, 0.2)
        self.d2 = Down(base * 2, base * 4, 0.3)
        self.d3 = Down(base * 4, base * 8, 0.3)
        self.d4 = Down(base * 8, base * 16, 0.5)
        self.u1 = Up(base * 16, base * 8, base * 8, 0.5)
        self.u2 = Up(base * 8, base * 4, base * 4, 0.3)
        self.u3 = Up(base * 4, base * 2, base * 2, 0.2)
        self.u4 = Up(base * 2, base, base, 0.2)
        self.out = nn.Conv2d(base, num_classes, kernel_size=1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x1 = self.i(x)
        x2 = self.d1(x1)
        x3 = self.d2(x2)
        x4 = self.d3(x3)
        x5 = self.d4(x4)
        x = self.u1(x5, x4)
        x = self.u2(x, x3)
        x = self.u3(x, x2)
        x = self.u4(x, x1)
        return self.out(x)


class _ResNetBasicBlock(nn.Module):
    """Residual 3x3 BasicBlock matching ResNet-34 layer structure without torchvision."""

    expansion = 1

    def __init__(
        self,
        in_channels: int,
        out_channels: int,
        stride: int = 1,
        downsample: nn.Module | None = None,
    ) -> None:
        super().__init__()
        self.conv1 = nn.Conv2d(
            in_channels, out_channels, kernel_size=3, stride=stride, padding=1, bias=False
        )
        self.bn1 = nn.BatchNorm2d(out_channels)
        self.relu = nn.ReLU(inplace=True)
        self.conv2 = nn.Conv2d(
            out_channels, out_channels, kernel_size=3, stride=1, padding=1, bias=False
        )
        self.bn2 = nn.BatchNorm2d(out_channels)
        self.downsample = downsample

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        identity = x if self.downsample is None else self.downsample(x)
        out = self.relu(self.bn1(self.conv1(x)))
        out = self.bn2(self.conv2(out))
        return self.relu(out + identity)


def _make_resnet_stage(
    in_channels: int, out_channels: int, blocks: int, stride: int = 1
) -> nn.Sequential:
    """Build one ResNet-34 residual stage."""
    downsample: nn.Module | None = None
    if stride != 1 or in_channels != out_channels:
        downsample = nn.Sequential(
            nn.Conv2d(in_channels, out_channels, kernel_size=1, stride=stride, bias=False),
            nn.BatchNorm2d(out_channels),
        )
    layers: list[nn.Module] = [_ResNetBasicBlock(in_channels, out_channels, stride, downsample)]
    for _ in range(1, blocks):
        layers.append(_ResNetBasicBlock(out_channels, out_channels, stride=1))
    return nn.Sequential(*layers)


class DoubleConvGN(nn.Sequential):
    """Two 3x3 Conv-GroupNorm-ReLU blocks followed by 2D spatial dropout."""

    def __init__(self, inputs: int, outputs: int, dropout: float) -> None:
        groups = 8 if outputs % 8 == 0 else (4 if outputs % 4 == 0 else 1)
        super().__init__(
            nn.Conv2d(inputs, outputs, 3, padding=1, bias=False),
            nn.GroupNorm(groups, outputs),
            nn.ReLU(inplace=True),
            nn.Conv2d(outputs, outputs, 3, padding=1, bias=False),
            nn.GroupNorm(groups, outputs),
            nn.ReLU(inplace=True),
            nn.Dropout2d(dropout),
        )


class FiLMLayer(nn.Module):
    """Zero-initialized residual Feature-wise Linear Modulation: (1 + gamma) * feat + beta."""

    def __init__(self, cond_dim: int, num_channels: int) -> None:
        super().__init__()
        self.proj = nn.Linear(cond_dim, 2 * num_channels)
        nn.init.zeros_(self.proj.weight)
        nn.init.zeros_(self.proj.bias)

    def forward(self, feat: torch.Tensor, cond: torch.Tensor) -> torch.Tensor:
        gamma, beta = self.proj(cond).chunk(2, dim=1)
        gamma = gamma.unsqueeze(-1).unsqueeze(-1)
        beta = beta.unsqueeze(-1).unsqueeze(-1)
        return feat * (1.0 + gamma) + beta


class TDATopologyEncoder(nn.Module):
    """CoordConv topology encoder mapping 4 TDA Persistence Images to a condition vector."""

    coord_grid: torch.Tensor

    def __init__(self, in_channels: int = 4, topo_dim: int = 64, grid_size: int = 32) -> None:
        super().__init__()
        self.grid_size = grid_size
        coords = torch.linspace(-1.0, 1.0, grid_size)
        yy, xx = torch.meshgrid(coords, coords, indexing="ij")
        self.register_buffer(
            "coord_grid", torch.stack([xx, yy], dim=0).unsqueeze(0), persistent=False
        )

        self.conv = nn.Sequential(
            nn.Conv2d(in_channels + 2, 16, kernel_size=3, stride=2, padding=1, bias=False),
            nn.GroupNorm(4, 16),
            nn.SiLU(inplace=True),
            nn.Conv2d(16, 32, kernel_size=3, stride=2, padding=1, bias=False),
            nn.GroupNorm(8, 32),
            nn.SiLU(inplace=True),
            nn.Conv2d(32, 64, kernel_size=3, stride=2, padding=1, bias=False),
            nn.GroupNorm(8, 64),
            nn.SiLU(inplace=True),
        )
        self.pool = nn.AdaptiveAvgPool2d((4, 4))
        self.mlp = nn.Sequential(
            nn.Flatten(),
            nn.Linear(64 * 4 * 4, 128),
            nn.LayerNorm(128),
            nn.SiLU(inplace=True),
            nn.Dropout(0.1),
            nn.Linear(128, topo_dim),
            nn.SiLU(inplace=True),
        )

    def forward(self, topo: torch.Tensor) -> torch.Tensor:
        if topo.shape[-2:] != (self.grid_size, self.grid_size):
            topo = F.interpolate(
                topo,
                size=(self.grid_size, self.grid_size),
                mode="bilinear",
                align_corners=False,
            )
        coords = self.coord_grid.expand(topo.size(0), -1, -1, -1).to(
            device=topo.device, dtype=topo.dtype
        )
        x = torch.cat([topo, coords], dim=1)
        x = self.conv(x)
        x = self.pool(x)
        return self.mlp(x)


class ResNet34MRIEncoder(nn.Module):
    """ResNet-34 encoder for 4 MRI modalities retaining full spatial resolution in the stem."""

    def __init__(
        self,
        mri_channels: int = 4,
        widths: tuple[int, ...] = (16, 32, 64, 128, 256),
    ) -> None:
        super().__init__()
        self.stem = nn.Sequential(
            nn.Conv2d(mri_channels, 64, kernel_size=3, stride=1, padding=1, bias=False),
            nn.BatchNorm2d(64),
            nn.ReLU(inplace=True),
        )
        self.pool = nn.MaxPool2d(kernel_size=3, stride=2, padding=1)
        self.stages = nn.ModuleList(
            [
                _make_resnet_stage(64, 64, blocks=3, stride=1),
                _make_resnet_stage(64, 128, blocks=4, stride=2),
                _make_resnet_stage(128, 256, blocks=6, stride=2),
                _make_resnet_stage(256, 512, blocks=3, stride=2),
            ]
        )
        self.projections = nn.ModuleList(
            nn.Conv2d(a, b, kernel_size=1, bias=False)
            for a, b in zip((64, 64, 128, 256, 512), widths, strict=True)
        )

    def forward(self, mri: torch.Tensor) -> list[torch.Tensor]:
        x = self.stem(mri)
        features = [self.projections[0](x)]
        x = self.pool(x)
        for i, stage in enumerate(self.stages, start=1):
            x = stage(x)
            features.append(self.projections[i](x))
        return features


class DualBranchTDAFiLMUNet(nn.Module):
    """Dual-Branch ResNet-34 (4 MRI) + CoordConv TDA Encoder + Multi-Scale Zero-Init FiLM."""

    def __init__(
        self,
        mri_channels: int = 4,
        tda_channels: int = 4,
        num_classes: int = 4,
        topo_dim: int = 64,
        grid_size: int = 32,
    ) -> None:
        super().__init__()
        if (
            mri_channels <= 0
            or tda_channels <= 0
            or num_classes <= 0
            or topo_dim <= 0
            or grid_size <= 0
        ):
            raise ValueError(
                "mri_channels, tda_channels, num_classes, topo_dim, and grid_size must be positive"
            )
        self.mri_channels = mri_channels
        self.tda_channels = tda_channels
        self.in_channels = mri_channels + tda_channels
        self.num_classes = num_classes
        self.topo_dim = topo_dim
        self.grid_size = grid_size
        self.checkpoint_sha256: str | None = None

        widths = (16, 32, 64, 128, 256)
        self.mri_encoder = ResNet34MRIEncoder(mri_channels, widths)
        self.tda_encoder = TDATopologyEncoder(tda_channels, topo_dim=topo_dim, grid_size=grid_size)

        self.film_bottleneck = FiLMLayer(topo_dim, 256)
        self.film_dec128 = FiLMLayer(topo_dim, 128)
        self.film_dec64 = FiLMLayer(topo_dim, 64)

        self.up = nn.ModuleList(
            nn.ConvTranspose2d(b, a, 2, 2)
            for a, b in reversed(list(zip(widths[:-1], widths[1:], strict=True)))
        )
        self.decoder = nn.ModuleList(
            DoubleConvGN(2 * a, a, d)
            for a, d in zip(reversed(widths[:-1]), (0.4, 0.3, 0.2, 0.15), strict=True)
        )
        self.out = nn.Conv2d(16, num_classes, kernel_size=1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        mri = x[:, : self.mri_channels]
        topo = x[:, self.mri_channels :]

        features = self.mri_encoder(mri)
        topo_vec = self.tda_encoder(topo)

        h = self.film_bottleneck(features[-1], topo_vec)
        dec_films = (self.film_dec128, self.film_dec64, None, None)
        for up, block, skip, film in zip(
            self.up, self.decoder, reversed(features[:-1]), dec_films, strict=True
        ):
            h = up(h)
            dy = skip.size(2) - h.size(2)
            dx = skip.size(3) - h.size(3)
            if dy != 0 or dx != 0:
                h = F.pad(h, [dx // 2, dx - dx // 2, dy // 2, dy - dy // 2])
            h = block(torch.cat([skip, h], dim=1))
            if film is not None:
                h = film(h, topo_vec)
        return self.out(h)


def predict_with_tta(net: nn.Module, x: torch.Tensor, mri_channels: int = 4) -> torch.Tensor:
    """8x Dihedral TTA: transform only MRI channels while keeping TDA Persistence Images fixed."""
    mri, topo = x[:, :mri_channels], x[:, mri_channels:]
    probs_sum: torch.Tensor | None = None
    for flip_h in (False, True):
        for k in range(4):
            m = mri.flip([3]) if flip_h else mri
            if k:
                m = m.rot90(k, [2, 3])
            logits = net(torch.cat([m, topo], dim=1))
            probs = logits.float().softmax(dim=1)
            if k:
                probs = probs.rot90(-k, [2, 3])
            if flip_h:
                probs = probs.flip([3])
            probs_sum = probs if probs_sum is None else (probs_sum + probs)
    assert probs_sum is not None
    return probs_sum / 8.0


def compute_sha256(path: str | Path, chunk_size: int = 1024 * 1024) -> str:
    """Compute the lowercase SHA-256 hex digest of a file using streaming reads."""
    file_path = Path(path)
    if not file_path.is_file():
        raise FileNotFoundError(f"File not found for SHA-256 verification: {file_path}")
    digest = hashlib.sha256()
    with file_path.open("rb") as fh:
        while chunk := fh.read(chunk_size):
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_device(device: str | torch.device) -> torch.device:
    """Resolve an explicit device without silent CUDA-to-CPU fallback."""
    resolved = torch.device(device)
    if resolved.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError(
            f"Requested device '{resolved}' is unavailable because CUDA is not available"
        )
    return resolved


def _extract_state_dict(payload: Any) -> dict[str, torch.Tensor]:
    """Extract and validate a tensor state_dict from a loaded checkpoint payload."""
    if not isinstance(payload, Mapping) or not payload:
        raise CheckpointVerificationError("Checkpoint payload must be a non-empty mapping")

    if "model" in payload:
        candidate = payload["model"]
        if not isinstance(candidate, Mapping) or not candidate:
            raise CheckpointVerificationError(
                "Checkpoint key 'model' must map to a non-empty state_dict"
            )
    else:
        candidate = payload

    state_dict: dict[str, torch.Tensor] = {}
    for key, value in candidate.items():
        if not isinstance(key, str) or not isinstance(value, torch.Tensor):
            raise CheckpointVerificationError(
                "Checkpoint missing 'model' state_dict or contains non-tensor entries in state_dict"
            )
        state_dict[key] = value
    return state_dict


def _instantiate_model(
    *,
    architecture: str,
    in_channels: int,
    num_classes: int,
    base: int,
    mri_channels: int | None,
    tda_channels: int,
    topo_dim: int,
    grid_size: int,
) -> nn.Module:
    if architecture == "TDASegUNet":
        return TDASegUNet(in_channels=in_channels, num_classes=num_classes, base=base)
    if architecture == "DualBranchTDAFiLMUNet":
        resolved_mri = mri_channels if mri_channels is not None else (in_channels - tda_channels)
        return DualBranchTDAFiLMUNet(
            mri_channels=resolved_mri,
            tda_channels=tda_channels,
            num_classes=num_classes,
            topo_dim=topo_dim,
            grid_size=grid_size,
        )
    raise CheckpointVerificationError(f"Unsupported model architecture: {architecture!r}")


def load_verified_model(
    checkpoint_path: str | Path,
    expected_sha256: str,
    device: str | torch.device = "cpu",
    in_channels: int = 6,
    num_classes: int = 4,
    base: int = 16,
    *,
    architecture: str = "TDASegUNet",
    mri_channels: int | None = None,
    tda_channels: int = 4,
    topo_dim: int = 64,
    grid_size: int = 32,
) -> nn.Module:
    """Verify checkpoint SHA-256 and load the requested segmentation architecture in eval mode."""
    ckpt_path = Path(checkpoint_path)
    if not ckpt_path.is_file():
        raise FileNotFoundError(f"Checkpoint file does not exist: {ckpt_path}")

    normalized_expected = str(expected_sha256).strip().lower()
    if len(normalized_expected) != 64 or any(
        ch not in "0123456789abcdef" for ch in normalized_expected
    ):
        raise CheckpointVerificationError(
            "expected_sha256 must be a valid 64-character hex SHA-256 string"
        )

    actual_sha256 = compute_sha256(ckpt_path)
    if not hmac.compare_digest(actual_sha256, normalized_expected):
        raise CheckpointVerificationError(
            f"Checkpoint SHA-256 mismatch: expected {normalized_expected}, got {actual_sha256}"
        )

    resolved_device = _resolve_device(device)

    try:
        payload = torch.load(ckpt_path, map_location=resolved_device, weights_only=True)
    except Exception as exc:
        raise CheckpointVerificationError(f"Failed to load checkpoint safely: {exc}") from exc

    state_dict = _extract_state_dict(payload)
    model = _instantiate_model(
        architecture=architecture,
        in_channels=in_channels,
        num_classes=num_classes,
        base=base,
        mri_channels=mri_channels,
        tda_channels=tda_channels,
        topo_dim=topo_dim,
        grid_size=grid_size,
    )
    expected_sd = model.state_dict()

    expected_keys = set(expected_sd.keys())
    actual_keys = set(state_dict.keys())
    missing = sorted(expected_keys - actual_keys)
    unexpected = sorted(actual_keys - expected_keys)
    if missing or unexpected:
        raise CheckpointVerificationError(
            f"Checkpoint architecture key mismatch: "
            f"missing={missing[:10]}, unexpected={unexpected[:10]}"
        )

    shape_mismatches = [
        f"{k}: expected {tuple(expected_sd[k].shape)}, got {tuple(state_dict[k].shape)}"
        for k in expected_sd
        if expected_sd[k].shape != state_dict[k].shape
    ]
    if shape_mismatches:
        raise CheckpointVerificationError(
            f"Checkpoint tensor shape mismatch: {shape_mismatches[:10]}"
        )

    try:
        model.load_state_dict(state_dict, strict=True)
    except Exception as exc:
        raise CheckpointVerificationError(f"Strict state_dict load failed: {exc}") from exc

    for name, tensor in model.state_dict().items():
        if tensor.is_floating_point() and not torch.isfinite(tensor).all():
            raise CheckpointVerificationError(f"Non-finite parameter/buffer detected in '{name}'")

    model.checkpoint_sha256 = normalized_expected  # type: ignore[attr-defined]
    model.to(resolved_device)
    model.eval()
    return model
