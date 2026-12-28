import {
  ensureFreshAccessToken,
  getAccessToken,
  getSessionEpoch,
  isNonRefreshable401Code,
  notifyAuthFailureFromError,
} from './client';
import { ApiClientError, isAbortError, parseErrorEnvelope } from './errors';
import {
  UPLOAD_MAX_RETRIES,
  UPLOAD_STALL_TIMEOUT_MS,
  UPLOAD_TOTAL_TIMEOUT_MS,
  computeRetryDelayMs,
  isRetryableHttpStatus,
  parseServerTimingHeader,
  sleepWithAbort,
  type UploadPhase,
  type UploadProgressInfo,
  type UploadTransferStats,
} from './networkConfig';

export interface UploadMultipartOptions<T> {
  url: string;
  buildFormData: () => FormData;
  originalBytes: number;
  wireBytes: number;
  compressed?: boolean;
  compressionMs?: number;
  signal?: AbortSignal;
  initialToken?: string | null;
  maxRetries?: number;
  stallTimeoutMs?: number;
  totalTimeoutMs?: number;
  onProgress?: (loaded: number, total: number, info: UploadProgressInfo) => void;
  onValidatingPhase?: () => void;
  onPhaseChange?: (phase: UploadPhase, info?: Partial<UploadProgressInfo>) => void;
  reconcileConflict?: (error: ApiClientError) => Promise<T | null>;
}

export interface UploadMultipartResult<T> {
  data: T;
  stats: UploadTransferStats;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createAbortError(message = 'Đã hủy tải lên.'): DOMException {
  return new DOMException(message, 'AbortError');
}

function createSessionChangedAbortError(): DOMException {
  return new DOMException(
    'Phiên làm việc đã thay đổi trong lúc tải tệp lên.',
    'AbortError',
  );
}

async function handleUploadAuthFailure(
  apiError: ApiClientError,
  usedToken: string | null,
): Promise<{ handled: boolean; nextToken: string | null }> {
  if (apiError.status !== 401 && apiError.status !== 403) {
    return { handled: false, nextToken: null };
  }
  const handled = await notifyAuthFailureFromError(apiError);
  if (handled) {
    return { handled: true, nextToken: null };
  }
  if (apiError.status === 401 && !isNonRefreshable401Code(apiError.code)) {
    const nextToken = await ensureFreshAccessToken(usedToken);
    return { handled: false, nextToken };
  }
  return { handled: false, nextToken: null };
}

export function uploadMultipartWithProgress<T>(
  options: UploadMultipartOptions<T>,
): Promise<UploadMultipartResult<T>> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const requestEpoch = getSessionEpoch();
  const maxRetries = Math.max(0, options.maxRetries ?? UPLOAD_MAX_RETRIES);
  const maxAttempts = maxRetries + 1;
  const stallTimeoutMs = options.stallTimeoutMs ?? UPLOAD_STALL_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? UPLOAD_TOTAL_TIMEOUT_MS;
  const compressed = options.compressed ?? false;
  const compressionMs = options.compressionMs ?? 0;
  const startedAtMs = nowMs();

  const finishSuccess = (
    data: T,
    rawServerTiming: string | null,
    attemptNum: number,
    uploadMs: number,
  ): UploadMultipartResult<T> => {
    const totalMs = Math.max(0, nowMs() - startedAtMs);
    const avgSpeed = uploadMs > 0 ? (options.wireBytes / uploadMs) * 1000 : 0;
    return {
      data,
      stats: {
        originalBytes: options.originalBytes,
        wireBytes: options.wireBytes,
        compressed,
        compressionMs,
        uploadMs,
        totalMs,
        averageBytesPerSec: avgSpeed,
        attempts: attemptNum,
        serverTiming: parseServerTimingHeader(rawServerTiming),
      },
    };
  };

  const runAttemptXhr = (
    token: string | null,
    attemptIndex: number,
  ): Promise<{
    data?: T;
    rawServerTiming: string | null;
    uploadMs: number;
    error?: ApiClientError;
    failureReason?: 'abort' | 'session' | 'error';
  }> => {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      let enteredValidating = false;
      let failureOverride: ApiClientError | null = null;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let totalTimer: ReturnType<typeof setTimeout> | null = null;

      const attemptStartMs = nowMs();
      let uploadCompletedAtMs: number | null = null;
      let lastTickMs = attemptStartMs;
      let lastTickBytes = 0;
      let ewmaSpeed = 0;

      const clearTimers = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
        if (totalTimer !== null) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
      };

      const cleanupAbort = () => {
        options.signal?.removeEventListener('abort', handleAbortSignal);
      };

      const finish = (result: {
        data?: T;
        rawServerTiming: string | null;
        uploadMs: number;
        error?: ApiClientError;
        failureReason?: 'abort' | 'session' | 'error';
      }) => {
        if (settled) return;
        settled = true;
        clearTimers();
        cleanupAbort();
        resolve(result);
      };

      const resetStallWatchdog = () => {
        if (enteredValidating || stallTimeoutMs <= 0) return;
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
        }
        stallTimer = setTimeout(() => {
          failureOverride = new ApiClientError({
            status: 0,
            code: 'upload_stalled',
            isNetworkError: true,
          });
          xhr.abort();
        }, stallTimeoutMs);
      };

      const handleAbortSignal = () => {
        if (!settled) {
          xhr.abort();
        }
      };

      options.signal?.addEventListener('abort', handleAbortSignal, { once: true });

      if (totalTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          failureOverride = new ApiClientError({
            status: 0,
            code: 'request_timeout',
            isNetworkError: true,
          });
          xhr.abort();
        }, totalTimeoutMs);
      }

      xhr.open('POST', options.url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');
      if (token) {
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (event: ProgressEvent) => {
          if (requestEpoch !== getSessionEpoch()) {
            return;
          }
          const total =
            event.lengthComputable && event.total > 0
              ? event.total
              : options.wireBytes;
          const loaded = Math.min(event.loaded, total);
          const now = nowMs();
          const dtSec = (now - lastTickMs) / 1000;
          if (dtSec > 0.05 && loaded >= lastTickBytes) {
            const instSpeed = (loaded - lastTickBytes) / dtSec;
            ewmaSpeed = ewmaSpeed > 0 ? ewmaSpeed * 0.7 + instSpeed * 0.3 : instSpeed;
            lastTickMs = now;
            lastTickBytes = loaded;
          }
          const remaining = Math.max(0, total - loaded);
          const etaSeconds = ewmaSpeed > 0 ? remaining / ewmaSpeed : null;
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;

          if (total > 0 && loaded >= total) {
            enteredValidating = true;
            if (stallTimer !== null) {
              clearTimeout(stallTimer);
              stallTimer = null;
            }
            if (uploadCompletedAtMs === null) {
              uploadCompletedAtMs = now;
            }
            options.onProgress?.(loaded, total, {
              loadedBytes: loaded,
              totalBytes: total,
              progressPercent: 100,
              phase: 'validating',
              originalBytes: options.originalBytes,
              wireBytes: options.wireBytes,
              compressed,
              compressionMs,
              speedBytesPerSec: ewmaSpeed,
              etaSeconds: 0,
              attempt: attemptIndex + 1,
              maxAttempts,
            });
            options.onValidatingPhase?.();
            options.onPhaseChange?.('validating', {
              loadedBytes: loaded,
              totalBytes: total,
              progressPercent: 100,
            });
          } else {
            resetStallWatchdog();
            options.onProgress?.(loaded, total, {
              loadedBytes: loaded,
              totalBytes: total,
              progressPercent: pct,
              phase: 'uploading',
              originalBytes: options.originalBytes,
              wireBytes: options.wireBytes,
              compressed,
              compressionMs,
              speedBytesPerSec: ewmaSpeed,
              etaSeconds,
              attempt: attemptIndex + 1,
              maxAttempts,
            });
          }
        };

        xhr.upload.onload = () => {
          if (requestEpoch !== getSessionEpoch()) {
            return;
          }
          enteredValidating = true;
          if (stallTimer !== null) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
          if (uploadCompletedAtMs === null) {
            uploadCompletedAtMs = nowMs();
          }
          options.onProgress?.(options.wireBytes, options.wireBytes, {
            loadedBytes: options.wireBytes,
            totalBytes: options.wireBytes,
            progressPercent: 100,
            phase: 'validating',
            originalBytes: options.originalBytes,
            wireBytes: options.wireBytes,
            compressed,
            compressionMs,
            speedBytesPerSec: ewmaSpeed,
            etaSeconds: 0,
            attempt: attemptIndex + 1,
            maxAttempts,
          });
          options.onValidatingPhase?.();
          options.onPhaseChange?.('validating', {
            loadedBytes: options.wireBytes,
            totalBytes: options.wireBytes,
            progressPercent: 100,
          });
        };
      }

      xhr.onabort = () => {
        if (failureOverride !== null) {
          finish({
            rawServerTiming: null,
            uploadMs: Math.max(0, (uploadCompletedAtMs ?? nowMs()) - attemptStartMs),
            error: failureOverride,
            failureReason: 'error',
          });
          return;
        }
        finish({
          rawServerTiming: null,
          uploadMs: 0,
          failureReason: 'abort',
        });
      };

      xhr.onerror = () => {
        if (requestEpoch !== getSessionEpoch()) {
          finish({
            rawServerTiming: null,
            uploadMs: 0,
            failureReason: 'session',
          });
          return;
        }
        finish({
          rawServerTiming: null,
          uploadMs: Math.max(0, (uploadCompletedAtMs ?? nowMs()) - attemptStartMs),
          error: new ApiClientError({
            status: 0,
            code: 'network_error',
            isNetworkError: true,
          }),
          failureReason: 'error',
        });
      };

      xhr.onload = () => {
        if (requestEpoch !== getSessionEpoch()) {
          finish({
            rawServerTiming: null,
            uploadMs: 0,
            failureReason: 'session',
          });
          return;
        }
        const uploadMs = Math.max(0, (uploadCompletedAtMs ?? nowMs()) - attemptStartMs);
        const headerRequestId = xhr.getResponseHeader('X-Request-ID');
        const retryAfterHeader = xhr.getResponseHeader('Retry-After');
        const rawServerTiming = xhr.getResponseHeader('Server-Timing');

        let parsedBody: unknown = null;
        if (xhr.responseText) {
          try {
            parsedBody = JSON.parse(xhr.responseText);
          } catch {
            parsedBody = null;
          }
        }

        if (xhr.status >= 200 && xhr.status < 300) {
          finish({
            data: parsedBody as T,
            rawServerTiming,
            uploadMs,
          });
          return;
        }

        finish({
          rawServerTiming,
          uploadMs,
          error: parseErrorEnvelope(
            parsedBody,
            xhr.status,
            headerRequestId,
            retryAfterHeader,
          ),
          failureReason: 'error',
        });
      };

      resetStallWatchdog();
      xhr.send(options.buildFormData());
    });
  };

  const runAttemptFetch = async (
    token: string | null,
  ): Promise<{
    data?: T;
    rawServerTiming: string | null;
    uploadMs: number;
    error?: ApiClientError;
    failureReason?: 'abort' | 'session' | 'error';
  }> => {
    const attemptStartMs = nowMs();
    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer =
      totalTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, totalTimeoutMs)
        : null;

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const response = await fetch(options.url, {
        method: 'POST',
        headers,
        body: options.buildFormData(),
        credentials: 'include',
        signal: controller.signal,
      });
      if (requestEpoch !== getSessionEpoch()) {
        return { rawServerTiming: null, uploadMs: 0, failureReason: 'session' };
      }
      const uploadMs = Math.max(0, nowMs() - attemptStartMs);
      options.onProgress?.(options.wireBytes, options.wireBytes, {
        loadedBytes: options.wireBytes,
        totalBytes: options.wireBytes,
        progressPercent: 100,
        phase: 'validating',
        originalBytes: options.originalBytes,
        wireBytes: options.wireBytes,
        compressed,
        compressionMs,
      });
      options.onValidatingPhase?.();
      options.onPhaseChange?.('validating');

      const text = await response.text();
      if (requestEpoch !== getSessionEpoch()) {
        return { rawServerTiming: null, uploadMs: 0, failureReason: 'session' };
      }
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      const rawServerTiming = response.headers.get('Server-Timing');
      if (response.ok) {
        return { data: parsed as T, rawServerTiming, uploadMs };
      }
      return {
        rawServerTiming,
        uploadMs,
        error: parseErrorEnvelope(
          parsed,
          response.status,
          response.headers.get('X-Request-ID'),
          response.headers.get('Retry-After'),
        ),
        failureReason: 'error',
      };
    } catch (error) {
      if (timedOut) {
        return {
          rawServerTiming: null,
          uploadMs: Math.max(0, nowMs() - attemptStartMs),
          error: new ApiClientError({
            status: 0,
            code: 'request_timeout',
            isNetworkError: true,
          }),
          failureReason: 'error',
        };
      }
      if (isAbortError(error)) {
        return { rawServerTiming: null, uploadMs: 0, failureReason: 'abort' };
      }
      return {
        rawServerTiming: null,
        uploadMs: Math.max(0, nowMs() - attemptStartMs),
        error: new ApiClientError({
          status: 0,
          code: 'network_error',
          isNetworkError: true,
        }),
        failureReason: 'error',
      };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  };

  const executeLoop = (
    token: string | null,
    attemptIndex: number,
    hasRetriedAuth: boolean,
  ): Promise<UploadMultipartResult<T>> => {
    const attemptPromise =
      typeof XMLHttpRequest !== 'undefined'
        ? runAttemptXhr(token, attemptIndex)
        : runAttemptFetch(token);

    return attemptPromise.then(async (res) => {
      if (res.failureReason === 'abort') {
        throw createAbortError();
      }
      if (res.failureReason === 'session' || requestEpoch !== getSessionEpoch()) {
        throw createSessionChangedAbortError();
      }
      if (!res.error) {
        return finishSuccess(res.data as T, res.rawServerTiming, attemptIndex + 1, res.uploadMs);
      }

      const apiError = res.error;

      if (apiError.status === 401 || apiError.status === 403) {
        try {
          const authOutcome = await handleUploadAuthFailure(apiError, token);
          if (requestEpoch !== getSessionEpoch() && getAccessToken() !== null) {
            throw createSessionChangedAbortError();
          }
          if (
            !authOutcome.handled &&
            apiError.status === 401 &&
            !hasRetriedAuth &&
            authOutcome.nextToken
          ) {
            return executeLoop(authOutcome.nextToken, attemptIndex, true);
          }
        } catch (authErr) {
          if (isAbortError(authErr)) {
            throw authErr;
          }
          // Preserve original upload error if refresh auxiliary check threw.
        }
        if (requestEpoch !== getSessionEpoch() && getAccessToken() !== null) {
          throw createSessionChangedAbortError();
        }
        throw apiError;
      }

      if (
        attemptIndex > 0 &&
        apiError.status === 409 &&
        options.reconcileConflict
      ) {
        try {
          const reconciled = await options.reconcileConflict(apiError);
          if (requestEpoch !== getSessionEpoch()) {
            throw createSessionChangedAbortError();
          }
          if (reconciled !== null) {
            return finishSuccess(
              reconciled,
              res.rawServerTiming,
              attemptIndex + 1,
              res.uploadMs,
            );
          }
        } catch {
          // Fall through to throw original apiError
        }
      }

      const shouldRetry =
        (apiError.isNetworkError || isRetryableHttpStatus(apiError.status)) &&
        attemptIndex < maxRetries &&
        !options.signal?.aborted;

      if (shouldRetry) {
        const delayMs = computeRetryDelayMs(attemptIndex, apiError.retryAfterSeconds);
        options.onPhaseChange?.('retrying', {
          attempt: attemptIndex + 2,
          maxAttempts,
        });
        await sleepWithAbort(delayMs, options.signal);
        if (requestEpoch !== getSessionEpoch()) {
          throw createSessionChangedAbortError();
        }
        return executeLoop(getAccessToken() ?? token, attemptIndex + 1, hasRetriedAuth);
      }

      throw apiError;
    });
  };

  const initialToken =
    options.initialToken !== undefined ? options.initialToken : getAccessToken();

  // Keep attempt #1 synchronous whenever a token is already available.
  if (initialToken !== null) {
    return executeLoop(initialToken, 0, false);
  }

  return ensureFreshAccessToken(null).then((refreshedToken) => {
    if (requestEpoch !== getSessionEpoch()) {
      throw createSessionChangedAbortError();
    }
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    return executeLoop(refreshedToken, 0, false);
  });
}
