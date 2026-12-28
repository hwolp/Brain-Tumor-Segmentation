export const DEFAULT_API_TIMEOUT_MS = 30_000;
export const BINARY_DOWNLOAD_TIMEOUT_MS = 120_000;
export const UPLOAD_TOTAL_TIMEOUT_MS = 180_000;
export const UPLOAD_STALL_TIMEOUT_MS = 45_000;
export const BINARY_DOWNLOAD_MAX_RETRIES = 2;
export const UPLOAD_MAX_RETRIES = 2;
export const MAX_CONCURRENT_VOLUME_UPLOADS = 4;
export const MIN_COMPRESS_BYTES = 64 * 1024;

export type UploadPhase = 'compressing' | 'uploading' | 'validating' | 'retrying';

export interface ServerTimingMetrics {
  stageMs?: number;
  validateMs?: number;
  gtMaskMs?: number;
  commitMs?: number;
  totalMs?: number;
  rawHeader: string;
}

export interface UploadTransferStats {
  originalBytes: number;
  wireBytes: number;
  compressed: boolean;
  compressionMs: number;
  uploadMs: number;
  totalMs: number;
  averageBytesPerSec: number;
  attempts: number;
  serverTiming: ServerTimingMetrics | null;
}

export interface UploadProgressInfo {
  loadedBytes: number;
  totalBytes: number;
  progressPercent: number;
  phase: UploadPhase;
  originalBytes?: number;
  wireBytes?: number;
  compressed?: boolean;
  compressionMs?: number;
  speedBytesPerSec?: number;
  etaSeconds?: number | null;
  attempt?: number;
  maxAttempts?: number;
}

const RETRYABLE_HTTP_STATUSES = new Set([0, 408, 429, 502, 503, 504]);

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function computeRetryDelayMs(
  attemptIndex: number,
  retryAfterSeconds?: number | null,
): number {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    return Math.min(15_000, Math.round(retryAfterSeconds * 1000));
  }
  const base = Math.min(8_000, 500 * 2 ** Math.max(0, attemptIndex));
  const jitter = Math.floor(Math.random() * Math.min(250, Math.max(50, base * 0.25)));
  return Math.min(8_000, base + jitter);
}

export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Yêu cầu đã được hủy.', 'AbortError'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Yêu cầu đã được hủy.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseServerTimingHeader(
  headerValue: string | null,
): ServerTimingMetrics | null {
  if (!headerValue || !headerValue.trim()) {
    return null;
  }
  const result: ServerTimingMetrics = { rawHeader: headerValue.trim() };
  let matched = false;
  for (const part of headerValue.split(',')) {
    const segments = part.split(';').map((s) => s.trim());
    const metricName = segments[0]?.toLowerCase();
    if (!metricName) continue;
    let dur: number | undefined;
    for (const seg of segments.slice(1)) {
      const m = /^dur\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(seg);
      if (m && m[1]) {
        const parsed = Number.parseFloat(m[1]);
        if (Number.isFinite(parsed)) {
          dur = parsed;
        }
      }
    }
    if (dur === undefined) continue;
    if (metricName === 'stage') {
      result.stageMs = dur;
      matched = true;
    } else if (metricName === 'validate') {
      result.validateMs = dur;
      matched = true;
    } else if (metricName === 'gt_mask') {
      result.gtMaskMs = dur;
      matched = true;
    } else if (metricName === 'commit') {
      result.commitMs = dur;
      matched = true;
    } else if (metricName === 'total') {
      result.totalMs = dur;
      matched = true;
    }
  }
  return matched ? result : null;
}

export function formatBytesMiB(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(safe / (1024 * 1024)).toFixed(safe >= 10 * 1024 * 1024 ? 1 : 2)} MiB`;
}

export function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '—';
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}
