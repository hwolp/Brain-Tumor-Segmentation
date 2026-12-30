import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Play, RefreshCw, Search, Trash2, Upload, XCircle } from 'lucide-react';
import { useAuthStore } from '@/app/auth-store';
import {
  createAdminBenchmark,
  deleteAdminBenchmark,
  fetchAdminBenchmarkDetail,
  fetchAdminBenchmarks,
  fetchAdminWorkers,
  fetchSystemAvailability,
} from '@/shared/api/endpoints';
import { isAbortError, normalizeApiError } from '@/shared/api/errors';
import {
  formatBytesMiB,
  formatTransferSpeed,
  type UploadProgressInfo,
  type UploadTransferStats,
} from '@/shared/api/networkConfig';
import {
  detectFilenameModalityMismatch,
  findDuplicateSelectedFiles,
  formatModalityLabel,
  matchBratsFiles,
  planBenchmarkSlotReassignment,
  type BenchmarkSlotKind,
  type FilenameModalityMismatch,
} from '@/shared/api/niftiUploadPrep';
import { useQueryErrorToast } from '@/shared/api/useQueryErrorToast';
import type { AdminBenchmarkSummaryDto, VolumeModality } from '@/shared/api/types';
import { formatDateTimeVN } from '@/shared/lib/datetime';
import { useUrlListParams } from '@/shared/lib/urlQuery';
import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  FormField,
  Input,
  Pagination,
  Select,
  StatusBadge,
  Textarea,
  useToast,
} from '@/shared/ui';
import { formatJobStage, getJobStateMeta } from '@/features/cases/statusMappings';
import { BenchmarkComparisonPanel } from './BenchmarkComparisonPanel';

function formatDiceCell(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(4);
}

function formatDurationCell(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function AdminBenchmarksPage() {
  const user = useAuthStore((s) => s.user);
  const fixtureMode = useAuthStore((s) => s.fixtureMode);
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [title, setTitle] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [targetWorkerId, setTargetWorkerId] = React.useState('');
  const [flairFile, setFlairFile] = React.useState<File | null>(null);
  const [t1ceFile, setT1ceFile] = React.useState<File | null>(null);
  const [t1File, setT1File] = React.useState<File | null>(null);
  const [t2File, setT2File] = React.useState<File | null>(null);
  const [gtMaskFile, setGtMaskFile] = React.useState<File | null>(null);
  const [mismatchConfirmed, setMismatchConfirmed] = React.useState(false);
  const [uploadProgress, setUploadProgress] = React.useState<UploadProgressInfo | null>(null);
  const [isQuickDragOver, setIsQuickDragOver] = React.useState(false);

  const uploadAbortRef = React.useRef<AbortController | null>(null);
  const lastTransferStatsRef = React.useRef<UploadTransferStats | null>(null);
  const quickSelectInputRef = React.useRef<HTMLInputElement | null>(null);
  const flairInputRef = React.useRef<HTMLInputElement | null>(null);
  const t1ceInputRef = React.useRef<HTMLInputElement | null>(null);
  const t1InputRef = React.useRef<HTMLInputElement | null>(null);
  const t2InputRef = React.useRef<HTMLInputElement | null>(null);
  const gtMaskInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);

  const updateSlotFile = (slot: BenchmarkSlotKind, file: File | null) => {
    setMismatchConfirmed(false);
    if (slot === 'flair') setFlairFile(file);
    else if (slot === 't1ce') setT1ceFile(file);
    else if (slot === 't1') setT1File(file);
    else if (slot === 't2') setT2File(file);
    else setGtMaskFile(file);
  };

  const handleQuickSelectFiles = (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setMismatchConfirmed(false);
    const { matched, segFile, unmatchedFiles, suggestedTitle } = matchBratsFiles(files, {
      includeSeg: true,
    });
    const assignedLabels: string[] = [];
    if (matched.flair) {
      setFlairFile(matched.flair);
      assignedLabels.push('FLAIR');
    }
    if (matched.t1ce) {
      setT1ceFile(matched.t1ce);
      assignedLabels.push('T1ce');
    }
    if (matched.t1) {
      setT1File(matched.t1);
      assignedLabels.push('T1');
    }
    if (matched.t2) {
      setT2File(matched.t2);
      assignedLabels.push('T2');
    }
    if (segFile) {
      setGtMaskFile(segFile);
      assignedLabels.push('seg');
    }
    if (!title.trim() && suggestedTitle) {
      setTitle(suggestedTitle);
    }
    if (assignedLabels.length > 0) {
      pushToast({
        variant: 'info',
        title: `Đã gán tự động ${assignedLabels.length} tệp kiểm định`,
        description: `Nhận diện: ${assignedLabels.join(', ')}.`,
      });
    }
    if (unmatchedFiles.length > 0) {
      pushToast({
        variant: 'warning',
        title: 'Một số tệp không khớp quy ước tên BraTS',
        description: `Bỏ qua: ${unmatchedFiles.map((f) => f.name).join(', ')}.`,
      });
    }
  };

  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<AdminBenchmarkSummaryDto | null>(null);

  const {
    q,
    page,
    pageSize,
    status,
    searchInput,
    setSearchInput,
    setPage,
    setStatus,
    resetFilters,
  } = useUrlListParams('all');

  const workersQuery = useQuery({
    queryKey: ['admin', user?.id ?? 'anon', 'workers', { fixtureMode }],
    queryFn: ({ signal }) => fetchAdminWorkers({ signal, fixtureMode }),
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
  });

  const availabilityQuery = useQuery({
    queryKey: ['admin', user?.id ?? 'anon', 'system-availability', { fixtureMode }],
    queryFn: ({ signal }) => fetchSystemAvailability({ signal, fixtureMode }),
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
    retry: false,
  });

  const requiredModalities: VolumeModality[] =
    availabilityQuery.data?.required_modalities ?? ['flair', 't1ce', 't1', 't2'];
  const requiresT1 = requiredModalities.includes('t1');
  const requiresT2 = requiredModalities.includes('t2');

  React.useEffect(() => {
    const workers = workersQuery.data ?? [];
    if (workers.length > 0 && !targetWorkerId) {
      const online = workers.find((w) => w.online);
      setTargetWorkerId((online ?? workers[0]!).worker_id);
    }
  }, [workersQuery.data, targetWorkerId]);

  const benchmarksQuery = useQuery({
    queryKey: [
      'admin',
      user?.id ?? 'anon',
      'benchmarks',
      { q, status, page, pageSize, fixtureMode },
    ],
    queryFn: ({ signal }) =>
      fetchAdminBenchmarks({ q, state: status, page, pageSize }, { signal, fixtureMode }),
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (item) => item.state === 'queued' || item.state === 'running',
      )
        ? 3000
        : false,
    refetchIntervalInBackground: false,
  });

  const detailQuery = useQuery({
    queryKey: [
      'admin',
      user?.id ?? 'anon',
      'benchmark-detail',
      selectedId,
      { fixtureMode },
    ],
    queryFn: ({ signal }) =>
      fetchAdminBenchmarkDetail(selectedId!, { signal, fixtureMode }),
    enabled: Boolean(selectedId),
    refetchInterval: (query) => {
      const st = query.state.data?.state;
      return st === 'queued' || st === 'running' ? 3000 : false;
    },
    refetchIntervalInBackground: false,
  });

  useQueryErrorToast(workersQuery.error, 'Không thể tải danh sách AI Worker');
  useQueryErrorToast(benchmarksQuery.error, 'Không thể tải lịch sử kiểm định AI');
  useQueryErrorToast(detailQuery.error, 'Không thể tải chi tiết lượt kiểm định');

  const createMutation = useMutation({
    mutationFn: () => {
      if (!flairFile || !t1ceFile || !gtMaskFile) {
        throw new Error('Vui lòng chọn đủ tệp FLAIR, T1ce và Nhãn bác sĩ (seg).');
      }
      if ((requiresT1 && !t1File) || (requiresT2 && !t2File)) {
        throw new Error(
          'Mô hình ResNet34-FiLM V2 yêu cầu tải lên đủ 4 xung MRI: FLAIR, T1ce, T1, T2 và Nhãn bác sĩ (seg).',
        );
      }
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      lastTransferStatsRef.current = null;
      setUploadProgress(null);
      return createAdminBenchmark(
        {
          title,
          targetWorkerId,
          notes: notes.trim() || undefined,
          flair: flairFile,
          t1ce: t1ceFile,
          t1: t1File,
          t2: t2File,
          gtMask: gtMaskFile,
        },
        {
          fixtureMode,
          signal: controller.signal,
          onProgress: (info) => setUploadProgress(info),
          onTransferStats: (stats) => {
            lastTransferStatsRef.current = stats;
          },
        },
      );
    },
    onSuccess: async (created) => {
      const stats = lastTransferStatsRef.current;
      uploadAbortRef.current = null;
      lastTransferStatsRef.current = null;
      setUploadProgress(null);
      setTitle('');
      setNotes('');
      setFlairFile(null);
      setT1ceFile(null);
      setT1File(null);
      setT2File(null);
      setGtMaskFile(null);
      setMismatchConfirmed(false);
      if (quickSelectInputRef.current) quickSelectInputRef.current.value = '';
      if (flairInputRef.current) flairInputRef.current.value = '';
      if (t1ceInputRef.current) t1ceInputRef.current.value = '';
      if (t1InputRef.current) t1InputRef.current.value = '';
      if (t2InputRef.current) t2InputRef.current.value = '';
      if (gtMaskInputRef.current) gtMaskInputRef.current.value = '';
      setSelectedId(created.id);
      await queryClient.invalidateQueries({
        queryKey: ['admin', user?.id ?? 'anon', 'benchmarks'],
      });
      const timingNote =
        stats && stats.totalMs > 0
          ? ` (tải lên ${(stats.totalMs / 1000).toFixed(1)}s${
              stats.compressed
                ? `, nén ${formatBytesMiB(stats.originalBytes)} → ${formatBytesMiB(stats.wireBytes)}`
                : ''
            })`
          : '';
      pushToast({
        variant: 'success',
        title: 'Đã tạo lượt kiểm định AI',
        description: `Đã xếp hàng cho worker "${created.target_worker_id}"${timingNote}.`,
      });
    },
    onError: (err) => {
      uploadAbortRef.current = null;
      lastTransferStatsRef.current = null;
      setUploadProgress(null);
      if (isAbortError(err)) {
        pushToast({
          variant: 'info',
          title: 'Đã hủy tải bộ kiểm định AI',
        });
        return;
      }
      const normalized = normalizeApiError(err);
      pushToast({
        variant: 'error',
        title: 'Không thể tạo lượt kiểm định AI',
        description: normalized.message,
        requestId: normalized.requestId,
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAdminBenchmark(id, { fixtureMode }),
    onSuccess: async (res) => {
      const removedId = deleteTarget?.id;
      setDeleteTarget(null);
      if (removedId && selectedId === removedId) {
        setSelectedId(null);
      }
      await queryClient.invalidateQueries({
        queryKey: ['admin', user?.id ?? 'anon', 'benchmarks'],
      });
      pushToast({
        variant: 'success',
        title: 'Đã xóa lượt kiểm định',
        description: `${res.message} (đã dọn ${res.files_cleaned} tệp).`,
      });
    },
    onError: (err) => {
      setDeleteTarget(null);
      const normalized = normalizeApiError(err);
      pushToast({
        variant: 'error',
        title: 'Không thể xóa lượt kiểm định',
        description: normalized.message,
        requestId: normalized.requestId,
      });
    },
  });

  const selectedSlots = React.useMemo<Record<BenchmarkSlotKind, File | null>>(
    () => ({
      flair: flairFile,
      t1ce: t1ceFile,
      t1: t1File,
      t2: t2File,
      seg: gtMaskFile,
    }),
    [flairFile, t1ceFile, t1File, t2File, gtMaskFile],
  );

  const duplicateSelections = React.useMemo(
    () => findDuplicateSelectedFiles(selectedSlots),
    [selectedSlots],
  );

  const filenameMismatches = React.useMemo<FilenameModalityMismatch[]>(() => {
    const list: FilenameModalityMismatch[] = [];
    for (const slot of ['flair', 't1ce', 't1', 't2', 'seg'] as const) {
      const file = selectedSlots[slot];
      if (!file) continue;
      const m = detectFilenameModalityMismatch(file.name, slot);
      if (m) list.push(m);
    }
    return list;
  }, [selectedSlots]);

  const reassignmentPlan = React.useMemo(
    () =>
      filenameMismatches.length > 0 && duplicateSelections.length === 0
        ? planBenchmarkSlotReassignment(selectedSlots)
        : null,
    [duplicateSelections.length, filenameMismatches.length, selectedSlots],
  );

  const handleAutoReassignSlots = () => {
    if (!reassignmentPlan) return;
    setFlairFile(reassignmentPlan.flair);
    setT1ceFile(reassignmentPlan.t1ce);
    setT1File(reassignmentPlan.t1);
    setT2File(reassignmentPlan.t2);
    setGtMaskFile(reassignmentPlan.seg);
    if (flairInputRef.current) flairInputRef.current.value = '';
    if (t1ceInputRef.current) t1ceInputRef.current.value = '';
    if (t1InputRef.current) t1InputRef.current.value = '';
    if (t2InputRef.current) t2InputRef.current.value = '';
    if (gtMaskInputRef.current) gtMaskInputRef.current.value = '';
    setMismatchConfirmed(false);
    pushToast({
      variant: 'info',
      title: 'Đã tự động sắp xếp lại các tệp vào đúng ô xung',
    });
  };

  const selectedWorker = (workersQuery.data ?? []).find(
    (w) => w.worker_id === targetWorkerId,
  );
  const canSubmit =
    title.trim().length > 0 &&
    targetWorkerId.trim().length > 0 &&
    Boolean(
      flairFile &&
        t1ceFile &&
        gtMaskFile &&
        (!requiresT1 || t1File) &&
        (!requiresT2 || t2File),
    ) &&
    duplicateSelections.length === 0 &&
    (filenameMismatches.length === 0 || mismatchConfirmed) &&
    !createMutation.isPending;

  const columns: DataTableColumn<AdminBenchmarkSummaryDto>[] = [
    {
      key: 'title',
      header: 'Bài kiểm định',
      cell: (row) => (
        <div className="min-w-0 max-w-[155px]">
          <p title={row.title} className="truncate font-medium text-[var(--color-ink)]">
            {row.title}
          </p>
          <p title={row.id} className="truncate font-mono text-[11px] text-[var(--color-muted)]">
            {row.id}
          </p>
        </div>
      ),
    },
    {
      key: 'worker',
      header: 'AI Worker',
      cell: (row) => {
        const metaText = `${row.worker_device_type ?? '—'}${row.model_version_id ? ` · ${row.model_version_id}` : ''}`;
        return (
          <div className="max-w-[120px] text-xs">
            <p title={row.target_worker_id} className="truncate font-mono font-medium">
              {row.target_worker_id}
            </p>
            <p title={metaText} className="truncate text-[var(--text-secondary)]">
              {metaText}
            </p>
          </div>
        );
      },
    },
    {
      key: 'state',
      header: 'Trạng thái',
      cellClassName: 'whitespace-nowrap',
      cell: (row) => {
        const meta = getJobStateMeta(row.state);
        return (
          <div className="flex flex-col gap-1">
            <StatusBadge label={meta.label} tone={meta.tone} />
            {(row.state === 'queued' || row.state === 'running') && (
              <span className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                {formatJobStage(row.stage)}
                {row.completed_slices !== null && row.total_slices
                  ? ` (${row.completed_slices}/${row.total_slices})`
                  : ''}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'dice',
      header: 'Dice (BraTS)',
      align: 'right',
      cellClassName: 'whitespace-nowrap',
      cell: (row) => (
        <div className="flex flex-col items-end font-mono tabular-nums">
          <span className="font-medium text-[var(--color-ink)]">
            {formatDiceCell(row.mean_dice_brats)}
          </span>
          <span className="text-[11px] text-[var(--text-secondary)]">
            {row.wt_dice !== null
              ? `${formatDiceCell(row.wt_dice)} / ${formatDiceCell(row.tc_dice)} / ${formatDiceCell(row.et_dice)}`
              : '—'}
          </span>
        </div>
      ),
    },
    {
      key: 'created_at',
      header: 'Thời gian',
      cellClassName: 'whitespace-nowrap text-xs tabular-nums',
      cell: (row) => (
        <div className="flex flex-col gap-0.5">
          <span>{formatDateTimeVN(row.created_at)}</span>
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            Suy luận: {formatDurationCell(row.inference_duration_ms)}
          </span>
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Thao tác',
      align: 'right',
      cellClassName: 'whitespace-nowrap',
      cell: (row) => (
        <div className="flex items-center justify-end gap-1.5">
          <Button
            size="xs"
            variant={selectedId === row.id ? 'primary' : 'outline'}
            onClick={() => setSelectedId(row.id)}
          >
            Xem kết quả
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={row.state === 'running'}
            aria-label={`Xóa ${row.title}`}
            onClick={() => setDeleteTarget(row)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            Xóa
          </Button>
        </div>
      ),
    },
  ];

  const items = benchmarksQuery.data?.items ?? [];
  const total = benchmarksQuery.data?.total ?? 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-[1.75rem] leading-[1.08] font-normal text-[var(--color-ink)]">
            Kiểm định &amp; So sánh AI với Nhãn Bác sĩ
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Tải lên {requiredModalities.length} xung{' '}
            {requiredModalities
              .map((m) => (m === 't1ce' ? 'T1ce' : m.toUpperCase()))
              .join(' + ')}{' '}
            và tệp nhãn chuẩn (seg.nii) để chấm điểm trực tiếp từng AI Worker. Dữ liệu tách biệt hoàn toàn khỏi hồ sơ bệnh nhân.
          </p>
        </div>

        <Button
          variant="outline"
          isLoading={workersQuery.isFetching || benchmarksQuery.isFetching}
          loadingText="Đang tải..."
          onClick={() => {
            void Promise.all([workersQuery.refetch(), benchmarksQuery.refetch()]);
          }}
        >
          <RefreshCw className="size-4" aria-hidden="true" />
          Làm mới
        </Button>
      </div>

      <section
        aria-label="Tạo lượt kiểm định mới"
        className="refract-panel flex flex-col gap-4 p-5 sm:p-6"
      >
        <div className="flex items-center gap-2 border-b border-[var(--color-rule)] pb-3">
          <FlaskConical className="size-4 text-[var(--color-accent)]" aria-hidden="true" />
          <h2 className="font-display text-lg font-normal text-[var(--color-ink)]">
            Tạo lượt so sánh mới
          </h2>
        </div>

        <form
          className="grid grid-cols-1 gap-4 md:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) {
              createMutation.mutate();
            }
          }}
        >
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsQuickDragOver(true);
            }}
            onDragLeave={() => setIsQuickDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsQuickDragOver(false);
              if (e.dataTransfer.files?.length) {
                handleQuickSelectFiles(e.dataTransfer.files);
              }
            }}
            className={`flex flex-col gap-3 rounded-[var(--radius-inner)] border border-dashed p-3.5 transition-colors sm:flex-row sm:items-center sm:justify-between md:col-span-2 ${
              isQuickDragOver
                ? 'border-[var(--color-focus)] bg-[var(--color-accent-soft)]'
                : 'border-[var(--color-rule)] bg-[var(--color-paper)]/60'
            }`}
          >
            <div className="min-w-0">
              <p className="text-sm font-medium text-[var(--color-ink)]">
                Chọn nhanh bộ 5 tệp BraTS2020 (FLAIR, T1ce, T1, T2, seg)
              </p>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                Kéo thả hoặc chọn nhiều tệp cùng lúc để tự động điền 5 ô bên dưới và gợi ý tên bài kiểm định.
              </p>
            </div>
            <div className="shrink-0">
              <input
                ref={quickSelectInputRef}
                type="file"
                multiple
                accept=".nii,.nii.gz,.gz"
                className="sr-only"
                aria-label="Chọn nhanh bộ 5 tệp kiểm định BraTS2020"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    handleQuickSelectFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={createMutation.isPending}
                onClick={() => quickSelectInputRef.current?.click()}
              >
                <Upload className="size-4" aria-hidden="true" />
                Chọn nhanh bộ 5 tệp
              </Button>
            </div>
          </div>

          <FormField id="bench-title" label="Tên bài kiểm định" required>
            {(controlProps) => (
              <Input
                {...controlProps}
                placeholder="Ví dụ: BraTS20_Training_001 - Worker GPU Colab"
                value={title}
                maxLength={160}
                onChange={(e) => setTitle(e.target.value)}
              />
            )}
          </FormField>

          <FormField id="bench-worker" label="Chọn AI Worker thực thi" required>
            {(controlProps) => (
              <Select
                {...controlProps}
                value={targetWorkerId}
                onChange={(e) => setTargetWorkerId(e.target.value)}
              >
                {(workersQuery.data ?? []).length === 0 ? (
                  <option value="">Chưa có AI Worker nào từng heartbeat</option>
                ) : (
                  (workersQuery.data ?? []).map((w) => (
                    <option key={w.worker_id} value={w.worker_id}>
                      {w.worker_id} · {w.device_type} · {w.model_version} ·{' '}
                      {w.online ? 'Trực tuyến' : 'Ngoại tuyến'}
                    </option>
                  ))
                )}
              </Select>
            )}
          </FormField>

          <div className="md:col-span-2">
            {selectedWorker && !selectedWorker.online && (
              <Alert
                variant="warning"
                title={`Worker "${selectedWorker.worker_id}" hiện đang ngoại tuyến`}
                description="Bạn vẫn có thể tạo lượt kiểm định; tác vụ sẽ chờ trong hàng đợi và tự động chạy ngay khi worker này kết nối lại."
              />
            )}
          </div>

          <FormField
            id="bench-flair"
            label="Xung FLAIR (.nii / .nii.gz)"
            helperText={flairFile ? `Đã chọn: ${flairFile.name} (${formatBytesMiB(flairFile.size)})` : undefined}
            required
          >
            {(controlProps) => (
              <input
                {...controlProps}
                ref={flairInputRef}
                type="file"
                accept=".nii,.nii.gz,.gz"
                onChange={(e) => updateSlotFile('flair', e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded-[var(--radius-inner)] file:border file:border-[var(--color-rule)] file:bg-[var(--color-paper-2)] file:px-3 file:py-1.5 file:text-xs file:font-medium"
              />
            )}
          </FormField>

          <FormField
            id="bench-t1ce"
            label="Xung T1ce (.nii / .nii.gz)"
            helperText={t1ceFile ? `Đã chọn: ${t1ceFile.name} (${formatBytesMiB(t1ceFile.size)})` : undefined}
            required
          >
            {(controlProps) => (
              <input
                {...controlProps}
                ref={t1ceInputRef}
                type="file"
                accept=".nii,.nii.gz,.gz"
                onChange={(e) => updateSlotFile('t1ce', e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded-[var(--radius-inner)] file:border file:border-[var(--color-rule)] file:bg-[var(--color-paper-2)] file:px-3 file:py-1.5 file:text-xs file:font-medium"
              />
            )}
          </FormField>

          <FormField
            id="bench-t1"
            label="Xung T1 (.nii / .nii.gz)"
            helperText={t1File ? `Đã chọn: ${t1File.name} (${formatBytesMiB(t1File.size)})` : undefined}
            required={requiresT1}
          >
            {(controlProps) => (
              <input
                {...controlProps}
                ref={t1InputRef}
                type="file"
                accept=".nii,.nii.gz,.gz"
                onChange={(e) => updateSlotFile('t1', e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded-[var(--radius-inner)] file:border file:border-[var(--color-rule)] file:bg-[var(--color-paper-2)] file:px-3 file:py-1.5 file:text-xs file:font-medium"
              />
            )}
          </FormField>

          <FormField
            id="bench-t2"
            label="Xung T2 (.nii / .nii.gz)"
            helperText={t2File ? `Đã chọn: ${t2File.name} (${formatBytesMiB(t2File.size)})` : undefined}
            required={requiresT2}
          >
            {(controlProps) => (
              <input
                {...controlProps}
                ref={t2InputRef}
                type="file"
                accept=".nii,.nii.gz,.gz"
                onChange={(e) => updateSlotFile('t2', e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded-[var(--radius-inner)] file:border file:border-[var(--color-rule)] file:bg-[var(--color-paper-2)] file:px-3 file:py-1.5 file:text-xs file:font-medium"
              />
            )}
          </FormField>

          <FormField
            id="bench-gt"
            label="Nhãn chuẩn bác sĩ seg (.nii / .nii.gz — nhãn BraTS {0, 1, 2, 4})"
            helperText={gtMaskFile ? `Đã chọn: ${gtMaskFile.name} (${formatBytesMiB(gtMaskFile.size)})` : undefined}
            required
          >
            {(controlProps) => (
              <input
                {...controlProps}
                ref={gtMaskInputRef}
                type="file"
                accept=".nii,.nii.gz,.gz"
                onChange={(e) => updateSlotFile('seg', e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded-[var(--radius-inner)] file:border file:border-[var(--color-rule)] file:bg-[var(--color-paper-2)] file:px-3 file:py-1.5 file:text-xs file:font-medium"
              />
            )}
          </FormField>

          <FormField id="bench-notes" label="Ghi chú kỹ thuật (tùy chọn)">
            {(controlProps) => (
              <Textarea
                {...controlProps}
                rows={2}
                placeholder="Ví dụ: Đánh giá checkpoint resnet34-film-v2 trên ca BraTS 001..."
                value={notes}
                maxLength={2000}
                onChange={(e) => setNotes(e.target.value)}
              />
            )}
          </FormField>

          {createMutation.isPending && uploadProgress && (
            <div className="flex flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-muted)] p-3 md:col-span-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-primary)]">
                  {uploadProgress.phase === 'compressing'
                    ? 'Đang nén gzip song song 5 tệp trên trình duyệt...'
                    : uploadProgress.phase === 'validating'
                      ? 'Đang kiểm tra hình học và nhãn chuẩn trên máy chủ...'
                      : uploadProgress.phase === 'retrying'
                        ? `Mạng tạm gián đoạn, thử lại lần ${uploadProgress.attempt ?? 2}/${uploadProgress.maxAttempts ?? 3}...`
                        : 'Đang tải bộ kiểm định lên máy chủ...'}
                </span>
                <span className="font-mono font-medium tabular-nums text-[var(--action-primary)]">
                  {uploadProgress.phase === 'validating'
                    ? '100%'
                    : uploadProgress.phase === 'compressing'
                      ? 'Đang nén'
                      : `${uploadProgress.progressPercent}%`}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="Tiến độ tải bộ kiểm định AI"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={
                  uploadProgress.phase === 'validating'
                    ? 100
                    : uploadProgress.phase === 'compressing'
                      ? 0
                      : uploadProgress.progressPercent
                }
                className="h-2 w-full overflow-hidden rounded-md bg-[var(--bg-surface)]"
              >
                <div
                  className={`h-full w-full origin-left rounded-md transition-transform duration-200 ease-[var(--ease-out)] ${
                    uploadProgress.phase === 'retrying'
                      ? 'bg-[var(--status-warning)]'
                      : uploadProgress.phase === 'validating'
                        ? 'bg-[var(--status-info)]'
                        : 'bg-[var(--action-primary)]'
                  } ${uploadProgress.phase === 'compressing' ? 'animate-pulse' : ''}`}
                  style={{
                    transform: `scaleX(${
                      uploadProgress.phase === 'validating'
                        ? 1
                        : uploadProgress.phase === 'compressing'
                          ? 0.25
                          : Math.min(1, Math.max(0, uploadProgress.progressPercent / 100))
                    })`,
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)] tabular-nums">
                <span>
                  {uploadProgress.phase === 'compressing'
                    ? `Dung lượng gốc: ${formatBytesMiB(uploadProgress.originalBytes ?? uploadProgress.totalBytes)}`
                    : `${formatBytesMiB(uploadProgress.loadedBytes)} / ${formatBytesMiB(uploadProgress.totalBytes)}${
                        uploadProgress.speedBytesPerSec && uploadProgress.speedBytesPerSec > 0
                          ? ` · ${formatTransferSpeed(uploadProgress.speedBytesPerSec)}`
                          : ''
                      }${
                        uploadProgress.compressed && uploadProgress.originalBytes && uploadProgress.wireBytes
                          ? ` (nén ${formatBytesMiB(uploadProgress.originalBytes)} → ${formatBytesMiB(uploadProgress.wireBytes)})`
                          : ''
                      }`}
                </span>
              </div>
            </div>
          )}

          {duplicateSelections.length > 0 && (
            <div className="md:col-span-2">
              <Alert
                variant="error"
                title="Phát hiện chọn trùng tệp giữa các ô"
                description={duplicateSelections
                  .map(
                    (d) =>
                      `${formatModalityLabel(d.slotA)} và ${formatModalityLabel(d.slotB)} đang dùng cùng tệp "${d.fileName}"`,
                  )
                  .join(' · ')}
              />
            </div>
          )}

          {duplicateSelections.length === 0 && filenameMismatches.length > 0 && (
            <div className="md:col-span-2">
              <Alert
                variant="warning"
                title="Cảnh báo có thể chọn nhầm xung MRI"
                description={filenameMismatches
                  .map(
                    (m) =>
                      `Ô ${formatModalityLabel(m.slot)} đang chọn tệp có tên khớp xung ${formatModalityLabel(m.detected)} (${m.fileName})`,
                  )
                  .join(' · ')}
                action={
                  reassignmentPlan !== null ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={handleAutoReassignSlots}
                    >
                      Tự sắp xếp lại đúng ô
                    </Button>
                  ) : undefined
                }
              >
                <label className="mt-1 inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={mismatchConfirmed}
                    onChange={(e) => setMismatchConfirmed(e.target.checked)}
                    className="size-4 rounded border-[var(--border-default)]"
                  />
                  <span>Tôi đã kiểm tra và xác nhận các tệp đã chọn đúng xung</span>
                </label>
              </Alert>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 md:col-span-2">
            {createMutation.isPending && (
              <Button
                type="button"
                variant="outline"
                onClick={() => uploadAbortRef.current?.abort()}
              >
                <XCircle className="size-4" aria-hidden="true" />
                Hủy tải lên
              </Button>
            )}
            <Button
              type="submit"
              disabled={!canSubmit}
              isLoading={createMutation.isPending}
              loadingText="Đang tải tệp & kiểm tra hình học..."
            >
              <Play className="size-4" aria-hidden="true" />
              Chạy kiểm định AI
            </Button>
          </div>
        </form>
      </section>

      <section aria-label="Lịch sử kiểm định AI" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-64">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--color-muted)]"
                aria-hidden="true"
              />
              <Input
                aria-label="Tìm kiếm bài kiểm định"
                placeholder="Tìm theo tên hoặc worker..."
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                className="pl-9"
              />
            </div>

            <Select
              aria-label="Lọc trạng thái kiểm định"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-44"
            >
              <option value="all">Tất cả trạng thái</option>
              <option value="queued">Đang chờ</option>
              <option value="running">Đang xử lý</option>
              <option value="succeeded">Hoàn tất</option>
              <option value="failed">Thất bại</option>
            </Select>

            {(q || status !== 'all') && (
              <Button variant="ghost" size="sm" onClick={resetFilters}>
                Xóa bộ lọc
              </Button>
            )}
          </div>
        </div>

        <DataTable
          columns={columns}
          data={items}
          rowKey={(row) => row.id}
          isLoading={benchmarksQuery.isPending}
          error={benchmarksQuery.error}
          onRetry={() => void benchmarksQuery.refetch()}
          emptyTitle="Chưa có lượt kiểm định AI nào"
          emptyDescription="Hãy tải lên bộ FLAIR + T1ce + seg.nii và chọn AI Worker ở phía trên để bắt đầu."
        />

        {total > pageSize && (
          <Pagination
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={setPage}
          />
        )}
      </section>

      {selectedId && detailQuery.data && (
        <BenchmarkComparisonPanel
          detail={detailQuery.data}
          fixtureMode={fixtureMode}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Xóa lượt kiểm định AI?"
        description={
          deleteTarget
            ? `Thao tác này sẽ xóa vĩnh viễn "${deleteTarget.title}" và dọn sạch các tệp FLAIR, T1ce, nhãn bác sĩ và mask AI khỏi lưu trữ.`
            : ''
        }
        confirmLabel="Xóa và dọn tệp"
        variant="destructive"
        isSubmitting={deleteMutation.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </div>
  );
}
