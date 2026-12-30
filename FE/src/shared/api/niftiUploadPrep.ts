import { MIN_COMPRESS_BYTES } from './networkConfig';
import type { VolumeModality } from './types';

export interface PreparedNiftiUpload {
  file: File;
  originalBytes: number;
  wireBytes: number;
  compressed: boolean;
  compressionMs: number;
}

export interface BratsFileMatchResult {
  matched: Partial<Record<VolumeModality, File>>;
  segFile: File | null;
  ignoredSegFiles: File[];
  unmatchedFiles: File[];
  suggestedTitle: string | null;
}

export type BenchmarkSlotKind = VolumeModality | 'seg';

export interface FilenameModalityMismatch {
  slot: BenchmarkSlotKind;
  detected: BenchmarkSlotKind;
  fileName: string;
}

export interface DuplicateFileSelection {
  slotA: BenchmarkSlotKind;
  slotB: BenchmarkSlotKind;
  fileName: string;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createAbortError(): DOMException {
  return new DOMException('Đã hủy tải lên.', 'AbortError');
}

export function needsClientGzipCompression(file: File): boolean {
  const lower = file.name.trim().toLowerCase();
  if (!lower.endsWith('.nii') || lower.endsWith('.nii.gz')) {
    return false;
  }
  if (file.size < MIN_COMPRESS_BYTES) {
    return false;
  }
  return typeof CompressionStream !== 'undefined';
}

function readBlobBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Không thể đọc dữ liệu nhị phân của tệp.'));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('Không thể đọc tệp.'));
    };
    reader.readAsArrayBuffer(blob);
  });
}

async function readMagicBytes(file: File): Promise<Uint8Array | null> {
  try {
    const bytes = await readBlobBytes(file.slice(0, 2));
    if (bytes.byteLength < 2) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function streamThroughGzip(
  sourceStream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('gzip');
  const compressedStream = sourceStream.pipeThrough(
    cs as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
  const reader = compressedStream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw createAbortError();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalLength += value.byteLength;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }

  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function prepareNiftiForUpload(
  file: File,
  options: { signal?: AbortSignal } = {},
): Promise<PreparedNiftiUpload> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (!needsClientGzipCompression(file)) {
    return {
      file,
      originalBytes: file.size,
      wireBytes: file.size,
      compressed: false,
      compressionMs: 0,
    };
  }

  const magic = await readMagicBytes(file);
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (magic && magic[0] === 0x1f && magic[1] === 0x8b) {
    return {
      file,
      originalBytes: file.size,
      wireBytes: file.size,
      compressed: false,
      compressionMs: 0,
    };
  }

  const t0 = nowMs();
  try {
    let sourceStream: ReadableStream<Uint8Array>;
    if (typeof file.stream === 'function') {
      sourceStream = file.stream() as unknown as ReadableStream<Uint8Array>;
    } else {
      const rawBytes = await readBlobBytes(file);
      sourceStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(rawBytes);
          controller.close();
        },
      });
    }

    const compressedBytes = await streamThroughGzip(sourceStream, options.signal);
    const compressionMs = Math.max(0, nowMs() - t0);

    if (compressedBytes.byteLength > 0 && compressedBytes.byteLength < file.size) {
      const gzFile = new File([compressedBytes], `${file.name}.gz`, {
        type: 'application/gzip',
        lastModified: file.lastModified,
      });
      return {
        file: gzFile,
        originalBytes: file.size,
        wireBytes: gzFile.size,
        compressed: true,
        compressionMs,
      };
    }
    return {
      file,
      originalBytes: file.size,
      wireBytes: file.size,
      compressed: false,
      compressionMs,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return {
      file,
      originalBytes: file.size,
      wireBytes: file.size,
      compressed: false,
      compressionMs: Math.max(0, nowMs() - t0),
    };
  }
}

function stripNiftiSuffix(filename: string): string {
  const trimmed = filename.trim();
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('.nii.gz')) {
    return trimmed.slice(0, -7);
  }
  if (lower.endsWith('.nii')) {
    return trimmed.slice(0, -4);
  }
  return trimmed;
}

const SEG_RE = /(?:^|[_\-.\s])seg(?:$|[_\-.\s])/i;
const T1CE_RE = /(?:^|[_\-.\s])(?:t1ce|t1c|t1gd|t1[_-]ce)(?:$|[_\-.\s])/i;
const FLAIR_RE = /(?:^|[_\-.\s])(?:flair|t2f)(?:$|[_\-.\s])/i;
const T1_RE = /(?:^|[_\-.\s])(?:t1|t1n)(?:$|[_\-.\s])/i;
const T2_RE = /(?:^|[_\-.\s])(?:t2|t2w)(?:$|[_\-.\s])/i;

const TRAILING_MODALITY_RE =
  /[_\-.\s]+(?:t1ce|t1c|t1gd|t1[_-]ce|flair|t2f|t1n|t2w|t1|t2|seg)$/i;

export function detectBratsModalityFromFilename(
  filename: string,
): VolumeModality | 'seg' | null {
  const stem = stripNiftiSuffix(filename).toLowerCase();
  if (!stem) return null;
  if (SEG_RE.test(stem)) return 'seg';
  if (T1CE_RE.test(stem)) return 't1ce';
  if (FLAIR_RE.test(stem)) return 'flair';
  if (T1_RE.test(stem)) return 't1';
  if (T2_RE.test(stem)) return 't2';
  return null;
}

function deriveSuggestedTitle(filenames: string[]): string | null {
  if (filenames.length === 0) return null;
  const prefixes = filenames
    .map((name) => stripNiftiSuffix(name).replace(TRAILING_MODALITY_RE, '').trim())
    .filter((p) => p.length > 0);
  if (prefixes.length === 0) return null;
  const counts = new Map<string, number>();
  for (const prefix of prefixes) {
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  let best = prefixes[0]!;
  let bestCount = 0;
  for (const [prefix, count] of counts) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best || null;
}

export function matchBratsFiles(
  files: Iterable<File>,
  options: { includeSeg?: boolean } = {},
): BratsFileMatchResult {
  const includeSeg = options.includeSeg ?? false;
  const matched: Partial<Record<VolumeModality, File>> = {};
  let segFile: File | null = null;
  const ignoredSegFiles: File[] = [];
  const unmatchedFiles: File[] = [];
  const recognizedNames: string[] = [];

  for (const file of files) {
    const lower = file.name.trim().toLowerCase();
    if (!lower.endsWith('.nii') && !lower.endsWith('.nii.gz')) {
      unmatchedFiles.push(file);
      continue;
    }
    const kind = detectBratsModalityFromFilename(file.name);
    if (kind === null) {
      unmatchedFiles.push(file);
      continue;
    }
    if (kind === 'seg') {
      if (includeSeg && segFile === null) {
        segFile = file;
        recognizedNames.push(file.name);
      } else {
        ignoredSegFiles.push(file);
      }
      continue;
    }
    if (matched[kind] === undefined) {
      matched[kind] = file;
      recognizedNames.push(file.name);
    } else {
      unmatchedFiles.push(file);
    }
  }

  return {
    matched,
    segFile,
    ignoredSegFiles,
    unmatchedFiles,
    suggestedTitle: deriveSuggestedTitle(recognizedNames),
  };
}

const ORDERED_BENCHMARK_SLOTS: readonly BenchmarkSlotKind[] = [
  'flair',
  't1ce',
  't1',
  't2',
  'seg',
];

export function formatModalityLabel(kind: BenchmarkSlotKind): string {
  switch (kind) {
    case 'flair':
      return 'FLAIR';
    case 't1ce':
      return 'T1ce';
    case 't1':
      return 'T1';
    case 't2':
      return 'T2';
    case 'seg':
      return 'nhãn chuẩn (_seg)';
  }
}

export function detectFilenameModalityMismatch(
  filename: string,
  target: BenchmarkSlotKind,
): FilenameModalityMismatch | null {
  const detected = detectBratsModalityFromFilename(filename);
  if (detected === null || detected === target) {
    return null;
  }
  return {
    slot: target,
    detected,
    fileName: filename,
  };
}

function isSameSelectedFile(a: File, b: File): boolean {
  if (a === b) return true;
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

export function findDuplicateSelectedFiles(
  entries: Partial<Record<BenchmarkSlotKind, File | null>>,
): DuplicateFileSelection[] {
  const duplicates: DuplicateFileSelection[] = [];
  for (let i = 0; i < ORDERED_BENCHMARK_SLOTS.length; i += 1) {
    const slotA = ORDERED_BENCHMARK_SLOTS[i]!;
    const fileA = entries[slotA];
    if (!fileA) continue;
    for (let j = i + 1; j < ORDERED_BENCHMARK_SLOTS.length; j += 1) {
      const slotB = ORDERED_BENCHMARK_SLOTS[j]!;
      const fileB = entries[slotB];
      if (!fileB) continue;
      if (isSameSelectedFile(fileA, fileB)) {
        duplicates.push({
          slotA,
          slotB,
          fileName: fileA.name,
        });
      }
    }
  }
  return duplicates;
}

export function planBenchmarkSlotReassignment(
  current: Record<BenchmarkSlotKind, File | null>,
): Record<BenchmarkSlotKind, File | null> | null {
  const next: Record<BenchmarkSlotKind, File | null> = {
    flair: null,
    t1ce: null,
    t1: null,
    t2: null,
    seg: null,
  };

  for (const slot of ORDERED_BENCHMARK_SLOTS) {
    const file = current[slot];
    if (!file) continue;
    const target = detectBratsModalityFromFilename(file.name) ?? slot;
    if (next[target] !== null) {
      return null;
    }
    next[target] = file;
  }

  return next;
}
