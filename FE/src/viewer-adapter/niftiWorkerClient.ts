import {
  parseNiftiMaskVolume,
  parseNiftiVolume,
  type ParsedNiftiMaskVolume,
  type ParsedNiftiVolume,
} from './niftiCodec';
import type { NiftiWorkerRequest, NiftiWorkerResponse } from './niftiWorker';

const MAX_WORKERS = 2;

interface PendingJob {
  resolve: (value: ParsedNiftiVolume | ParsedNiftiMaskVolume) => void;
  reject: (err: unknown) => void;
  workerSlot: WorkerSlot;
  cleanupAbort: (() => void) | null;
}

interface WorkerSlot {
  worker: Worker;
  inFlight: number;
}

let nextRequestId = 1;
let workerPoolDisabled = false;
const workerPool: WorkerSlot[] = [];
const pendingJobs = new Map<number, PendingJob>();

function createAbortError(): DOMException {
  return new DOMException('Đã hủy giải mã ảnh NIfTI.', 'AbortError');
}

function handleWorkerMessage(
  slot: WorkerSlot,
  event: MessageEvent<NiftiWorkerResponse>,
): void {
  const payload = event.data;
  const job = pendingJobs.get(payload.id);
  if (!job) {
    slot.inFlight = Math.max(0, slot.inFlight - 1);
    return;
  }
  pendingJobs.delete(payload.id);
  slot.inFlight = Math.max(0, slot.inFlight - 1);
  job.cleanupAbort?.();

  if (payload.ok) {
    job.resolve(payload.result);
  } else {
    job.reject(new Error(payload.errorMessage));
  }
}

function handleWorkerError(slot: WorkerSlot): void {
  workerPoolDisabled = true;
  const idx = workerPool.indexOf(slot);
  if (idx >= 0) {
    workerPool.splice(idx, 1);
  }
  try {
    slot.worker.terminate();
  } catch {
    // Ignore terminate errors
  }
  for (const [jobId, job] of pendingJobs.entries()) {
    if (job.workerSlot === slot) {
      pendingJobs.delete(jobId);
      job.cleanupAbort?.();
      job.reject(new Error('Web Worker giải mã NIfTI gặp sự cố.'));
    }
  }
}

function acquireWorkerSlot(): WorkerSlot | null {
  if (workerPoolDisabled || typeof Worker === 'undefined') {
    return null;
  }

  if (workerPool.length < MAX_WORKERS) {
    try {
      const worker = new Worker(new URL('./niftiWorker.ts', import.meta.url), {
        type: 'module',
      });
      const slot: WorkerSlot = { worker, inFlight: 0 };
      worker.onmessage = (event: MessageEvent<NiftiWorkerResponse>) =>
        handleWorkerMessage(slot, event);
      worker.onerror = () => handleWorkerError(slot);
      workerPool.push(slot);
      return slot;
    } catch {
      workerPoolDisabled = true;
      return null;
    }
  }

  let best = workerPool[0]!;
  for (let i = 1; i < workerPool.length; i += 1) {
    if (workerPool[i]!.inFlight < best.inFlight) {
      best = workerPool[i]!;
    }
  }
  return best;
}

function toTransferableBuffer(
  input: ArrayBuffer | Uint8Array,
  allowTransferOriginal: boolean,
): { buffer: ArrayBuffer; transferable: Transferable[] } {
  if (input instanceof ArrayBuffer) {
    if (allowTransferOriginal) {
      return { buffer: input, transferable: [input] };
    }
    const copy = input.slice(0);
    return { buffer: copy, transferable: [copy] };
  }
  const copy = new Uint8Array(input).buffer;
  return { buffer: copy, transferable: [copy] };
}

function dispatchDecode(
  kind: 'mri' | 'mask',
  input: ArrayBuffer | Uint8Array,
  options: { signal?: AbortSignal; transfer?: boolean } = {},
): Promise<ParsedNiftiVolume | ParsedNiftiMaskVolume> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const slot = acquireWorkerSlot();
  if (!slot) {
    return kind === 'mask'
      ? parseNiftiMaskVolume(input)
      : parseNiftiVolume(input);
  }

  const id = nextRequestId;
  nextRequestId += 1;
  const allowTransfer = options.transfer !== false;
  const { buffer, transferable } = toTransferableBuffer(input, allowTransfer);

  return new Promise<ParsedNiftiVolume | ParsedNiftiMaskVolume>(
    (resolve, reject) => {
      const cleanupAbort = options.signal
        ? (() => {
            const onAbort = () => {
              const job = pendingJobs.get(id);
              if (job) {
                pendingJobs.delete(id);
                reject(createAbortError());
              }
            };
            options.signal!.addEventListener('abort', onAbort, { once: true });
            return () => {
              options.signal?.removeEventListener('abort', onAbort);
            };
          })()
        : null;

      pendingJobs.set(id, {
        resolve,
        reject,
        workerSlot: slot,
        cleanupAbort,
      });
      slot.inFlight += 1;

      const req: NiftiWorkerRequest = { id, kind, buffer };
      try {
        slot.worker.postMessage(req, transferable);
      } catch (err) {
        const job = pendingJobs.get(id);
        if (job) {
          pendingJobs.delete(id);
          slot.inFlight = Math.max(0, slot.inFlight - 1);
          job.cleanupAbort?.();
          reject(err);
        }
      }
    },
  );
}

/**
 * Giải mã khối MRI NIfTI ở Web Worker (tự động fallback về main thread nếu không có Worker).
 */
export async function parseNiftiVolumeInWorker(
  input: ArrayBuffer | Uint8Array,
  options: { signal?: AbortSignal; transfer?: boolean } = {},
): Promise<ParsedNiftiVolume> {
  return (await dispatchDecode('mri', input, options)) as ParsedNiftiVolume;
}

/**
 * Giải mã trực tiếp khối mask NIfTI về Uint8Array ở Web Worker (tự fallback về main thread).
 */
export async function parseNiftiMaskVolumeInWorker(
  input: ArrayBuffer | Uint8Array,
  options: { signal?: AbortSignal; transfer?: boolean } = {},
): Promise<ParsedNiftiMaskVolume> {
  return (await dispatchDecode('mask', input, options)) as ParsedNiftiMaskVolume;
}

/**
 * Giải phóng toàn bộ Web Worker đang chạy và hủy tác vụ chờ.
 */
export function terminateNiftiWorkers(): void {
  for (const [id, job] of pendingJobs.entries()) {
    pendingJobs.delete(id);
    job.cleanupAbort?.();
    job.reject(createAbortError());
  }
  while (workerPool.length > 0) {
    const slot = workerPool.pop()!;
    try {
      slot.worker.terminate();
    } catch {
      // Ignore terminate errors
    }
  }
  workerPoolDisabled = false;
}
