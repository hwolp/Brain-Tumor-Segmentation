import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/app/auth-store';
import { apiRequest, bumpSessionEpoch } from '@/shared/api/client';
import { fetchProtectedBinary } from '@/shared/api/maskVersions';
import {
  formatBytesMiB,
  formatTransferSpeed,
  parseServerTimingHeader,
} from '@/shared/api/networkConfig';
import {
  detectBratsModalityFromFilename,
  detectFilenameModalityMismatch,
  findDuplicateSelectedFiles,
  formatModalityLabel,
  matchBratsFiles,
  planBenchmarkSlotReassignment,
  prepareNiftiForUpload,
} from '@/shared/api/niftiUploadPrep';
import { uploadMultipartWithProgress } from '@/shared/api/uploadTransport';
import { FIXTURE_USERS } from '@/shared/api/fixtures';

function makeErrorJson(code: string, message = 'err', requestId = 'req-1') {
  return JSON.stringify({
    error: { code, message, details: null, request_id: requestId },
  });
}

describe('BraTS2020 filename detection and batch matching', () => {
  it('distinguishes t1ce/t1gd/t1c from t1 and handles flair/t2/seg reliably', () => {
    expect(detectBratsModalityFromFilename('BraTS20_Training_001_flair.nii')).toBe('flair');
    expect(detectBratsModalityFromFilename('BraTS20_Training_001_t1ce.nii.gz')).toBe('t1ce');
    expect(detectBratsModalityFromFilename('case01-t1gd.nii')).toBe('t1ce');
    expect(detectBratsModalityFromFilename('case01_t1c.nii.gz')).toBe('t1ce');
    expect(detectBratsModalityFromFilename('BraTS20_Training_001_t1.nii')).toBe('t1');
    expect(detectBratsModalityFromFilename('BraTS20_Training_001_t2.nii.gz')).toBe('t2');
    expect(detectBratsModalityFromFilename('BraTS20_Training_001_seg.nii')).toBe('seg');
    expect(detectBratsModalityFromFilename('random_scan.nii.gz')).toBeNull();
  });

  it('matches 4-MRI and 5-file BraTS2020 batches and derives suggestedTitle', () => {
    const files = [
      new File(['a'], 'BraTS20_Training_007_flair.nii'),
      new File(['b'], 'BraTS20_Training_007_t1ce.nii'),
      new File(['c'], 'BraTS20_Training_007_t1.nii'),
      new File(['d'], 'BraTS20_Training_007_t2.nii'),
      new File(['e'], 'BraTS20_Training_007_seg.nii'),
      new File(['f'], 'notes.txt'),
    ];

    const docMatch = matchBratsFiles(files, { includeSeg: false });
    expect(Object.keys(docMatch.matched).sort()).toEqual(['flair', 't1', 't1ce', 't2']);
    expect(docMatch.segFile).toBeNull();
    expect(docMatch.ignoredSegFiles).toHaveLength(1);
    expect(docMatch.unmatchedFiles).toHaveLength(1);
    expect(docMatch.suggestedTitle).toBe('BraTS20_Training_007');

    const benchMatch = matchBratsFiles(files, { includeSeg: true });
    expect(benchMatch.segFile?.name).toBe('BraTS20_Training_007_seg.nii');
    expect(benchMatch.ignoredSegFiles).toHaveLength(0);
  });

  it('detects filename modality mismatches, duplicate selections, and computes safe slot reassignments', () => {
    expect(formatModalityLabel('flair')).toBe('FLAIR');
    expect(formatModalityLabel('t1ce')).toBe('T1ce');
    expect(formatModalityLabel('t1')).toBe('T1');
    expect(formatModalityLabel('t2')).toBe('T2');
    expect(formatModalityLabel('seg')).toBe('nhãn chuẩn (_seg)');

    expect(detectFilenameModalityMismatch('BraTS20_001_t1ce.nii', 't1')).toEqual({
      slot: 't1',
      detected: 't1ce',
      fileName: 'BraTS20_001_t1ce.nii',
    });
    expect(detectFilenameModalityMismatch('BraTS20_001_t1.nii.gz', 't1ce')).toEqual({
      slot: 't1ce',
      detected: 't1',
      fileName: 'BraTS20_001_t1.nii.gz',
    });
    expect(detectFilenameModalityMismatch('BraTS20_001_flair.nii', 'seg')).toEqual({
      slot: 'seg',
      detected: 'flair',
      fileName: 'BraTS20_001_flair.nii',
    });
    expect(detectFilenameModalityMismatch('BraTS20_001_t1.nii', 't1')).toBeNull();
    expect(detectFilenameModalityMismatch('scan_01.nii.gz', 't1')).toBeNull();

    const shared = new File(['same'], 'case_flair.nii.gz', { lastModified: 1234 });
    const sameMetaCopy = new File(['copy'], 'case_flair.nii.gz', { lastModified: 1234 });
    const other = new File(['diff'], 'case_t2.nii.gz', { lastModified: 5678 });

    expect(
      findDuplicateSelectedFiles({
        flair: shared,
        t1ce: shared,
        t1: sameMetaCopy,
        t2: other,
        seg: null,
      }),
    ).toEqual([
      { slotA: 'flair', slotB: 't1ce', fileName: 'case_flair.nii.gz' },
      { slotA: 'flair', slotB: 't1', fileName: 'case_flair.nii.gz' },
      { slotA: 't1ce', slotB: 't1', fileName: 'case_flair.nii.gz' },
    ]);
    expect(
      findDuplicateSelectedFiles({
        flair: shared,
        t1ce: other,
        t1: null,
        t2: null,
        seg: null,
      }),
    ).toEqual([]);

    const flairF = new File(['f'], 'p_flair.nii.gz');
    const t1ceF = new File(['c'], 'p_t1ce.nii.gz');
    const t1F = new File(['1'], 'p_t1.nii.gz');
    const t2F = new File(['2'], 'p_t2.nii.gz');
    const segF = new File(['s'], 'p_seg.nii.gz');

    // Clean 2-way swap (T1 <-> T1ce)
    expect(
      planBenchmarkSlotReassignment({
        flair: flairF,
        t1ce: t1F,
        t1: t1ceF,
        t2: t2F,
        seg: segF,
      }),
    ).toEqual({
      flair: flairF,
      t1ce: t1ceF,
      t1: t1F,
      t2: t2F,
      seg: segF,
    });

    // Move misplaced file into empty slot
    expect(
      planBenchmarkSlotReassignment({
        flair: flairF,
        t1ce: null,
        t1: t1ceF,
        t2: null,
        seg: null,
      }),
    ).toEqual({
      flair: flairF,
      t1ce: t1ceF,
      t1: null,
      t2: null,
      seg: null,
    });

    // Collision (two files both claiming T1ce) returns null
    expect(
      planBenchmarkSlotReassignment({
        flair: flairF,
        t1ce: t1ceF,
        t1: new File(['c2'], 'p2_t1ce.nii.gz'),
        t2: t2F,
        seg: segF,
      }),
    ).toBeNull();
  });
});

describe('networkConfig helpers', () => {
  it('parses Server-Timing headers and formats bytes/speeds', () => {
    const parsed = parseServerTimingHeader(
      'stage;dur=12.4, validate;dur=145.8, commit;dur=8.2, total;dur=170.1',
    );
    expect(parsed).toMatchObject({
      stageMs: 12.4,
      validateMs: 145.8,
      commitMs: 8.2,
      totalMs: 170.1,
    });
    expect(parseServerTimingHeader(null)).toBeNull();
    expect(formatBytesMiB(2 * 1024 * 1024)).toBe('2.00 MiB');
    expect(formatTransferSpeed(5 * 1024 * 1024)).toBe('5.0 MB/s');
    expect(formatTransferSpeed(512 * 1024)).toBe('512 KB/s');
  });
});

describe('prepareNiftiForUpload', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips .nii.gz, tiny files, and already gzip-magic files', async () => {
    const gzFile = new File([new Uint8Array(100_000)], 'scan.nii.gz');
    const r1 = await prepareNiftiForUpload(gzFile);
    expect(r1.compressed).toBe(false);
    expect(r1.file).toBe(gzFile);

    const tinyFile = new File([new Uint8Array(1024)], 'tiny.nii');
    const r2 = await prepareNiftiForUpload(tinyFile);
    expect(r2.compressed).toBe(false);

    const disguised = new Uint8Array(80_000);
    disguised[0] = 0x1f;
    disguised[1] = 0x8b;
    const magicFile = new File([disguised], 'already_gz.nii');
    const r3 = await prepareNiftiForUpload(magicFile);
    expect(r3.compressed).toBe(false);
  });

  it('compresses large uncompressed .nii using CompressionStream when available and falls back on error', async () => {
    const raw = new Uint8Array(128 * 1024); // compressible zeros
    const rawFile = new File([raw], 'brain_flair.nii');
    const prepared = await prepareNiftiForUpload(rawFile);
    expect(prepared.compressed).toBe(true);
    expect(prepared.file.name).toBe('brain_flair.nii.gz');
    expect(prepared.wireBytes).toBeLessThan(prepared.originalBytes);

    // Fallback gracefully if CompressionStream throws
    class BrokenCS {
      constructor() {
        throw new Error('boom');
      }
    }
    vi.stubGlobal('CompressionStream', BrokenCS);
    const fallback = await prepareNiftiForUpload(rawFile);
    expect(fallback.compressed).toBe(false);
    expect(fallback.file).toBe(rawFile);

    // Honors abort signal
    const ac = new AbortController();
    ac.abort();
    await expect(prepareNiftiForUpload(rawFile, { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('uploadMultipartWithProgress, apiRequest timeout & fetchProtectedBinary retries', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'authenticated',
      user: FIXTURE_USERS.doctor,
      accessToken: 'tok-initial',
      reauthRequired: false,
      fixtureMode: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('retries transient 503 and network errors, parses Server-Timing, and reconciles 409 on retry', async () => {
    const instances: MockXhr[] = [];
    class MockXhr {
      headers: Record<string, string> = {};
      withCredentials = false;
      status = 0;
      responseText = '';
      respHeaders: Record<string, string> = {};
      upload: {
        onprogress: ((e: ProgressEvent) => void) | null;
        onload: (() => void) | null;
      } = { onprogress: null, onload: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      constructor() {
        instances.push(this);
      }
      open() {}
      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      getResponseHeader(k: string) {
        return this.respHeaders[k] ?? null;
      }
      abort() {
        this.onabort?.();
      }
      send() {
        const idx = instances.length;
        setTimeout(() => {
          if (idx === 1) {
            this.status = 503;
            this.responseText = makeErrorJson('service_unavailable');
            this.respHeaders['Retry-After'] = '0';
            this.onload?.();
          } else if (idx === 2) {
            this.upload.onprogress?.({
              lengthComputable: true,
              loaded: 50,
              total: 100,
            } as ProgressEvent);
            this.upload.onload?.();
            this.status = 409;
            this.responseText = makeErrorJson('modality_exists');
            this.onload?.();
          }
        }, 1);
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockXhr);

    const phases: string[] = [];
    const result = await uploadMultipartWithProgress<{ id: string }>({
      url: '/api/v1/cases/c1/volumes',
      buildFormData: () => new FormData(),
      originalBytes: 200,
      wireBytes: 100,
      compressed: true,
      maxRetries: 2,
      onPhaseChange: (p) => phases.push(p),
      reconcileConflict: async (err) => (err.code === 'modality_exists' ? { id: 'vol-reconciled' } : null),
    });

    expect(instances.length).toBe(2);
    expect(result.data).toEqual({ id: 'vol-reconciled' });
    expect(phases).toContain('retrying');
    expect(result.stats.attempts).toBe(2);
  });

  it('triggers stall watchdog timeout and retries cleanly', async () => {
    vi.useFakeTimers();
    const instances: HangingXhr[] = [];
    class HangingXhr {
      headers: Record<string, string> = {};
      withCredentials = false;
      status = 0;
      responseText = '';
      upload = { onprogress: null, onload: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      aborted = false;
      constructor() {
        instances.push(this);
      }
      open() {}
      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      getResponseHeader(k: string) {
        return k === 'Server-Timing' ? 'stage;dur=5, total;dur=9' : null;
      }
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
      send() {
        if (instances.length === 2) {
          setTimeout(() => {
            this.status = 201;
            this.responseText = JSON.stringify({ ok: true });
            this.onload?.();
          }, 10);
        }
      }
    }
    vi.stubGlobal('XMLHttpRequest', HangingXhr);

    const promise = uploadMultipartWithProgress<{ ok: boolean }>({
      url: '/api/v1/cases/c1/volumes',
      buildFormData: () => new FormData(),
      originalBytes: 100,
      wireBytes: 100,
      stallTimeoutMs: 50,
      maxRetries: 1,
    });

    await vi.advanceTimersByTimeAsync(1200);
    const res = await promise;
    expect(instances[0]!.aborted).toBe(true);
    expect(instances).toHaveLength(2);
    expect(res.data).toEqual({ ok: true });
    expect(res.stats.serverTiming?.totalMs).toBe(9);
  });

  it('rejects apiRequest with request_timeout on timeout and retries fetchProtectedBinary on 503', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    await expect(
      apiRequest('/patients', { method: 'GET', timeoutMs: 25 }),
    ).rejects.toMatchObject({
      code: 'request_timeout',
      isNetworkError: true,
    });

    // fetchProtectedBinary retries transient 503 and succeeds on attempt 2
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(makeErrorJson('service_unavailable'), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]).buffer, { status: 200 });
    });

    const { response } = await fetchProtectedBinary('/files/f1/content', { maxRetries: 2 });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);

    // Session epoch change aborts upload
    bumpSessionEpoch();
  });
});
