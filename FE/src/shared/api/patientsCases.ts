import {
  API_BASE_URL,
  apiRequest,
  getSessionEpoch,
} from './client';
import { normalizeErrorCode } from './errors';
import type {
  UploadPhase,
  UploadProgressInfo,
  UploadTransferStats,
} from './networkConfig';
import {
  needsClientGzipCompression,
  prepareNiftiForUpload,
} from './niftiUploadPrep';
import { uploadMultipartWithProgress } from './uploadTransport';
import {
  fixtureCreateCase,
  fixtureCreatePatient,
  fixtureDeleteCase,
  fixtureDeleteCaseVolume,
  fixtureDeletePatient,
  fixtureUpdateCase,
  fixtureUpdatePatient,
  fixtureUploadCaseVolume,
} from './fixtures';
import type {
  CaseCreateRequest,
  CaseDto,
  CaseUpdateRequest,
  DeletionStatusOut,
  PatientCreateRequest,
  PatientDto,
  PatientUpdateRequest,
  VolumeDto,
  VolumeModality,
} from './types';

export const PATIENT_CODE_MAX_LENGTH = 50;
export const PATIENT_NAME_MAX_LENGTH = 150;
export const PATIENT_MIN_BIRTH_YEAR = 1900;
export const CASE_NOTES_MAX_LENGTH = 5000;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

export function generateIdempotencyKey(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function createPatient(
  payload: PatientCreateRequest,
  options: { fixtureMode?: boolean } = {},
): Promise<PatientDto> {
  if (options.fixtureMode) {
    return fixtureCreatePatient(payload);
  }
  return apiRequest<PatientDto>('/patients', {
    method: 'POST',
    body: {
      patient_code: payload.patient_code,
      full_name: payload.full_name,
      birth_year: payload.birth_year,
      sex: payload.sex,
    },
  });
}

export async function updatePatient(
  patientId: string,
  payload: PatientUpdateRequest,
  options: { fixtureMode?: boolean } = {},
): Promise<PatientDto> {
  if (options.fixtureMode) {
    return fixtureUpdatePatient(patientId, payload);
  }
  return apiRequest<PatientDto>(`/patients/${encodeURIComponent(patientId)}`, {
    method: 'PATCH',
    body: { ...payload },
  });
}

export async function deletePatient(
  patientId: string,
  options: { fixtureMode?: boolean } = {},
): Promise<DeletionStatusOut> {
  if (options.fixtureMode) {
    return fixtureDeletePatient(patientId);
  }
  const result = await apiRequest<DeletionStatusOut | undefined>(
    `/patients/${encodeURIComponent(patientId)}`,
    {
      method: 'DELETE',
    },
  );
  return (
    result ?? {
      resource_type: 'patient',
      resource_id: patientId,
      status: 'deleted',
      files_cleaned: 0,
      message: 'Đã xóa hồ sơ bệnh nhân.',
    }
  );
}

export async function createCase(
  patientId: string,
  payload: CaseCreateRequest,
  idempotencyKey: string,
  options: { fixtureMode?: boolean } = {},
): Promise<CaseDto> {
  if (options.fixtureMode) {
    return fixtureCreateCase(patientId, payload, idempotencyKey);
  }
  return apiRequest<CaseDto>(
    `/patients/${encodeURIComponent(patientId)}/cases`,
    {
      method: 'POST',
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
      body: {
        study_date: payload.study_date,
        notes: payload.notes ?? null,
      },
    },
  );
}

export async function updateCase(
  caseId: string,
  payload: CaseUpdateRequest,
  options: { fixtureMode?: boolean } = {},
): Promise<CaseDto> {
  if (options.fixtureMode) {
    return fixtureUpdateCase(caseId, payload);
  }
  return apiRequest<CaseDto>(`/cases/${encodeURIComponent(caseId)}`, {
    method: 'PATCH',
    body: { ...payload },
  });
}

export async function deleteCase(
  caseId: string,
  options: { fixtureMode?: boolean } = {},
): Promise<DeletionStatusOut> {
  if (options.fixtureMode) {
    return fixtureDeleteCase(caseId);
  }
  const result = await apiRequest<DeletionStatusOut | undefined>(
    `/cases/${encodeURIComponent(caseId)}`,
    {
      method: 'DELETE',
    },
  );
  return (
    result ?? {
      resource_type: 'case',
      resource_id: caseId,
      status: 'deleted',
      files_cleaned: 0,
      message: 'Đã xóa ca chụp.',
    }
  );
}

export interface UploadCaseVolumeOptions {
  onProgress?: (loaded: number, total: number, info?: UploadProgressInfo) => void;
  onValidatingPhase?: () => void;
  onPhaseChange?: (phase: UploadPhase, info?: Partial<UploadProgressInfo>) => void;
  onTransferStats?: (stats: UploadTransferStats) => void;
  maxRetries?: number;
  skipCompression?: boolean;
  signal?: AbortSignal;
  fixtureMode?: boolean;
}

export function uploadCaseVolume(
  caseId: string,
  modality: VolumeModality,
  file: File,
  options: UploadCaseVolumeOptions = {},
): Promise<VolumeDto> {
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException('Đã hủy tải lên.', 'AbortError'));
  }

  const requestEpoch = getSessionEpoch();
  const createSessionChangedAbortError = () =>
    new DOMException(
      'Phiên làm việc đã thay đổi trong lúc tải tệp lên.',
      'AbortError',
    );

  if (options.fixtureMode) {
    options.onProgress?.(file.size, file.size);
    options.onValidatingPhase?.();
    return Promise.resolve(fixtureUploadCaseVolume(caseId, modality, file)).then((res) => {
      if (requestEpoch !== getSessionEpoch()) {
        throw createSessionChangedAbortError();
      }
      return res;
    });
  }

  const url = `${API_BASE_URL}/cases/${encodeURIComponent(caseId)}/volumes`;

  const reconcileModalityExists = async (
    apiError: { code: string },
  ): Promise<VolumeDto | null> => {
    if (normalizeErrorCode(apiError.code) !== 'modality_exists') {
      return null;
    }
    const existing = await apiRequest<VolumeDto[]>(url, {
      method: 'GET',
      signal: options.signal,
    });
    return existing.find((vol) => vol.modality === modality) ?? null;
  };

  const startPreparedUpload = (
    preparedFile: File,
    originalBytes: number,
    wireBytes: number,
    compressed: boolean,
    compressionMs: number,
  ): Promise<VolumeDto> => {
    return uploadMultipartWithProgress<VolumeDto>({
      url,
      buildFormData: () => {
        const formData = new FormData();
        formData.append('modality', modality);
        formData.append('file', preparedFile);
        return formData;
      },
      originalBytes,
      wireBytes,
      compressed,
      compressionMs,
      signal: options.signal,
      maxRetries: options.maxRetries,
      onProgress: (loaded, total, info) => {
        options.onProgress?.(loaded, total, info);
      },
      onValidatingPhase: options.onValidatingPhase,
      onPhaseChange: options.onPhaseChange,
      reconcileConflict: reconcileModalityExists,
    }).then(({ data, stats }) => {
      options.onTransferStats?.(stats);
      return data;
    });
  };

  // Preserve synchronous XHR creation/send when compression is not needed.
  if (options.skipCompression || !needsClientGzipCompression(file)) {
    return startPreparedUpload(file, file.size, file.size, false, 0);
  }

  options.onPhaseChange?.('compressing', {
    originalBytes: file.size,
    wireBytes: file.size,
    loadedBytes: 0,
    totalBytes: file.size,
    progressPercent: 0,
  });

  return prepareNiftiForUpload(file, { signal: options.signal }).then((prep) => {
    if (requestEpoch !== getSessionEpoch()) {
      throw createSessionChangedAbortError();
    }
    if (options.signal?.aborted) {
      throw new DOMException('Đã hủy tải lên.', 'AbortError');
    }
    options.onPhaseChange?.('uploading', {
      originalBytes: prep.originalBytes,
      wireBytes: prep.wireBytes,
      compressed: prep.compressed,
      compressionMs: prep.compressionMs,
      loadedBytes: 0,
      totalBytes: prep.wireBytes,
      progressPercent: 0,
    });
    return startPreparedUpload(
      prep.file,
      prep.originalBytes,
      prep.wireBytes,
      prep.compressed,
      prep.compressionMs,
    );
  });
}

export async function deleteCaseVolume(
  caseId: string,
  volumeId: string,
  options: { fixtureMode?: boolean } = {},
): Promise<DeletionStatusOut> {
  if (options.fixtureMode) {
    return fixtureDeleteCaseVolume(caseId, volumeId);
  }
  const result = await apiRequest<DeletionStatusOut | undefined>(
    `/cases/${encodeURIComponent(caseId)}/volumes/${encodeURIComponent(volumeId)}`,
    {
      method: 'DELETE',
    },
  );
  return (
    result ?? {
      resource_type: 'volume',
      resource_id: volumeId,
      status: 'deleted',
      files_cleaned: 0,
      message: 'Đã xóa xung MRI.',
    }
  );
}
