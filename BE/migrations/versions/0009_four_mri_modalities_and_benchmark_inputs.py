"""Expand clinical MRI volumes to 4 modalities and support optional T1/T2 benchmark inputs.

Revision ID: 0009_four_mri_modalities
Revises: 0008_admin_ai_benchmarks
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0009_four_mri_modalities"
down_revision: str | Sequence[str] | None = "0008_admin_ai_benchmarks"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        """
        DO $$
        DECLARE r record;
        BEGIN
            FOR r IN
                SELECT conname
                FROM pg_constraint
                WHERE conrelid = 'public.volumes'::regclass
                  AND contype = 'c'
                  AND pg_get_constraintdef(oid) ILIKE '%modality%'
            LOOP
                EXECUTE format('ALTER TABLE public.volumes DROP CONSTRAINT %I', r.conname);
            END LOOP;
        END $$;
        """
    )
    op.create_check_constraint(
        op.f("ck_volumes_modality"),
        "volumes",
        "modality IN ('flair', 't1ce', 't1', 't2')",
    )

    op.add_column(
        "admin_benchmark_runs",
        sa.Column("t1_file_id", sa.Uuid(as_uuid=True), nullable=True),
    )
    op.add_column(
        "admin_benchmark_runs",
        sa.Column("t2_file_id", sa.Uuid(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        op.f("fk_admin_benchmark_runs_t1_file_id_stored_files"),
        "admin_benchmark_runs",
        "stored_files",
        ["t1_file_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.create_foreign_key(
        op.f("fk_admin_benchmark_runs_t2_file_id_stored_files"),
        "admin_benchmark_runs",
        "stored_files",
        ["t2_file_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.create_index(
        "ix_admin_benchmark_runs_t1_file_id",
        "admin_benchmark_runs",
        ["t1_file_id"],
        unique=False,
        postgresql_where=sa.text("t1_file_id IS NOT NULL"),
    )
    op.create_index(
        "ix_admin_benchmark_runs_t2_file_id",
        "admin_benchmark_runs",
        ["t2_file_id"],
        unique=False,
        postgresql_where=sa.text("t2_file_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_admin_benchmark_runs_t2_file_id", table_name="admin_benchmark_runs")
    op.drop_index("ix_admin_benchmark_runs_t1_file_id", table_name="admin_benchmark_runs")
    op.drop_constraint(
        op.f("fk_admin_benchmark_runs_t2_file_id_stored_files"),
        "admin_benchmark_runs",
        type_="foreignkey",
    )
    op.drop_constraint(
        op.f("fk_admin_benchmark_runs_t1_file_id_stored_files"),
        "admin_benchmark_runs",
        type_="foreignkey",
    )
    op.drop_column("admin_benchmark_runs", "t2_file_id")
    op.drop_column("admin_benchmark_runs", "t1_file_id")

    op.execute(
        "ALTER TABLE public.volumes DROP CONSTRAINT IF EXISTS ck_volumes_modality;"
        "ALTER TABLE public.volumes DROP CONSTRAINT IF EXISTS ck_volumes_ck_volumes_modality;"
    )
    op.create_check_constraint(
        op.f("ck_volumes_modality"),
        "volumes",
        "modality IN ('flair', 't1ce')",
    )
