import { getSessionEpoch } from '@/shared/api/client';
import { isAbortError } from '@/shared/api/errors';
import { registerSessionCleanupHook } from '@/shared/api/queryClient';
import type { ParsedNiftiMaskVolume, ParsedNiftiVolume } from './niftiCodec';

export const MAX_MRI_CACHE_ENTRIES = 4;
export const MAX_MASK_CACHE_ENTRIES = 4;

export interface VolumeCacheKeyParams {
  userId?: string | null;
  caseId: string;
  fileId: string;
  sha256?: string | null;
}

interface InFlightEntry<T> {
  epoch: number;
  controller: AbortController;
  consumers: number;
  promise: Promise<T>;
}

const mriCache = new Map<string, ParsedNiftiVolume>();
const maskCache = new Map<string, ParsedNiftiMaskVolume>();
const inFlightMri = new Map<string, InFlightEntry<ParsedNiftiVolume>>();
const inFlightMask = new Map<string, InFlightEntry<ParsedNiftiMaskVolume>>();

let cachedEpoch = getSessionEpoch();

function buildCacheKey(
  epoch: number,
  kind: 'mri' | 'mask',
  params: VolumeCacheKeyParams,
): string {
  return `${epoch}:${params.userId ?? 'anon'}:${kind}:${params.caseId}:${params.fileId}:${params.sha256 ?? ''}`;
}

function syncEpoch(): number {
  const currentEpoch = getSessionEpoch();
  if (currentEpoch !== cachedEpoch) {
    clearVolumeMemoryCache();
    cachedEpoch = currentEpoch;
  }
  return currentEpoch;
}

function touchLru<T>(cache: Map<string, T>, key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setLru<T>(
  cache: Map<string, T>,
  maxEntries: number,
  key: string,
  value: T,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function createAbortError(): DOMException {
  return new DOMException('Yêu cầu nạp dữ liệu ảnh đã bị hủy.', 'AbortError');
}

function awaitWithConsumerAbort<T>(
  key: string,
  inFlightMap: Map<string, InFlightEntry<T>>,
  entry: InFlightEntry<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    entry.consumers = Math.max(0, entry.consumers - 1);
    if (entry.consumers === 0) {
      if (inFlightMap.get(key) === entry) {
        inFlightMap.delete(key);
      }
      entry.controller.abort();
    }
    return Promise.reject(createAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.consumers = Math.max(0, entry.consumers - 1);
      if (entry.consumers === 0) {
        if (inFlightMap.get(key) === entry) {
          inFlightMap.delete(key);
        }
        entry.controller.abort();
      }
      reject(createAbortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (value) => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry.consumers = Math.max(0, entry.consumers - 1);
        resolve(value);
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry.consumers = Math.max(0, entry.consumers - 1);
        reject(err);
      },
    );
  });
}

function getOrLoadTypedVolume<T>(
  kind: 'mri' | 'mask',
  cache: Map<string, T>,
  maxEntries: number,
  inFlightMap: Map<string, InFlightEntry<T>>,
  keyParams: VolumeCacheKeyParams,
  loader: (signal: AbortSignal) => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const startEpoch = syncEpoch();
  const key = buildCacheKey(startEpoch, kind, keyParams);
  const hit = touchLru(cache, key);
  if (hit !== null) {
    return Promise.resolve(hit);
  }

  let entry = inFlightMap.get(key);
  if (!entry) {
    const controller = new AbortController();
    const rawPromise = loader(controller.signal).then(
      (result) => {
        if (inFlightMap.get(key) === entry) {
          inFlightMap.delete(key);
        }
        if (getSessionEpoch() === startEpoch && !controller.signal.aborted) {
          setLru(cache, maxEntries, key, result);
        }
        return result;
      },
      (err) => {
        if (inFlightMap.get(key) === entry) {
          inFlightMap.delete(key);
        }
        if (controller.signal.aborted && !isAbortError(err)) {
          throw createAbortError();
        }
        throw err;
      },
    );
    entry = {
      epoch: startEpoch,
      controller,
      consumers: 0,
      promise: rawPromise,
    };
    inFlightMap.set(key, entry);
  }

  entry.consumers += 1;
  return awaitWithConsumerAbort(key, inFlightMap, entry, options.signal);
}

/**
 * Truy xuất nhanh khối MRI đã giải mã trong RAM LRU cache (nếu có và cùng phiên đăng nhập).
 */
export function getCachedMriVolume(
  keyParams: VolumeCacheKeyParams,
): ParsedNiftiVolume | null {
  const epoch = syncEpoch();
  return touchLru(mriCache, buildCacheKey(epoch, 'mri', keyParams));
}

/**
 * Truy xuất nhanh khối mask đã giải mã trong RAM LRU cache (nếu có và cùng phiên đăng nhập).
 */
export function getCachedMaskVolume(
  keyParams: VolumeCacheKeyParams,
): ParsedNiftiMaskVolume | null {
  const epoch = syncEpoch();
  return touchLru(maskCache, buildCacheKey(epoch, 'mask', keyParams));
}

/**
 * Nạp khối MRI có gộp request đang chạy (dedup) và lưu LRU theo phiên.
 */
export function getOrLoadMriVolume(
  keyParams: VolumeCacheKeyParams,
  loader: (signal: AbortSignal) => Promise<ParsedNiftiVolume>,
  options: { signal?: AbortSignal } = {},
): Promise<ParsedNiftiVolume> {
  return getOrLoadTypedVolume(
    'mri',
    mriCache,
    MAX_MRI_CACHE_ENTRIES,
    inFlightMri,
    keyParams,
    loader,
    options,
  );
}

/**
 * Nạp khối mask có gộp request đang chạy (dedup) và lưu LRU theo phiên.
 */
export function getOrLoadMaskVolume(
  keyParams: VolumeCacheKeyParams,
  loader: (signal: AbortSignal) => Promise<ParsedNiftiMaskVolume>,
  options: { signal?: AbortSignal } = {},
): Promise<ParsedNiftiMaskVolume> {
  return getOrLoadTypedVolume(
    'mask',
    maskCache,
    MAX_MASK_CACHE_ENTRIES,
    inFlightMask,
    keyParams,
    loader,
    options,
  );
}

/**
 * Xóa sạch toàn bộ MRI/Mask cache trong RAM và hủy các lượt nạp đang chờ.
 */
export function clearVolumeMemoryCache(): void {
  mriCache.clear();
  maskCache.clear();
  for (const entry of inFlightMri.values()) {
    entry.controller.abort();
  }
  inFlightMri.clear();
  for (const entry of inFlightMask.values()) {
    entry.controller.abort();
  }
  inFlightMask.clear();
  cachedEpoch = getSessionEpoch();
}

export function getVolumeMemoryCacheStats(): {
  mriEntries: number;
  maskEntries: number;
  inFlightMri: number;
  inFlightMask: number;
} {
  syncEpoch();
  return {
    mriEntries: mriCache.size,
    maskEntries: maskCache.size,
    inFlightMri: inFlightMri.size,
    inFlightMask: inFlightMask.size,
  };
}

registerSessionCleanupHook(clearVolumeMemoryCache);
