"""Add content_sha256 column and partial unique index on active case volumes.

Revision ID: 0010_volume_content_sha256
Revises: 0009_four_mri_modalities
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0010_volume_content_sha256"
down_revision: str | Sequence[str] | None = "0009_four_mri_modalities"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "volumes",
        sa.Column("content_sha256", sa.CHAR(length=64), nullable=True),
    )
    op.create_index(
        "ux_volumes_case_content_sha256_active",
        "volumes",
        ["case_id", "content_sha256"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL AND content_sha256 IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ux_volumes_case_content_sha256_active", table_name="volumes")
    op.drop_column("volumes", "content_sha256")
