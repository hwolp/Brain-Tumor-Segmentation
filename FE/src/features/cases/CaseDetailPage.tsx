import * as React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Cpu,
  Eye,
  Layers,
  Pencil,
  Trash2,
  Upload,
} from 'lucide-react';
import { useAuthStore } from '@/app/auth-store';
import { getSessionEpoch } from '@/shared/api/client';
import {
  cancelInferenceJob,
  createInferenceJob,
  fetchCaseDetail,
  fetchInferenceJob,
  fetchSystemAvailability,
} from '@/shared/api/endpoints';
import {
  ApiClientError,
  isAbortError,
  normalizeApiError,
  normalizeErrorCode,
} from '@/shared/api/errors';
import {
  deleteMaskVersion,
  updateMaskVersionNote,
} from '@/shared/api/maskVersions';
import {
  MAX_CONCURRENT_VOLUME_UPLOADS,
  formatBytesMiB,
  formatTransferSpeed,
  type UploadTransferStats,
} from '@/shared/api/networkConfig';
import {
  detectFilenameModalityMismatch,
  formatModalityLabel,
  matchBratsFiles,
} from '@/shared/api/niftiUploadPrep';
import {
  MAX_UPLOAD_BYTES,
  deleteCase,
  deleteCaseVolume,
  updateCase,
  uploadCaseVolume,
  generateIdempotencyKey,
} from '@/shared/api/patientsCases';
import type {
  CaseCreateRequest,
  MaskVersionDto,
  VolumeDto,
  VolumeModality,
} from '@/shared/api/types';
import { useQueryErrorToast } from '@/shared/api/useQueryErrorToast';
import { formatDateTimeVN, formatStudyDate } from '@/shared/lib/datetime';
import { BRATS_LABELS, BRATS_TUMOR_LABEL_IDS } from '@/shared/lib/labels';
import { formatVolumeSummary } from '@/shared/lib/volume';
import {
  Alert,
  Button,
  CardSkeleton,
  ConfirmDialog,
  ErrorState,
  StatusBadge,
  buttonVariants,
  useToast,
} from '@/shared/ui';
import { CaseFormModal } from '@/features/patients/CaseFormModal';
import { EditMaskNoteModal } from '@/features/viewer/MaskSaveModals';
import { prefetchCaseViewerAssets } from '@/features/viewer/viewerPrefetch';
import {
  formatJobErrorReason,
  formatJobStage,
  getCaseReadinessMeta,
  getJobStateMeta,
} from './statusMappings';
import { type SlotUploadState, VolumeUploadSlot } from './VolumeUploadSlot';

function hasValidNiftiExtension(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return lower.endsWith('.nii') || lower.endsWith('.nii.gz');
}

function hasSegInFilename(filename: string): boolean {
  return filename.trim().toLowerCase().includes('_seg');
}

const ALL_MODALITIES: readonly VolumeModality[] = ['flair', 't1ce', 't1', 't2'];

const MODALITY_TITLES: Record<VolumeModality, string> = {
  flair: 'Xung FLAIR',
  t1ce: 'Xung T1ce',
  t1: 'Xung T1',
  t2: 'Xung T2',
};

function createIdleSlotStates(): Record<VolumeModality, SlotUploadState> {
  return {
    flair: { status: 'idle' },
    t1ce: { status: 'idle' },
    t1: { status: 'idle' },
    t2: { status: 'idle' },
  };
}

export function CaseDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const user = useAuthStore((s) => s.user);
  const fixtureMode = useAuthStore((s) => s.fixtureMode);

  const [slotStates, setSlotStates] = React.useState<
    Record<VolumeModality, SlotUploadState>
  >(createIdleSlotStates);
  const abortControllersRef = React.useRef<
    Partial<Record<VolumeModality, AbortController>>
  >({});
  const activeUploadModalitiesRef = React.useRef<Set<VolumeModality>>(new Set());
  const batchStartedAtMsRef = React.useRef<number | null>(null);
  const batchStatsRef = React.useRef<UploadTransferStats[]>([]);
  const batchInputRef = React.useRef<HTMLInputElement | null>(null);
  const [batchDragOver, setBatchDragOver] = React.useState(false);
  const [lastBatchSummary, setLastBatchSummary] = React.useState<{
    count: number;
    elapsedSec: number;
    originalBytes: number;
    wireBytes: number;
    compressed: boolean;
  } | null>(null);
  const currentCaseIdRef = React.useRef(id);
  currentCaseIdRef.current = id;

  const [editCaseOpen, setEditCaseOpen] = React.useState(false);
  const [isUpdatingCase, setIsUpdatingCase] = React.useState(false);
  const [createJobOpen, setCreateJobOpen] = React.useState(false);
  const [jobRequestError, setJobRequestError] = React.useState<string | null>(null);
  const [jobRequestErrorId, setJobRequestErrorId] = React.useState<
    string | null
  >(null);
  const [hasUncertainJobAttempt, setHasUncertainJobAttempt] = React.useState(false);
  const [jobActionNotice, setJobActionNotice] = React.useState<{
    variant: 'info' | 'warning' | 'error';
    title: string;
    description: string;
  } | null>(null);
  const inferenceIdempotencyKeyRef = React.useRef<string | null>(null);
  const createJobInFlightRef = React.useRef(false);
  const syncedTerminalJobRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    inferenceIdempotencyKeyRef.current = null;
    createJobInFlightRef.current = false;
    syncedTerminalJobRef.current = null;
    setJobRequestError(null);
    setJobRequestErrorId(null);
    setHasUncertainJobAttempt(false);
    setJobActionNotice(null);
  }, [id, user?.id]);

  const [deleteCaseOpen, setDeleteCaseOpen] = React.useState(false);
  const [isDeletingCase, setIsDeletingCase] = React.useState(false);
  const [deleteCaseError, setDeleteCaseError] = React.useState<{
    message: string;
    requestId: string | null;
  } | null>(null);

  const [deletingVolume, setDeletingVolume] = React.useState<VolumeDto | null>(
    null,
  );
  const [isDeletingVolume, setIsDeletingVolume] = React.useState(false);
  const [deleteVolumeError, setDeleteVolumeError] = React.useState<{
    message: string;
    requestId: string | null;
  } | null>(null);

  const [deletingMaskVersion, setDeletingMaskVersion] =
    React.useState<MaskVersionDto | null>(null);
  const [isDeletingMaskVersion, setIsDeletingMaskVersion] =
    React.useState(false);
  const [deleteMaskVersionError, setDeleteMaskVersionError] = React.useState<{
    message: string;
    requestId: string | null;
  } | null>(null);

  const [editingMaskNoteVersion, setEditingMaskNoteVersion] =
    React.useState<MaskVersionDto | null>(null);
  const [isUpdatingMaskNote, setIsUpdatingMaskNote] = React.useState(false);
  const [editMaskNoteError, setEditMaskNoteError] = React.useState<{
    message: string;
    requestId: string | null;
  } | null>(null);

  const caseQueryKey = [
    'doctor',
    user?.id ?? 'anon',
    'case',
    id,
    { fixtureMode },
  ] as const;

  const caseQuery = useQuery({
    queryKey: caseQueryKey,
    queryFn: ({ signal }) => fetchCaseDetail(id, { signal, fixtureMode }),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      const hasJobRow = d.jobs.some(
        (job) => job.state === 'queued' || job.state === 'running',
      );
      if (hasJobRow) return false;
      return d.caseData.latest_job_state === 'queued' ||
        d.caseData.latest_job_state === 'running'
        ? 3000
        : false;
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });

  const availabilityQuery = useQuery({
    queryKey: [
      'doctor',
      user?.id ?? 'anon',
      'system-availability',
      { fixtureMode },
    ] as const,
    queryFn: ({ signal }) =>
      fetchSystemAvailability({ signal, fixtureMode }),
    enabled: Boolean(id),
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const baseActiveJob = React.useMemo(
    () =>
      caseQuery.data?.jobs.find(
        (job) => job.state === 'queued' || job.state === 'running',
      ) ?? null,
    [caseQuery.data?.jobs],
  );

  const activeJobQuery = useQuery({
    queryKey: [
      'doctor',
      user?.id ?? 'anon',
      'job',
      baseActiveJob?.id ?? 'none',
      { fixtureMode },
    ] as const,
    queryFn: ({ signal }) =>
      fetchInferenceJob(baseActiveJob!.id, {
        caseId: id,
        signal,
        fixtureMode,
      }),
    enabled: Boolean(baseActiveJob?.id),
    refetchInterval: (query) => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return false;
      }
      const st = query.state.data?.state ?? baseActiveJob?.state;
      return st === 'queued' || st === 'running' ? 3000 : false;
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const invalidateCaseRelatedQueries = React.useCallback(
    async (explicitPatientId?: string | null) => {
      const uid = user?.id ?? 'anon';
      const targetPatientId =
        explicitPatientId ?? caseQuery.data?.caseData.patient_id ?? null;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['doctor', uid, 'case', id],
        }),
        queryClient.invalidateQueries({
          queryKey: ['doctor', uid, 'cases-overview'],
        }),
        targetPatientId
          ? queryClient.invalidateQueries({
              queryKey: ['doctor', uid, 'patient', targetPatientId],
            })
          : queryClient.invalidateQueries({
              queryKey: ['doctor', uid, 'patient'],
            }),
      ]);
    },
    [caseQuery.data?.caseData.patient_id, id, queryClient, user?.id],
  );

  React.useEffect(() => {
    const polled = activeJobQuery.data;
    if (!polled) return;
    const isTerminal =
      polled.state === 'succeeded' ||
      polled.state === 'failed' ||
      polled.state === 'cancelled';
    if (!isTerminal) return;
    const terminalKey = `${polled.id}:${polled.state}`;
    if (syncedTerminalJobRef.current === terminalKey) return;
    syncedTerminalJobRef.current = terminalKey;
    void invalidateCaseRelatedQueries();
  }, [activeJobQuery.data, invalidateCaseRelatedQueries]);

  React.useEffect(() => {
    if (!baseActiveJob?.id) return;
    const refetchWhenActive = () => {
      if (
        typeof document === 'undefined' ||
        document.visibilityState === 'visible'
      ) {
        void activeJobQuery.refetch();
      }
    };
    window.addEventListener('online', refetchWhenActive);
    document.addEventListener('visibilitychange', refetchWhenActive);
    return () => {
      window.removeEventListener('online', refetchWhenActive);
      document.removeEventListener('visibilitychange', refetchWhenActive);
    };
  }, [baseActiveJob?.id, activeJobQuery]);

  const intakePaused = availabilityQuery.data?.accepting_jobs === false;
  const workerOffline =
    availabilityQuery.data?.accepting_jobs === true &&
    availabilityQuery.data?.worker_online === false;

  const createJobMutation = useMutation({
    mutationFn: (key: string) =>
      createInferenceJob(id, key, { fixtureMode }),
    onSuccess: async ({ job }) => {
      inferenceIdempotencyKeyRef.current = null;
      setHasUncertainJobAttempt(false);
      setCreateJobOpen(false);
      setJobRequestError(null);
      setJobRequestErrorId(null);
      setJobActionNotice(null);
      queryClient.setQueryData<typeof caseQuery.data>(caseQueryKey, (old) =>
        old
          ? {
              ...old,
              caseData: {
                ...old.caseData,
                latest_job_state: job.state,
                is_inputs_locked: true,
              },
              jobs: [job, ...old.jobs.filter((item) => item.id !== job.id)],
            }
          : old,
      );
      await invalidateCaseRelatedQueries();
      pushToast({
        variant: workerOffline ? 'info' : 'success',
        title: workerOffline
          ? 'Đã xếp hàng tác vụ AI (chờ worker)'
          : 'Đã gửi tác vụ phân đoạn AI',
        description: workerOffline
          ? 'Tác vụ phân đoạn đã vào hàng đợi và sẽ tự động chạy khi worker trực tuyến.'
          : 'Tác vụ phân đoạn đang chờ worker nhận xử lý.',
      });
    },
    onError: async (error) => {
      if (isAbortError(error)) {
        return;
      }
      const normalized = normalizeApiError(error);
      const code = normalizeErrorCode(normalized.code);

      if (
        normalized.status === 409 &&
        (code === 'active_job_conflict' || code === 'active_job_exists')
      ) {
        inferenceIdempotencyKeyRef.current = null;
        setHasUncertainJobAttempt(false);
        setCreateJobOpen(false);
        setJobRequestError(null);
        setJobRequestErrorId(null);
        setJobActionNotice({
          variant: 'info',
          title: 'Ca chụp đã có tác vụ AI đang hoạt động',
          description:
            'Hệ thống đã tải và hiển thị tác vụ đang hoạt động của ca này thay vì tạo tác vụ mới.',
        });
        await caseQuery.refetch();
        return;
      }

      const isAmbiguousFailure =
        code === 'network_error' ||
        normalized.status === 0 ||
        (normalized.status >= 500 && normalized.status !== 503);

      if (isAmbiguousFailure) {
        setHasUncertainJobAttempt(true);
        setJobRequestErrorId(normalized.requestId);
        setJobRequestError(
          'Chưa nhận được xác nhận từ máy chủ. Bấm gửi lại sẽ giữ nguyên khóa thao tác để tránh tạo hai job trùng.',
        );
        return;
      }

      // Lỗi xác định (4xx hoặc 503 tạm dừng nhận job): hủy key cũ để lần thử mới sinh key mới
      inferenceIdempotencyKeyRef.current = null;
      setHasUncertainJobAttempt(false);
      if (normalized.status === 503 || code === 'not_accepting_jobs') {
        void availabilityQuery.refetch();
      }
      setJobRequestErrorId(normalized.requestId);
      setJobRequestError(normalized.message);
    },
    onSettled: () => {
      createJobInFlightRef.current = false;
    },
  });

  const cancelJobMutation = useMutation({
    mutationFn: (jobId: string) =>
      cancelInferenceJob(jobId, { fixtureMode }),
    onSuccess: async (cancelledJob) => {
      setJobActionNotice(null);
      queryClient.setQueryData<typeof caseQuery.data>(caseQueryKey, (old) =>
        old
          ? {
              ...old,
              caseData: {
                ...old.caseData,
                latest_job_state: cancelledJob.state,
              },
              jobs: old.jobs.map((item) =>
                item.id === cancelledJob.id ? cancelledJob : item,
              ),
            }
          : old,
      );
      await invalidateCaseRelatedQueries();
      pushToast({
        variant: 'success',
        title: 'Đã hủy tác vụ đang chờ',
        description: 'Ca chụp đã sẵn sàng để gửi job mới.',
      });
    },
    onError: async (error) => {
      if (isAbortError(error)) {
        return;
      }
      const normalized = normalizeApiError(error);
      const code = normalizeErrorCode(normalized.code);
      if (code === 'job_not_cancellable' || normalized.status === 409) {
        setJobActionNotice({
          variant: 'warning',
          title: 'Không thể hủy tác vụ AI',
          description:
            'Tác vụ đã được worker nhận xử lý (đang chạy) hoặc đã kết thúc nên không thể hủy. Đã cập nhật lại trạng thái mới nhất.',
        });
        pushToast({
          variant: 'warning',
          title: 'Không thể hủy tác vụ AI',
          description:
            'Tác vụ đã chuyển sang trạng thái đang xử lý trên worker.',
          requestId: normalized.requestId,
        });
        await Promise.all([
          activeJobQuery.refetch(),
          caseQuery.refetch(),
        ]);
        return;
      }
      setJobActionNotice({
        variant: 'error',
        title: 'Không thể hủy tác vụ AI',
        description: normalized.message,
      });
      pushToast({
        variant: 'error',
        title: 'Không thể hủy tác vụ AI',
        description: normalized.message,
        requestId: normalized.requestId,
      });
    },
  });

  const openCreateJobDialogForNewAttempt = () => {
    if (!hasUncertainJobAttempt) {
      inferenceIdempotencyKeyRef.current = null;
      setJobRequestError(null);
      setJobRequestErrorId(null);
      createJobMutation.reset();
    }
    setCreateJobOpen(true);
  };

  const handleConfirmCreateJob = () => {
    if (createJobInFlightRef.current || createJobMutation.isPending) {
      return;
    }
    createJobInFlightRef.current = true;
    inferenceIdempotencyKeyRef.current ??= generateIdempotencyKey();
    createJobMutation.mutate(inferenceIdempotencyKeyRef.current);
  };

  const isAccessOrNotFoundError =
    caseQuery.error instanceof ApiClientError &&
    (caseQuery.error.status === 403 || caseQuery.error.status === 404);
  const data = isAccessOrNotFoundError ? undefined : caseQuery.data;

  useQueryErrorToast(
    data ? null : caseQuery.error,
    'Không thể tải thông tin ca chụp',
  );
  const volumesByModality = React.useMemo(() => {
    const map: Partial<Record<VolumeModality, VolumeDto>> = {};
    for (const vol of data?.volumes ?? []) {
      map[vol.modality] = vol;
    }
    return map;
  }, [data?.volumes]);
  const volumesByModalityRef = React.useRef(volumesByModality);
  volumesByModalityRef.current = volumesByModality;
  const requiredModalities: readonly VolumeModality[] =
    availabilityQuery.data?.required_modalities ?? ALL_MODALITIES;
  const requiredLabel = requiredModalities
    .map((m) => (m === 't1ce' ? 'T1ce' : m.toUpperCase()))
    .join(' + ');
  const mergedJobs = React.useMemo(() => {
    const rawJobs = data?.jobs ?? [];
    const polled = activeJobQuery.data;
    if (!polled) return rawJobs;
    const exists = rawJobs.some((item) => item.id === polled.id);
    if (!exists) return [polled, ...rawJobs];
    return rawJobs.map((item) => (item.id === polled.id ? polled : item));
  }, [data?.jobs, activeJobQuery.data]);
  const latestJob = mergedJobs[0];
  const olderJobs = mergedJobs.slice(1);

  const hasActiveJob = Boolean(
    data &&
      mergedJobs.some((j) => j.state === 'queued' || j.state === 'running'),
  );

  const hasMaskVersions = Boolean(
    data &&
      (data.caseData.latest_mask_version_id !== null ||
        data.maskVersions.length > 0),
  );

  const isInputsLocked = Boolean(
    data?.caseData.is_inputs_locked ||
      data?.caseData.inputs_locked_at ||
      hasActiveJob ||
      hasMaskVersions,
  );

  const lockReason =
    !isInputsLocked || hasActiveJob
      ? null
      : 'Ca chụp đã có phiên bản mask; hãy tạo ca mới nếu muốn dùng bộ ảnh khác.';

  const validVolumes = (data?.volumes ?? []).filter(
    (v) => v.validation_status === 'valid',
  );
  const hasValidVolume = validVolumes.length > 0;
  const preferredViewerVolume = volumesByModality.flair ?? validVolumes[0] ?? null;
  const latestViewerMask = data?.maskVersions?.[0] ?? null;

  const prefetchViewerForMaskVersion = React.useCallback(
    (maskVersionId?: string | null) => {
      if (!id || !preferredViewerVolume) return;
      const targetMask = maskVersionId
        ? (data?.maskVersions.find((item) => item.id === maskVersionId) ??
          latestViewerMask)
        : latestViewerMask;
      prefetchCaseViewerAssets({
        userId: user?.id,
        caseId: id,
        volume: preferredViewerVolume,
        maskVersion: targetMask,
        fixtureMode,
      });
    },
    [
      id,
      user?.id,
      preferredViewerVolume,
      latestViewerMask,
      data?.maskVersions,
      fixtureMode,
    ],
  );
  const canRunInference = Boolean(
    data &&
      data.caseData.readiness === 'ready' &&
      data.caseData.can_run_inference !== false,
  );

  const blockingReasons = data?.caseData.blocking_reasons ?? [];

  const startUploadForSlot = React.useCallback(
    async (modality: VolumeModality, file: File) => {
      const uploadEpoch = getSessionEpoch();
      const controller = new AbortController();
      abortControllersRef.current[modality] = controller;
      activeUploadModalitiesRef.current.add(modality);
      if (batchStartedAtMsRef.current === null) {
        batchStartedAtMsRef.current = performance.now();
        batchStatsRef.current = [];
        setLastBatchSummary(null);
      }

      const releaseActiveUpload = () => {
        if (abortControllersRef.current[modality] === controller) {
          delete abortControllersRef.current[modality];
        }
        activeUploadModalitiesRef.current.delete(modality);
      };

      const finalizeBatchIfIdle = async (shouldInvalidate: boolean) => {
        if (activeUploadModalitiesRef.current.size > 0) {
          return;
        }
        const batchStart = batchStartedAtMsRef.current;
        const statsList = batchStatsRef.current;
        batchStartedAtMsRef.current = null;
        batchStatsRef.current = [];
        if (batchStart !== null && statsList.length > 0) {
          const elapsedSec = Math.max(0.01, (performance.now() - batchStart) / 1000);
          const originalBytes = statsList.reduce((acc, s) => acc + s.originalBytes, 0);
          const wireBytes = statsList.reduce((acc, s) => acc + s.wireBytes, 0);
          const compressed = statsList.some((s) => s.compressed);
          setLastBatchSummary({
            count: statsList.length,
            elapsedSec,
            originalBytes,
            wireBytes,
            compressed,
          });
        }
        if (shouldInvalidate) {
          await invalidateCaseRelatedQueries();
        }
      };

      let latestStats: UploadTransferStats | null = null;

      setSlotStates((prev) => ({
        ...prev,
        [modality]: {
          status: 'uploading',
          file,
          progressPercent: 0,
          loadedBytes: 0,
          totalBytes: file.size,
          phase: 'uploading',
          originalBytes: file.size,
          wireBytes: file.size,
        },
      }));

      try {
        const uploadedVol = await uploadCaseVolume(id, modality, file, {
          fixtureMode,
          signal: controller.signal,
          onPhaseChange: (phase, info) => {
            if (
              uploadEpoch !== getSessionEpoch() ||
              currentCaseIdRef.current !== id ||
              abortControllersRef.current[modality] !== controller
            ) {
              return;
            }
            setSlotStates((prev) => {
              const curr = prev[modality];
              if (curr.status !== 'uploading') return prev;
              return {
                ...prev,
                [modality]: {
                  ...curr,
                  phase,
                  ...(info?.loadedBytes !== undefined
                    ? { loadedBytes: info.loadedBytes }
                    : {}),
                  ...(info?.totalBytes !== undefined
                    ? { totalBytes: info.totalBytes }
                    : {}),
                  ...(info?.progressPercent !== undefined
                    ? { progressPercent: info.progressPercent }
                    : {}),
                  ...(info?.originalBytes !== undefined
                    ? { originalBytes: info.originalBytes }
                    : {}),
                  ...(info?.wireBytes !== undefined
                    ? { wireBytes: info.wireBytes }
                    : {}),
                  ...(info?.compressed !== undefined
                    ? { compressed: info.compressed }
                    : {}),
                  ...(info?.attempt !== undefined
                    ? { attempt: info.attempt }
                    : {}),
                  ...(info?.maxAttempts !== undefined
                    ? { maxAttempts: info.maxAttempts }
                    : {}),
                },
              };
            });
          },
          onProgress: (loaded, total, info) => {
            if (
              uploadEpoch !== getSessionEpoch() ||
              currentCaseIdRef.current !== id ||
              abortControllersRef.current[modality] !== controller
            ) {
              return;
            }
            const pct =
              total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
            setSlotStates((prev) => {
              const curr = prev[modality];
              if (curr.status !== 'uploading') return prev;
              return {
                ...prev,
                [modality]: {
                  ...curr,
                  loadedBytes: loaded,
                  totalBytes: total,
                  progressPercent: pct,
                  phase: info?.phase ?? curr.phase,
                  originalBytes: info?.originalBytes ?? curr.originalBytes,
                  wireBytes: info?.wireBytes ?? curr.wireBytes,
                  compressed: info?.compressed ?? curr.compressed,
                  speedBytesPerSec: info?.speedBytesPerSec ?? curr.speedBytesPerSec,
                  attempt: info?.attempt ?? curr.attempt,
                  maxAttempts: info?.maxAttempts ?? curr.maxAttempts,
                },
              };
            });
          },
          onValidatingPhase: () => {
            if (
              uploadEpoch !== getSessionEpoch() ||
              currentCaseIdRef.current !== id ||
              abortControllersRef.current[modality] !== controller
            ) {
              return;
            }
            setSlotStates((prev) => {
              const curr = prev[modality];
              if (curr.status !== 'uploading') return prev;
              return {
                ...prev,
                [modality]: {
                  ...curr,
                  progressPercent: 100,
                  phase: 'validating',
                },
              };
            });
          },
          onTransferStats: (stats) => {
            latestStats = stats;
          },
        });

        const isCurrent = abortControllersRef.current[modality] === controller;
        releaseActiveUpload();
        if (
          !isCurrent ||
          uploadEpoch !== getSessionEpoch() ||
          currentCaseIdRef.current !== id
        ) {
          return;
        }
        const finalStats: UploadTransferStats = latestStats ?? {
          originalBytes: file.size,
          wireBytes: file.size,
          compressed: false,
          compressionMs: 0,
          uploadMs: 0,
          totalMs: 0,
          averageBytesPerSec: 0,
          attempts: 1,
          serverTiming: null,
        };
        batchStatsRef.current.push(finalStats);

        // Immediately reflect committed volume in query cache without waiting for batch refetch.
        queryClient.setQueryData<typeof caseQuery.data>(
          ['doctor', user?.id ?? 'anon', 'case', id, { fixtureMode }],
          (old) =>
            old
              ? {
                  ...old,
                  volumes: [
                    ...old.volumes.filter((v) => v.modality !== uploadedVol.modality),
                    uploadedVol,
                  ],
                }
              : old,
        );
        setSlotStates((prev) => ({
          ...prev,
          [modality]: { status: 'idle' },
        }));

        const elapsedLabel =
          finalStats.totalMs > 0
            ? ` (${(finalStats.totalMs / 1000).toFixed(1)}s${
                finalStats.compressed
                  ? `, nén ${formatBytesMiB(finalStats.originalBytes)} → ${formatBytesMiB(finalStats.wireBytes)}`
                  : ''
              })`
            : '';
        pushToast({
          variant: 'success',
          title: `Đã tải lên xung ${modality.toUpperCase()}`,
          description: `${file.name} đã vượt qua kiểm tra NIfTI${elapsedLabel}.`,
        });
        await finalizeBatchIfIdle(true);
      } catch (error) {
        const isCurrent = abortControllersRef.current[modality] === controller;
        releaseActiveUpload();
        if (
          !isCurrent ||
          uploadEpoch !== getSessionEpoch() ||
          currentCaseIdRef.current !== id
        ) {
          return;
        }
        if (isAbortError(error)) {
          setSlotStates((prev) => ({
            ...prev,
            [modality]: { status: 'idle' },
          }));
          await finalizeBatchIfIdle(true);
        } else {
          const normalized = normalizeApiError(error);
          setSlotStates((prev) => ({
            ...prev,
            [modality]: {
              status: 'error',
              message: normalized.message,
              requestId: normalized.requestId,
              fileName: file.name,
            },
          }));
          await finalizeBatchIfIdle(true);
        }
      } finally {
        releaseActiveUpload();
      }
    },
    [id, fixtureMode, invalidateCaseRelatedQueries, pushToast, queryClient, user?.id],
  );

  // Tải lên song song tối đa 4 xung MRI cùng lúc để tối ưu tốc độ BraTS2020 (<10s)
  React.useEffect(() => {
    const activeCount = activeUploadModalitiesRef.current.size;
    let slotsAvailable = MAX_CONCURRENT_VOLUME_UPLOADS - activeCount;
    if (slotsAvailable <= 0) {
      return;
    }

    for (const mod of ALL_MODALITIES) {
      if (slotsAvailable <= 0) break;
      if (activeUploadModalitiesRef.current.has(mod)) continue;
      const st = slotStates[mod];
      if (st.status === 'queued') {
        slotsAvailable -= 1;
        void startUploadForSlot(mod, st.file);
      }
    }
  }, [slotStates, startUploadForSlot]);

  React.useEffect(() => {
    setSlotStates(createIdleSlotStates());
    setLastBatchSummary(null);
    return () => {
      for (const ctrl of Object.values(abortControllersRef.current)) {
        ctrl?.abort();
      }
      abortControllersRef.current = {};
      activeUploadModalitiesRef.current.clear();
      batchStartedAtMsRef.current = null;
      batchStatsRef.current = [];
    };
  }, [id]);

  const handleSelectFile = React.useCallback(
    (modality: VolumeModality, file: File) => {
      if (!hasValidNiftiExtension(file.name)) {
        setSlotStates((prev) => ({
          ...prev,
          [modality]: {
            status: 'error',
            message:
              'Định dạng tệp không hợp lệ. Chỉ chấp nhận tệp NIfTI (.nii hoặc .nii.gz).',
            requestId: null,
            fileName: file.name,
          },
        }));
        return;
      }

      if (file.size <= 0) {
        setSlotStates((prev) => ({
          ...prev,
          [modality]: {
            status: 'error',
            message: 'Tệp rỗng (0 bytes). Vui lòng chọn tệp NIfTI hợp lệ.',
            requestId: null,
            fileName: file.name,
          },
        }));
        return;
      }

      if (file.size > MAX_UPLOAD_BYTES) {
        setSlotStates((prev) => ({
          ...prev,
          [modality]: {
            status: 'error',
            message: `Dung lượng tệp (${(file.size / (1024 * 1024)).toFixed(1)} MiB) vượt quá giới hạn tối đa 100 MiB.`,
            requestId: null,
            fileName: file.name,
          },
        }));
        return;
      }

      if (hasSegInFilename(file.name)) {
        setSlotStates((prev) => ({
          ...prev,
          [modality]: {
            status: 'seg_warning',
            file,
          },
        }));
        return;
      }

      const mismatch = detectFilenameModalityMismatch(file.name, modality);
      if (mismatch && mismatch.detected !== 'seg') {
        const detectedModality = mismatch.detected;
        setSlotStates((prev) => {
          const targetBusy =
            prev[detectedModality].status === 'uploading' ||
            prev[detectedModality].status === 'queued';
          const targetExists = Boolean(volumesByModalityRef.current[detectedModality]);
          return {
            ...prev,
            [modality]: {
              status: 'modality_mismatch_warning',
              file,
              detectedModality,
              canMoveToDetectedSlot: !targetExists && !targetBusy,
            },
          };
        });
        return;
      }

      setSlotStates((prev) => ({
        ...prev,
        [modality]: {
          status: 'queued',
          file,
        },
      }));
    },
    [],
  );

  const handleBatchFiles = React.useCallback(
    (fileList: FileList | File[]) => {
      if (isInputsLocked) return;
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const { matched, ignoredSegFiles, unmatchedFiles } = matchBratsFiles(files, {
        includeSeg: false,
      });

      const assigned: VolumeModality[] = [];
      const skippedOccupied: VolumeModality[] = [];

      for (const mod of ALL_MODALITIES) {
        const file = matched[mod];
        if (!file) continue;
        const alreadyExists = Boolean(volumesByModality[mod]);
        const busy =
          slotStates[mod].status === 'uploading' ||
          slotStates[mod].status === 'queued';
        if (alreadyExists || busy) {
          skippedOccupied.push(mod);
          continue;
        }
        handleSelectFile(mod, file);
        assigned.push(mod);
      }

      if (assigned.length > 0) {
        pushToast({
          variant: 'info',
          title: `Đang tải lên song song ${assigned.length} xung MRI`,
          description: `Đã tự động nhận diện: ${assigned
            .map((m) => (m === 't1ce' ? 'T1ce' : m.toUpperCase()))
            .join(', ')}.`,
        });
      }
      if (skippedOccupied.length > 0) {
        pushToast({
          variant: 'warning',
          title: 'Một số xung đã tồn tại hoặc đang tải lên',
          description: `Đã bỏ qua: ${skippedOccupied
            .map((m) => (m === 't1ce' ? 'T1ce' : m.toUpperCase()))
            .join(', ')}. Hãy xóa xung cũ trước khi tải lại.`,
        });
      }
      if (ignoredSegFiles.length > 0 || unmatchedFiles.length > 0) {
        const details: string[] = [];
        if (ignoredSegFiles.length > 0) {
          details.push(
            `Bỏ qua ${ignoredSegFiles.length} tệp nhãn _seg (${ignoredSegFiles.map((f) => f.name).join(', ')})`,
          );
        }
        if (unmatchedFiles.length > 0) {
          details.push(
            `Không nhận diện được ${unmatchedFiles.length} tệp (${unmatchedFiles.map((f) => f.name).join(', ')})`,
          );
        }
        pushToast({
          variant: 'warning',
          title: 'Đã bỏ qua một số tệp không khớp tên BraTS',
          description: details.join(' · '),
        });
      }
    },
    [handleSelectFile, isInputsLocked, pushToast, slotStates, volumesByModality],
  );

  const handleConfirmSegUpload = (modality: VolumeModality) => {
    setSlotStates((prev) => {
      const current = prev[modality];
      if (current.status !== 'seg_warning') return prev;
      return {
        ...prev,
        [modality]: {
          status: 'queued',
          file: current.file,
        },
      };
    });
  };

  const handleConfirmMismatchUpload = (modality: VolumeModality) => {
    setSlotStates((prev) => {
      const current = prev[modality];
      if (current.status !== 'modality_mismatch_warning') return prev;
      return {
        ...prev,
        [modality]: {
          status: 'queued',
          file: current.file,
        },
      };
    });
  };

  const handleMoveMismatchToDetectedSlot = (
    fromModality: VolumeModality,
    toModality: VolumeModality,
  ) => {
    const current = slotStates[fromModality];
    if (current.status !== 'modality_mismatch_warning') return;

    const targetOccupied =
      Boolean(volumesByModalityRef.current[toModality]) ||
      slotStates[toModality].status === 'uploading' ||
      slotStates[toModality].status === 'queued';

    if (targetOccupied) {
      pushToast({
        variant: 'warning',
        title: `Ô ${formatModalityLabel(toModality)} hiện không trống`,
        description: `Ô ${formatModalityLabel(toModality)} đã có tệp hoặc đang tải lên. Vui lòng chọn tệp khác hoặc vẫn tải vào ô hiện tại.`,
      });
      setSlotStates((prev) => {
        const entry = prev[fromModality];
        if (entry.status !== 'modality_mismatch_warning') return prev;
        return {
          ...prev,
          [fromModality]: {
            ...entry,
            canMoveToDetectedSlot: false,
          },
        };
      });
      return;
    }

    setSlotStates((prev) => ({
      ...prev,
      [fromModality]: { status: 'idle' },
      [toModality]: {
        status: 'queued',
        file: current.file,
      },
    }));
    pushToast({
      variant: 'info',
      title: `Đã chuyển tệp sang ô ${formatModalityLabel(toModality)}`,
      description: current.file.name,
    });
  };

  const handleDismissSlotState = (modality: VolumeModality) => {
    setSlotStates((prev) => ({
      ...prev,
      [modality]: { status: 'idle' },
    }));
  };

  const handleCancelUpload = (modality: VolumeModality) => {
    const current = slotStates[modality];
    if (current.status === 'queued') {
      setSlotStates((prev) => ({
        ...prev,
        [modality]: { status: 'idle' },
      }));
      return;
    }
    if (current.status === 'uploading') {
      const ctrl = abortControllersRef.current[modality];
      delete abortControllersRef.current[modality];
      activeUploadModalitiesRef.current.delete(modality);
      ctrl?.abort();
      setSlotStates((prev) => ({
        ...prev,
        [modality]: { status: 'idle' },
      }));
    }
  };

  const activeBatchUploads = React.useMemo(() => {
    const active = ALL_MODALITIES.map((mod) => ({ mod, state: slotStates[mod] })).filter(
      (
        entry,
      ): entry is {
        mod: VolumeModality;
        state: Extract<SlotUploadState, { status: 'uploading' }>;
      } => entry.state.status === 'uploading',
    );
    if (active.length === 0) return null;
    const totalWire = active.reduce((sum, item) => sum + (item.state.wireBytes ?? item.state.totalBytes), 0);
    const totalLoaded = active.reduce((sum, item) => sum + item.state.loadedBytes, 0);
    const totalOriginal = active.reduce((sum, item) => sum + (item.state.originalBytes ?? item.state.totalBytes), 0);
    const totalSpeed = active.reduce((sum, item) => sum + (item.state.speedBytesPerSec ?? 0), 0);
    const compressed = active.some((item) => Boolean(item.state.compressed));
    return {
      count: active.length,
      totalWire,
      totalLoaded,
      totalOriginal,
      totalSpeed,
      compressed,
      percent: totalWire > 0 ? Math.min(100, Math.round((totalLoaded / totalWire) * 100)) : 0,
    };
  }, [slotStates]);

  const handleConfirmDeleteVolume = async () => {
    if (!deletingVolume) return;
    setIsDeletingVolume(true);
    setDeleteVolumeError(null);
    try {
      const deletion = await deleteCaseVolume(id, deletingVolume.id, {
        fixtureMode,
      });
      const mod = deletingVolume.modality.toUpperCase();
      setDeletingVolume(null);
      await invalidateCaseRelatedQueries(data?.caseData.patient_id);
      pushToast({
        variant: deletion.status === 'deleting' ? 'info' : 'success',
        title:
          deletion.status === 'deleting'
            ? `Đã thu hồi xung ${mod}`
            : `Đã xóa xung ${mod}`,
        description:
          deletion.status === 'deleting'
            ? 'Xung MRI đã được gỡ khỏi ca chụp; hệ thống đang tiếp tục dọn dẹp tệp lưu trữ nền.'
            : 'Bạn có thể tải lên lại xung MRI mới cho vị trí này.',
      });
    } catch (error) {
      const normalized = normalizeApiError(error);
      setDeleteVolumeError({
        message: normalized.message,
        requestId: normalized.requestId,
      });
    } finally {
      setIsDeletingVolume(false);
    }
  };

  const handleConfirmDeleteMaskVersion = async () => {
    if (!deletingMaskVersion) return;
    setIsDeletingMaskVersion(true);
    setDeleteMaskVersionError(null);
    const verNumber = deletingMaskVersion.version_number;
    try {
      const deletion = await deleteMaskVersion(deletingMaskVersion.id, {
        fixtureMode,
      });
      setDeletingMaskVersion(null);
      await invalidateCaseRelatedQueries(data?.caseData.patient_id);
      pushToast({
        variant: deletion.status === 'deleting' ? 'info' : 'success',
        title: `Đã xóa phiên bản v${verNumber}`,
        description:
          deletion.status === 'deleting'
            ? 'Phiên bản mask thủ công đã được gỡ; hệ thống đang tiếp tục dọn dẹp tệp lưu trữ nền.'
            : 'Phiên bản mask thủ công đã được xóa và giải phóng dung lượng lưu trữ.',
      });
    } catch (error) {
      const normalized = normalizeApiError(error);
      setDeleteMaskVersionError({
        message: normalized.message,
        requestId: normalized.requestId,
      });
    } finally {
      setIsDeletingMaskVersion(false);
    }
  };

  const handleConfirmEditMaskNote = async (note: string | null) => {
    if (!editingMaskNoteVersion) return;
    setIsUpdatingMaskNote(true);
    setEditMaskNoteError(null);
    const verNumber = editingMaskNoteVersion.version_number;
    try {
      await updateMaskVersionNote(editingMaskNoteVersion.id, note, {
        fixtureMode,
      });
      setEditingMaskNoteVersion(null);
      await invalidateCaseRelatedQueries(data?.caseData.patient_id);
      pushToast({
        variant: 'success',
        title: `Đã cập nhật ghi chú v${verNumber}`,
      });
    } catch (error) {
      const normalized = normalizeApiError(error);
      setEditMaskNoteError({
        message: normalized.message,
        requestId: normalized.requestId,
      });
    } finally {
      setIsUpdatingMaskNote(false);
    }
  };

  const handleUpdateCase = async (payload: CaseCreateRequest) => {
    setIsUpdatingCase(true);
    try {
      await updateCase(id, payload, { fixtureMode });
      setEditCaseOpen(false);
      await invalidateCaseRelatedQueries(data?.caseData.patient_id);
      pushToast({
        variant: 'success',
        title: 'Đã cập nhật ca chụp',
      });
    } finally {
      setIsUpdatingCase(false);
    }
  };

  const handleConfirmDeleteCase = async () => {
    setIsDeletingCase(true);
    setDeleteCaseError(null);
    const parentPatientId = data?.caseData.patient_id;
    try {
      const deletion = await deleteCase(id, { fixtureMode });
      setDeleteCaseOpen(false);
      await queryClient.cancelQueries({
        queryKey: ['doctor', user?.id ?? 'anon', 'case', id],
      });
      await Promise.all([
        parentPatientId
          ? queryClient.invalidateQueries({
              queryKey: ['doctor', user?.id ?? 'anon', 'patient', parentPatientId],
            })
          : Promise.resolve(),
        queryClient.invalidateQueries({
          queryKey: ['doctor', user?.id ?? 'anon', 'patients'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['doctor', user?.id ?? 'anon', 'cases-overview'],
        }),
      ]);
      pushToast({
        variant: deletion.status === 'deleting' ? 'info' : 'success',
        title:
          deletion.status === 'deleting'
            ? 'Đã thu hồi truy cập ca chụp'
            : 'Đã xóa ca chụp',
        description:
          deletion.status === 'deleting'
            ? 'Quyền truy cập ca chụp đã bị thu hồi ngay; hệ thống đang tiếp tục dọn dẹp tệp lưu trữ nền.'
            : 'Ca chụp và các tệp MRI liên quan đã được xóa.',
      });
      navigate(
        parentPatientId
          ? `/doctor/patients/${parentPatientId}`
          : '/doctor/patients',
        { replace: true },
      );
      queryClient.removeQueries({
        queryKey: ['doctor', user?.id ?? 'anon', 'case', id],
      });
    } catch (error) {
      const normalized = normalizeApiError(error);
      setDeleteCaseError({
        message: normalized.message,
        requestId: normalized.requestId,
      });
    } finally {
      setIsDeletingCase(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to={
            data?.caseData.patient_id
              ? `/doctor/patients/${data.caseData.patient_id}`
              : '/doctor/patients'
          }
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Quay lại hồ sơ bệnh nhân
        </Link>

        {data && (
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setEditCaseOpen(true)}
            >
              <Pencil className="size-4" aria-hidden="true" />
              Sửa ca chụp
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={hasMaskVersions}
              title={
                hasMaskVersions
                  ? `Không thể xóa ca chụp vì đã có ${
                      data.maskVersions.length > 0
                        ? data.maskVersions.length
                        : 'ít nhất 1'
                    } phiên bản mask phân đoạn.`
                  : undefined
              }
              onClick={() => {
                setDeleteCaseError(null);
                setDeleteCaseOpen(true);
              }}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              Xóa ca chụp
            </Button>

            {hasValidVolume ? (
              <Link
                to={`/doctor/cases/${id}/viewer`}
                onMouseEnter={() => prefetchViewerForMaskVersion(null)}
                onFocus={() => prefetchViewerForMaskVersion(null)}
                className={buttonVariants({ variant: 'primary', size: 'sm' })}
              >
                <Eye className="size-4" aria-hidden="true" />
                Mở Viewer / Chỉnh mask
              </Link>
            ) : (
              <Button
                variant="primary"
                size="sm"
                disabled
                title="Cần ít nhất 1 xung MRI hợp lệ (FLAIR, T1ce, T1 hoặc T2) để mở Viewer"
              >
                <Eye className="size-4" aria-hidden="true" />
                Mở Viewer / Chỉnh mask
              </Button>
            )}
          </div>
        )}
      </div>

      {caseQuery.isPending && <CardSkeleton />}

      {caseQuery.isError && !data && (
        <ErrorState
          title="Không thể truy cập ca chụp"
          error={caseQuery.error}
          onRetry={() => {
            void caseQuery.refetch();
          }}
        />
      )}

      {caseQuery.isRefetchError && data && (
        <Alert
          variant="warning"
          title="Chưa cập nhật trạng thái ca chụp mới nhất"
          description="Mất kết nối tạm thời tới máy chủ API. Đang hiển thị dữ liệu gần nhất đã tải được."
        />
      )}

      {data && (
        <>
          <section className="refract-panel p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex min-w-[240px] flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  {data.caseData.patient_code && (
                    <span className="inline-flex items-center rounded-[var(--radius-pill)] border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-2.5 py-0.5 font-mono text-xs font-medium text-[var(--color-accent)]">
                      Mã BN: {data.caseData.patient_code}
                    </span>
                  )}
                  <span className="break-all font-mono text-xs font-medium text-[var(--color-accent)]">
                    Mã ca: {data.caseData.id}
                  </span>
                  <StatusBadge
                    label={getCaseReadinessMeta(data.caseData.readiness).label}
                    tone={getCaseReadinessMeta(data.caseData.readiness).tone}
                  />
                </div>
                <h1 className="font-display text-[1.75rem] leading-[1.08] font-normal text-[var(--color-ink)]">
                  Ca chụp ngày {formatStudyDate(data.caseData.study_date)}
                </h1>
                <p className="text-sm text-[var(--text-secondary)] tabular-nums">
                  Cập nhật gần nhất: {formatDateTimeVN(data.caseData.updated_at)}
                </p>
              </div>

              <Button
                variant={
                  canRunInference && !hasActiveJob && !intakePaused
                    ? 'primary'
                    : 'outline'
                }
                className="w-full sm:w-auto"
                disabled={
                  !canRunInference ||
                  hasActiveJob ||
                  intakePaused ||
                  createJobMutation.isPending
                }
                onClick={openCreateJobDialogForNewAttempt}
                title={
                  intakePaused
                    ? 'Hệ thống hiện đang tạm dừng nhận tác vụ AI mới'
                    : canRunInference && !hasActiveJob
                      ? workerOffline
                        ? 'Worker đang ngoại tuyến — job sẽ xếp vào hàng đợi chờ worker'
                        : 'Gửi ca chụp tới worker để chạy ResNet34-FiLM V2'
                      : blockingReasons[0] ??
                        (hasActiveJob
                          ? 'Ca chụp đã có một job đang hoạt động'
                          : `Cần đủ ${requiredModalities.length} xung ${requiredLabel} hợp lệ và khớp hình học để chạy AI`)
                }
                isLoading={createJobMutation.isPending}
                loadingText="Đang gửi job..."
              >
                <Cpu className="size-4" aria-hidden="true" />
                {hasActiveJob
                  ? 'Job AI đang hoạt động'
                  : intakePaused
                    ? 'Tạm dừng nhận job AI'
                    : 'Chạy phân đoạn AI'}
              </Button>
            </div>

            {data.caseData.notes && (
              <p className="mt-4 rounded-md bg-[var(--bg-muted)] p-3 text-sm text-[var(--text-primary)]">
                {data.caseData.notes}
              </p>
            )}

            {intakePaused && (
              <div className="mt-4">
                <Alert
                  variant="warning"
                  title="Hệ thống tạm dừng nhận tác vụ phân đoạn mới"
                  description="Chế độ bảo trì / cấu hình vận hành đang tạm ngưng nhận job AI mới. Các job đã nhận trước đó vẫn tiếp tục xử lý và bạn vẫn có thể mở Viewer để chỉnh sửa mask thủ công."
                />
              </div>
            )}

            {!intakePaused && workerOffline && canRunInference && !hasActiveJob && (
              <div className="mt-4">
                <Alert
                  variant="warning"
                  title="Worker AI đang ngoại tuyến — tác vụ mới sẽ chờ worker"
                  description="Chưa ghi nhận heartbeat từ worker trong 90 giây qua. Bạn vẫn có thể gửi tác vụ vào hàng đợi; tác vụ sẽ chờ worker trực tuyến để bắt đầu chạy."
                />
              </div>
            )}

            {availabilityQuery.isError && (
              <div className="mt-4">
                <Alert
                  variant="warning"
                  title="Mất kết nối API kiểm tra hàng đợi"
                  description="Chưa kiểm tra được trạng thái hệ thống từ máy chủ API (khác với trạng thái worker ngoại tuyến)."
                />
              </div>
            )}

            {!canRunInference && (
              <div className="mt-4">
                <Alert
                  variant={
                    data.caseData.readiness === 'invalid' ? 'error' : 'info'
                  }
                  title="Trạng thái sẵn sàng AI"
                  description={
                    blockingReasons.length > 0
                      ? blockingReasons.join(' · ')
                      : !hasValidVolume
                        ? `Chưa có xung MRI hợp lệ. Cần tải lên ít nhất 1 xung để mở Viewer, và đủ ${requiredLabel} khớp hình học để chạy AI.`
                        : `Đã có thể mở Viewer / chỉnh mask thủ công. Cần đủ cả ${requiredModalities.length} xung ${requiredLabel} hợp lệ, khớp hình học để chạy AI.`
                  }
                />
              </div>
            )}
          </section>

          {!isInputsLocked && (
            <section
              aria-label="Tải nhanh bộ BraTS2020"
              onDragOver={(e) => {
                e.preventDefault();
                setBatchDragOver(true);
              }}
              onDragLeave={() => setBatchDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setBatchDragOver(false);
                if (e.dataTransfer.files?.length) {
                  handleBatchFiles(e.dataTransfer.files);
                }
              }}
              className={`refract-panel flex flex-col gap-3 border border-dashed p-4 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                batchDragOver
                  ? 'border-[var(--color-focus)] bg-[var(--color-accent-soft)]'
                  : 'border-[var(--color-rule)]'
              }`}
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-[var(--color-ink)]">
                  Tải nhanh bộ 4 tệp BraTS2020 (FLAIR, T1ce, T1, T2)
                </p>
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  Kéo thả hoặc chọn nhiều tệp <span className="font-mono">.nii</span> /{' '}
                  <span className="font-mono">.nii.gz</span> cùng lúc — tự nhận diện xung, nén gzip trên trình duyệt và tải song song.
                </p>
                {activeBatchUploads && (
                  <p className="mt-1 font-mono text-xs text-[var(--color-accent)] tabular-nums">
                    Đang tải song song {activeBatchUploads.count} tệp ·{' '}
                    {activeBatchUploads.percent}% (
                    {formatBytesMiB(activeBatchUploads.totalLoaded)} /{' '}
                    {formatBytesMiB(activeBatchUploads.totalWire)}
                    {activeBatchUploads.compressed
                      ? `, gốc ${formatBytesMiB(activeBatchUploads.totalOriginal)}`
                      : ''}
                    {activeBatchUploads.totalSpeed > 0
                      ? ` · ${formatTransferSpeed(activeBatchUploads.totalSpeed)}`
                      : ''}
                    )
                  </p>
                )}
                {!activeBatchUploads && lastBatchSummary && (
                  <p className="mt-1 font-mono text-xs text-[var(--text-secondary)] tabular-nums">
                    Hoàn tất {lastBatchSummary.count} tệp trong{' '}
                    {lastBatchSummary.elapsedSec.toFixed(1)}s
                    {lastBatchSummary.compressed
                      ? ` (nén ${formatBytesMiB(lastBatchSummary.originalBytes)} → ${formatBytesMiB(lastBatchSummary.wireBytes)})`
                      : ` (${formatBytesMiB(lastBatchSummary.wireBytes)})`}
                  </p>
                )}
              </div>
              <div className="shrink-0">
                <input
                  ref={batchInputRef}
                  type="file"
                  multiple
                  accept=".nii,.nii.gz"
                  className="sr-only"
                  aria-label="Chọn nhanh bộ 4 tệp BraTS2020"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      handleBatchFiles(e.target.files);
                    }
                    e.target.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => batchInputRef.current?.click()}
                >
                  <Upload className="size-4" aria-hidden="true" />
                  Chọn bộ tệp BraTS
                </Button>
              </div>
            </section>
          )}

          <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {ALL_MODALITIES.map((mod) => (
              <VolumeUploadSlot
                key={mod}
                modality={mod}
                title={MODALITY_TITLES[mod]}
                volume={volumesByModality[mod]}
                uploadState={slotStates[mod]}
                isInputsLocked={isInputsLocked}
                lockReason={lockReason}
                onSelectFile={handleSelectFile}
                onConfirmSegUpload={handleConfirmSegUpload}
                onConfirmMismatchUpload={handleConfirmMismatchUpload}
                onMoveMismatchToDetectedSlot={handleMoveMismatchToDetectedSlot}
                onDismissSlotState={handleDismissSlotState}
                onCancelUpload={handleCancelUpload}
                onRequestDeleteVolume={(vol) => {
                  setDeleteVolumeError(null);
                  setDeletingVolume(vol);
                }}
              />
            ))}
          </section>

          <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="refract-panel flex flex-col gap-3 p-5 sm:p-6">
              <h2 className="font-display text-lg font-normal text-[var(--color-ink)]">
                Trạng thái tác vụ AI gần nhất
              </h2>

              {jobActionNotice && (
                <Alert
                  variant={jobActionNotice.variant}
                  title={jobActionNotice.title}
                  description={jobActionNotice.description}
                />
              )}

              {latestJob ? (
                <div className="flex flex-col gap-2 text-sm">
                  {activeJobQuery.isError &&
                    (latestJob.state === 'queued' ||
                      latestJob.state === 'running') && (
                      <Alert
                        variant="warning"
                        title="Chưa cập nhật trạng thái tác vụ"
                        description="Mất kết nối tạm thời tới máy chủ API nên chưa cập nhật trạng thái mới. Tác vụ không bị chuyển sang thất bại; hệ thống sẽ tự động cập nhật lại khi kết nối phục hồi."
                      />
                    )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="break-all font-mono text-xs text-[var(--text-secondary)]">
                      Job ID: {latestJob.id}
                    </span>
                    <StatusBadge
                      label={getJobStateMeta(latestJob.state).label}
                      tone={getJobStateMeta(latestJob.state).tone}
                    />
                  </div>
                  <p className="text-[var(--text-secondary)] tabular-nums">
                    Giai đoạn: <strong>{formatJobStage(latestJob.stage)}</strong>
                    {latestJob.completed_slices !== null &&
                      latestJob.total_slices !== null &&
                      latestJob.total_slices > 0 &&
                      ` (${latestJob.completed_slices}/${latestJob.total_slices} lát)`}
                  </p>
                  {latestJob.state === 'running' &&
                    latestJob.completed_slices !== null &&
                    latestJob.total_slices !== null &&
                    latestJob.total_slices > 0 && (
                      <div
                        role="progressbar"
                        aria-label="Tiến độ xử lý lát cắt AI"
                        aria-valuemin={0}
                        aria-valuemax={latestJob.total_slices}
                        aria-valuenow={Math.min(
                          latestJob.completed_slices,
                          latestJob.total_slices,
                        )}
                        className="h-2 w-full overflow-hidden rounded-md bg-[var(--bg-muted)]"
                      >
                        <div
                          className="h-full w-full origin-left rounded-md bg-[var(--action-primary)] transition-transform duration-300 ease-[var(--ease-out)]"
                          style={{
                            transform: `scaleX(${Math.min(
                              1,
                              Math.max(
                                0,
                                latestJob.completed_slices / latestJob.total_slices,
                              ),
                            )})`,
                          }}
                        />
                      </div>
                    )}
                  <p className="text-xs text-[var(--text-secondary)] tabular-nums">
                    Tạo lúc: {formatDateTimeVN(latestJob.created_at)} · Lượt thử:{' '}
                    {latestJob.attempt_count}
                    {latestJob.attempt_count > 1
                      ? ` (gồm ${latestJob.attempt_count - 1} lần tự động thử lại)`
                      : ''}
                  </p>
                  {latestJob.state === 'queued' && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="self-start"
                      disabled={cancelJobMutation.isPending}
                      isLoading={cancelJobMutation.isPending}
                      loadingText="Đang hủy..."
                      onClick={() => cancelJobMutation.mutate(latestJob.id)}
                    >
                      Hủy job đang chờ
                    </Button>
                  )}
                  {latestJob.result_mask_version_id && (
                    <Link
                      to={`/doctor/cases/${id}/viewer?version=${encodeURIComponent(latestJob.result_mask_version_id)}`}
                      onMouseEnter={() =>
                        prefetchViewerForMaskVersion(
                          latestJob.result_mask_version_id,
                        )
                      }
                      onFocus={() =>
                        prefetchViewerForMaskVersion(
                          latestJob.result_mask_version_id,
                        )
                      }
                      className={buttonVariants({
                        variant: 'outline',
                        size: 'sm',
                        className: 'self-start',
                      })}
                    >
                      Xem kết quả AI
                    </Link>
                  )}
                  {latestJob.state === 'failed' && (
                    <>
                      <Alert
                        variant="error"
                        title="Tác vụ phân đoạn thất bại"
                        description={`${formatJobErrorReason(latestJob.error_code)} Các phiên bản mask đã lưu trước đó vẫn được giữ nguyên.`}
                      >
                        {latestJob.error_code && (
                          <code className="sr-only">
                            Mã lỗi kỹ thuật: {latestJob.error_code}
                          </code>
                        )}
                      </Alert>
                      {canRunInference && !hasActiveJob && !intakePaused && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="self-start"
                          onClick={() => {
                            inferenceIdempotencyKeyRef.current = null;
                            setHasUncertainJobAttempt(false);
                            setJobRequestError(null);
                            setJobRequestErrorId(null);
                            createJobMutation.reset();
                            setCreateJobOpen(true);
                          }}
                        >
                          Thử lại phân đoạn AI
                        </Button>
                      )}
                    </>
                  )}

                  {olderJobs.length > 0 && (
                    <div className="mt-2 border-t border-[var(--border-default)] pt-3">
                      <p className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
                        Lịch sử tác vụ trước đó ({olderJobs.length})
                      </p>
                      <ul className="divide-y divide-[var(--color-rule)]">
                        {olderJobs.map((oldJob) => (
                          <li
                            key={oldJob.id}
                            className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
                          >
                            <div className="flex min-w-0 flex-col gap-0.5">
                              <span className="break-all font-mono text-[var(--text-secondary)]">
                                {oldJob.id}
                              </span>
                              <span className="text-[var(--text-secondary)]">
                                {formatDateTimeVN(oldJob.created_at)} · Lượt thử:{' '}
                                {oldJob.attempt_count}
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              <StatusBadge
                                label={getJobStateMeta(oldJob.state).label}
                                tone={getJobStateMeta(oldJob.state).tone}
                              />
                              {oldJob.result_mask_version_id && (
                                <Link
                                  to={`/doctor/cases/${id}/viewer?version=${encodeURIComponent(oldJob.result_mask_version_id)}`}
                                  onMouseEnter={() =>
                                    prefetchViewerForMaskVersion(
                                      oldJob.result_mask_version_id,
                                    )
                                  }
                                  onFocus={() =>
                                    prefetchViewerForMaskVersion(
                                      oldJob.result_mask_version_id,
                                    )
                                  }
                                  className={buttonVariants({
                                    variant: 'outline',
                                    size: 'sm',
                                  })}
                                >
                                  Xem kết quả AI
                                </Link>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-sm text-[var(--text-secondary)]">
                  Chưa có tác vụ phân đoạn nào được gửi cho ca này.
                </p>
              )}
            </div>

            <div className="refract-panel flex flex-col gap-3 p-5 sm:p-6">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-lg font-normal text-[var(--color-ink)]">
                  Phiên bản Mask ({data.maskVersions.length})
                </h2>
                <Layers
                  className="size-5 text-[var(--color-muted)]"
                  aria-hidden="true"
                />
              </div>

              {data.maskVersions.length === 0 ? (
                <p className="text-sm text-[var(--color-ink-2)]">
                  Chưa có phiên bản mask nào được lưu. Bạn có thể mở Viewer để tạo mask thủ công hoặc chạy AI khi đủ hai xung.
                </p>
              ) : (
                <ul className="divide-y divide-[var(--color-rule)]">
                  {data.maskVersions.map((ver) => (
                    <li
                      key={ver.id}
                      className="py-3.5 first:pt-0 last:pb-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-sm">
                            Phiên bản v{ver.version_number}
                          </span>
                          <StatusBadge
                            label={ver.source === 'ai' ? 'AI gốc' : 'Chỉnh tay'}
                            tone={ver.source === 'ai' ? 'info' : 'neutral'}
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-[var(--text-secondary)]">
                            {formatDateTimeVN(ver.created_at)}
                          </span>
                          {hasValidVolume && (
                            <Link
                              to={`/doctor/cases/${id}/viewer?version=${encodeURIComponent(ver.id)}`}
                              onMouseEnter={() =>
                                prefetchViewerForMaskVersion(ver.id)
                              }
                              onFocus={() =>
                                prefetchViewerForMaskVersion(ver.id)
                              }
                              className={buttonVariants({
                                variant: 'outline',
                                size: 'sm',
                              })}
                            >
                              Mở v{ver.version_number}
                            </Link>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Sửa ghi chú phiên bản v${ver.version_number}`}
                            onClick={() => {
                              setEditMaskNoteError(null);
                              setEditingMaskNoteVersion(ver);
                            }}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                            Sửa ghi chú
                          </Button>
                          {ver.source === 'manual' && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              aria-label={`Xóa phiên bản v${ver.version_number}`}
                              className="border-[var(--color-danger)]/40 text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10"
                              onClick={() => {
                                setDeleteMaskVersionError(null);
                                setDeletingMaskVersion(ver);
                              }}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              Xóa
                            </Button>
                          )}
                        </div>
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-secondary)]">
                        {ver.source === 'ai'
                          ? `Model: ${ver.model_version_id ?? 'TDA-SegUNet'}`
                          : `Người tạo: ${ver.created_by_name ?? 'Bác sĩ'}`}
                      </p>
                      {ver.note && (
                        <p className="mt-1 text-xs text-[var(--text-secondary)]">
                          {ver.note}
                        </p>
                      )}
                      <div className="mt-2.5 grid grid-cols-1 gap-1.5">
                        {BRATS_TUMOR_LABEL_IDS.map((lblId) => {
                          const spec = BRATS_LABELS[lblId];
                          const mm3 = ver.label_volumes_mm3[String(lblId)] ?? 0;
                          const volumeText = formatVolumeSummary(mm3);
                          return (
                            <div
                              key={lblId}
                              title={`${spec.shortName}: ${volumeText}`}
                              className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-muted)] px-2.5 py-1.5 text-xs"
                            >
                              <span className="flex shrink-0 items-center gap-1.5 font-medium text-[var(--text-primary)]">
                                <span
                                  className="size-3 shrink-0 rounded-sm"
                                  style={{
                                    backgroundColor: spec.hexColor ?? undefined,
                                  }}
                                  aria-hidden="true"
                                />
                                {spec.shortName}:
                              </span>
                              <span className="whitespace-nowrap font-mono tabular-nums text-[var(--text-secondary)]">
                                {volumeText}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          <CaseFormModal
            open={editCaseOpen}
            mode="edit"
            initialCase={data.caseData}
            isSubmitting={isUpdatingCase}
            onClose={() => setEditCaseOpen(false)}
            onEditSubmit={handleUpdateCase}
          />

          <ConfirmDialog
            open={createJobOpen}
            onClose={() => {
              if (!createJobMutation.isPending) setCreateJobOpen(false);
            }}
            onConfirm={handleConfirmCreateJob}
            title="Gửi ca chụp chạy phân đoạn AI?"
            description="Hệ thống sẽ khóa bộ xung MRI hiện tại, thêm một job vào hàng đợi và tạo phiên bản mask mới sau khi worker hoàn tất. Các phiên bản mask đang có sẽ được giữ nguyên."
            confirmLabel={
              hasUncertainJobAttempt
                ? 'Gửi lại (cùng khóa)'
                : 'Gửi vào hàng đợi'
            }
            isSubmitting={createJobMutation.isPending}
          >
            <div className="flex flex-col gap-3">
              {workerOffline && (
                <Alert
                  variant="warning"
                  title="Tác vụ sẽ chờ worker trực tuyến"
                  description="Worker hiện đang ngoại tuyến (quá 90 giây chưa có heartbeat). Tác vụ sẽ được xếp vào hàng đợi (Đang chờ) và tự động chạy khi worker kết nối lại."
                />
              )}
              {jobRequestError && (
                <Alert
                  variant="error"
                  title="Chưa xác nhận được yêu cầu"
                  description={jobRequestError}
                >
                  {jobRequestErrorId && (
                    <span className="sr-only">
                      Mã tham chiếu: {jobRequestErrorId}
                    </span>
                  )}
                </Alert>
              )}
            </div>
          </ConfirmDialog>

          <ConfirmDialog
            open={Boolean(deletingVolume)}
            onClose={() => {
              if (!isDeletingVolume) {
                setDeletingVolume(null);
                setDeleteVolumeError(null);
              }
            }}
            onConfirm={handleConfirmDeleteVolume}
            title="Xóa xung MRI khỏi ca chụp?"
            description={
              deletingVolume
                ? `Xóa xung ${deletingVolume.modality.toUpperCase()} (${deletingVolume.filename ?? deletingVolume.file_id}) khỏi ca chụp này. Bạn có thể tải lên lại tệp khác sau khi xóa.`
                : ''
            }
            confirmLabel="Xóa xung"
            variant="destructive"
            isSubmitting={isDeletingVolume}
          >
            {deleteVolumeError && (
              <Alert
                variant="error"
                title="Không thể xóa xung MRI"
                description={deleteVolumeError.message}
              >
                {deleteVolumeError.requestId && (
                  <span className="sr-only">
                    Mã tham chiếu: {deleteVolumeError.requestId}
                  </span>
                )}
              </Alert>
            )}
          </ConfirmDialog>

          <ConfirmDialog
            open={deleteCaseOpen}
            onClose={() => {
              if (!isDeletingCase) {
                setDeleteCaseOpen(false);
                setDeleteCaseError(null);
              }
            }}
            onConfirm={handleConfirmDeleteCase}
            title="Xóa ca chụp MRI?"
            description="Thao tác này sẽ xóa ca chụp và các tệp MRI đầu vào liên quan. Chỉ có thể xóa ca chụp khi chưa có phiên bản mask phân đoạn. Không thể hoàn tác."
            confirmLabel="Xóa ca chụp"
            variant="destructive"
            isSubmitting={isDeletingCase}
          >
            {deleteCaseError && (
              <Alert
                variant="error"
                title="Không thể xóa ca chụp"
                description={deleteCaseError.message}
              >
                {deleteCaseError.requestId && (
                  <span className="sr-only">
                    Mã tham chiếu: {deleteCaseError.requestId}
                  </span>
                )}
              </Alert>
            )}
          </ConfirmDialog>

          <ConfirmDialog
            open={Boolean(deletingMaskVersion)}
            onClose={() => {
              if (!isDeletingMaskVersion) {
                setDeletingMaskVersion(null);
                setDeleteMaskVersionError(null);
              }
            }}
            onConfirm={handleConfirmDeleteMaskVersion}
            title="Xóa phiên bản mask thủ công?"
            description={
              deletingMaskVersion
                ? `Phiên bản chỉnh tay v${deletingMaskVersion.version_number} sẽ bị xóa khỏi ca chụp và thu hồi dung lượng tệp mask tương ứng. Các phiên bản AI gốc và phiên bản khác vẫn được giữ nguyên.`
                : ''
            }
            confirmLabel="Xóa phiên bản"
            variant="destructive"
            isSubmitting={isDeletingMaskVersion}
          >
            {deleteMaskVersionError && (
              <Alert
                variant="error"
                title="Không thể xóa phiên bản mask"
                description={deleteMaskVersionError.message}
              >
                {deleteMaskVersionError.requestId && (
                  <span className="sr-only">
                    Mã tham chiếu: {deleteMaskVersionError.requestId}
                  </span>
                )}
              </Alert>
            )}
          </ConfirmDialog>

          <EditMaskNoteModal
            open={Boolean(editingMaskNoteVersion)}
            versionNumber={editingMaskNoteVersion?.version_number ?? 1}
            initialNote={editingMaskNoteVersion?.note}
            isSaving={isUpdatingMaskNote}
            error={editMaskNoteError}
            onClose={() => {
              if (!isUpdatingMaskNote) {
                setEditingMaskNoteVersion(null);
                setEditMaskNoteError(null);
              }
            }}
            onConfirmSave={(note) => {
              void handleConfirmEditMaskNote(note);
            }}
          />
        </>
      )}
    </div>
  );
}
