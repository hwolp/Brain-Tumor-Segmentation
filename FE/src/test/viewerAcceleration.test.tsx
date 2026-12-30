import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/app/auth-store';
import { ViewerWorkspacePage } from '@/features/viewer/ViewerWorkspacePage';
import { bumpSessionEpoch } from '@/shared/api/client';
import { FIXTURE_USERS } from '@/shared/api/fixtures';
import { clearSessionCache } from '@/shared/api/queryClient';
import { ToastProvider } from '@/shared/ui';
import {
  clearVolumeMemoryCache,
  getCachedMaskVolume,
  getCachedMriVolume,
  getOrLoadMaskVolume,
  getOrLoadMriVolume,
  getVolumeMemoryCacheStats,
  gzipCompress,
  MAX_MRI_CACHE_ENTRIES,
  parseNiftiMaskVolume,
  parseNiftiMaskVolumeInWorker,
  parseNiftiVolume,
  parseNiftiVolumeInWorker,
  terminateNiftiWorkers,
  useViewerStore,
  type ParsedNiftiVolume,
  type VolumeGeometry,
} from '@/viewer-adapter';

function buildCustomNifti(options: {
  shape: [number, number, number];
  datatype: 2 | 4 | 16 | 64;
  values: ArrayLike<number>;
  littleEndian?: boolean;
  sclSlope?: number;
  sclInter?: number;
}): Uint8Array {
  const [nx, ny, nz] = options.shape;
  const totalVoxels = nx * ny * nz;
  const littleEndian = options.littleEndian ?? true;
  const bytesPerVoxel =
    options.datatype === 2 ? 1 : options.datatype === 4 ? 2 : options.datatype === 64 ? 8 : 4;
  const voxOffset = 352;
  const buf = new Uint8Array(voxOffset + totalVoxels * bytesPerVoxel);
  const view = new DataView(buf.buffer);

  view.setInt32(0, 348, littleEndian);
  view.setInt16(40, 3, littleEndian);
  view.setInt16(42, nx, littleEndian);
  view.setInt16(44, ny, littleEndian);
  view.setInt16(46, nz, littleEndian);
  view.setInt16(70, options.datatype, littleEndian);
  view.setInt16(72, bytesPerVoxel * 8, littleEndian);
  view.setFloat32(76, 1, littleEndian);
  view.setFloat32(80, 1, littleEndian);
  view.setFloat32(84, 1, littleEndian);
  view.setFloat32(88, 1, littleEndian);
  view.setFloat32(108, voxOffset, littleEndian);
  view.setFloat32(112, options.sclSlope ?? 1, littleEndian);
  view.setFloat32(116, options.sclInter ?? 0, littleEndian);
  buf[123] = 2; // mm
  view.setInt16(252, 0, littleEndian);
  view.setInt16(254, 1, littleEndian);

  // Identity sform affine
  view.setFloat32(280, 1, littleEndian);
  view.setFloat32(300, 1, littleEndian);
  view.setFloat32(320, 1, littleEndian);

  for (let i = 0; i < totalVoxels; i += 1) {
    const pos = voxOffset + i * bytesPerVoxel;
    const val = options.values[i] ?? 0;
    if (options.datatype === 2) {
      view.setUint8(pos, val);
    } else if (options.datatype === 4) {
      view.setInt16(pos, val, littleEndian);
    } else if (options.datatype === 16) {
      view.setFloat32(pos, val, littleEndian);
    } else {
      view.setFloat64(pos, val, littleEndian);
    }
  }
  return buf;
}

function makeFakeParsedMri(tag: number): ParsedNiftiVolume {
  return {
    shape: [2, 2, 2],
    spacingMm: [1, 1, 1],
    affine: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
    datatype: 4,
    bitpix: 16,
    sclSlope: 1,
    sclInter: 0,
    qformCode: 0,
    sformCode: 1,
    data: new Float32Array([tag, 0, 0, 0, 0, 0, 0, 0]),
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('P0/P1 NIfTI fast-path codec, Web Worker pool, LRU cache, and progressive Viewer', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'authenticated',
      user: FIXTURE_USERS.doctor,
      accessToken: 'doc-token',
      bootstrapError: null,
      fixtureMode: false,
    });
    useViewerStore.getState().resetViewerState();
    clearVolumeMemoryCache();
  });

  afterEach(() => {
    terminateNiftiWorkers();
    clearVolumeMemoryCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('decodes DT_UINT8, DT_INT16, DT_FLOAT32, DT_FLOAT64 via TypedArray fast-path, handles scaling & big-endian fallback, and rejects NaN', async () => {
    const shape: [number, number, number] = [2, 2, 2];

    const u8 = buildCustomNifti({
      shape,
      datatype: 2,
      values: [0, 1, 2, 4, 10, 20, 30, 40],
    });
    const parsedU8 = await parseNiftiVolume(u8);
    expect(Array.from(parsedU8.data)).toEqual([0, 1, 2, 4, 10, 20, 30, 40]);

    const i16Scaled = buildCustomNifti({
      shape,
      datatype: 4,
      values: [-10, 0, 10, 20, 30, 40, 50, 60],
      sclSlope: 2.5,
      sclInter: -10,
    });
    const parsedI16 = await parseNiftiVolume(i16Scaled);
    expect(Array.from(parsedI16.data)).toEqual([-35, -10, 15, 40, 65, 90, 115, 140]);

    const f32 = buildCustomNifti({
      shape,
      datatype: 16,
      values: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5],
    });
    const parsedF32 = await parseNiftiVolume(f32);
    expect(Array.from(parsedF32.data)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5]);

    const f64Scaled = buildCustomNifti({
      shape,
      datatype: 64,
      values: [2, 4, 6, 8, 10, 12, 14, 16],
      sclSlope: 0.5,
      sclInter: 1,
    });
    const parsedF64 = await parseNiftiVolume(f64Scaled);
    expect(Array.from(parsedF64.data)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);

    const bigEndianI16 = buildCustomNifti({
      shape,
      datatype: 4,
      littleEndian: false,
      values: [100, -200, 300, 400, 500, 600, 700, 800],
    });
    const parsedBe = await parseNiftiVolume(bigEndianI16);
    expect(Array.from(parsedBe.data)).toEqual([100, -200, 300, 400, 500, 600, 700, 800]);

    const nanF32 = buildCustomNifti({
      shape,
      datatype: 16,
      values: [1, 2, Number.NaN, 4, 5, 6, 7, 8],
    });
    await expect(parseNiftiVolume(nanF32)).rejects.toThrow(
      /NaN hoặc Infinity/i,
    );
  });

  it('decodes BraTS mask directly to Uint8Array without intermediate Float32Array and rejects invalid labels', async () => {
    const shape: [number, number, number] = [2, 2, 2];

    const u8Mask = buildCustomNifti({
      shape,
      datatype: 2,
      values: [0, 1, 2, 4, 0, 1, 2, 4],
    });
    const parsedU8 = await parseNiftiMaskVolume(u8Mask);
    expect(parsedU8.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(parsedU8.data)).toEqual([0, 1, 2, 4, 0, 1, 2, 4]);

    const i16Mask = buildCustomNifti({
      shape,
      datatype: 4,
      values: [4, 2, 1, 0, 0, 1, 2, 4],
    });
    const parsedI16 = await parseNiftiMaskVolume(i16Mask);
    expect(parsedI16.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(parsedI16.data)).toEqual([4, 2, 1, 0, 0, 1, 2, 4]);

    const badMask = buildCustomNifti({
      shape,
      datatype: 2,
      values: [0, 1, 3, 4, 0, 0, 0, 0],
    });
    await expect(parseNiftiMaskVolume(badMask)).rejects.toThrow(
      /Giá trị voxel mask không hợp lệ/i,
    );
  });

  it('decodes full BraTS2020 (240x240x155) int16 MRI and uint8 mask cleanly under 500ms', async () => {
    const shape: [number, number, number] = [240, 240, 155];
    const totalVoxels = 240 * 240 * 155;

    const mriVals = new Int16Array(totalVoxels);
    mriVals[0] = 320;
    mriVals[totalVoxels - 1] = 890;
    const rawMri = buildCustomNifti({ shape, datatype: 4, values: mriVals });

    const maskVals = new Uint8Array(totalVoxels);
    maskVals[100] = 2;
    maskVals[totalVoxels - 2] = 4;
    const rawMask = buildCustomNifti({ shape, datatype: 2, values: maskVals });

    const tMriStart = performance.now();
    const parsedMri = await parseNiftiVolume(rawMri);
    const mriMs = performance.now() - tMriStart;

    const tMaskStart = performance.now();
    const parsedMask = await parseNiftiMaskVolume(rawMask);
    const maskMs = performance.now() - tMaskStart;

    expect(parsedMri.shape).toEqual(shape);
    expect(parsedMri.data).toBeInstanceOf(Float32Array);
    expect(parsedMri.data[0]).toBe(320);
    expect(parsedMri.data[totalVoxels - 1]).toBe(890);

    expect(parsedMask.shape).toEqual(shape);
    expect(parsedMask.data).toBeInstanceOf(Uint8Array);
    expect(parsedMask.data[100]).toBe(2);
    expect(parsedMask.data[totalVoxels - 2]).toBe(4);

    expect(mriMs).toBeLessThan(500);
    expect(maskMs).toBeLessThan(500);
  });

  it('uses Transferable ArrayBuffers in Worker when available and falls back safely when Worker is absent', async () => {
    const shape: [number, number, number] = [2, 2, 2];
    const rawMri = buildCustomNifti({
      shape,
      datatype: 4,
      values: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    const rawMask = buildCustomNifti({
      shape,
      datatype: 2,
      values: [0, 1, 2, 4, 0, 1, 2, 4],
    });

    // Fallback when Worker is undefined (JSDOM default)
    const fallbackMri = await parseNiftiVolumeInWorker(rawMri.slice().buffer);
    const fallbackMask = await parseNiftiMaskVolumeInWorker(rawMask.slice().buffer);
    expect(Array.from(fallbackMri.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fallbackMask.data).toBeInstanceOf(Uint8Array);

    // Mock Worker verifying Transferable buffer handoff & AbortSignal handling
    const postCalls: Array<{ transferLen: number; kind: string }> = [];

    class MockDecodeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;

      postMessage(
        data: { id: number; kind: 'mri' | 'mask'; buffer: ArrayBuffer },
        transfer?: Transferable[],
      ) {
        postCalls.push({
          transferLen: transfer?.length ?? 0,
          kind: data.kind,
        });
        queueMicrotask(() => {
          void (async () => {
            const parsed =
              data.kind === 'mask'
                ? await parseNiftiMaskVolume(data.buffer)
                : await parseNiftiVolume(data.buffer);
            this.onmessage?.({
              data: { id: data.id, ok: true, result: parsed },
            } as MessageEvent);
          })();
        });
      }

      terminate() {}
    }

    vi.stubGlobal('Worker', MockDecodeWorker);

    const bufMri = rawMri.slice().buffer;
    const workerRes = await parseNiftiVolumeInWorker(bufMri);
    expect(postCalls[0]).toEqual({ transferLen: 1, kind: 'mri' });
    expect(Array.from(workerRes.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      parseNiftiMaskVolumeInWorker(rawMask.slice().buffer, {
        signal: abortCtrl.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('enforces session-scoped LRU eviction, in-flight deduplication with consumer ref-counting, and logout purge', async () => {
    // 1. LRU eviction at capacity MAX_MRI_CACHE_ENTRIES (4)
    for (let i = 1; i <= MAX_MRI_CACHE_ENTRIES; i += 1) {
      await getOrLoadMriVolume(
        { userId: 'u1', caseId: 'c1', fileId: `f-${i}`, sha256: `s-${i}` },
        async () => makeFakeParsedMri(i),
      );
    }
    // Hit f-1 so f-2 becomes least-recently-used
    expect(
      getCachedMriVolume({ userId: 'u1', caseId: 'c1', fileId: 'f-1', sha256: 's-1' })?.data[0],
    ).toBe(1);
    // Insert f-5 -> evicts f-2, keeps f-1
    await getOrLoadMriVolume(
      { userId: 'u1', caseId: 'c1', fileId: 'f-5', sha256: 's-5' },
      async () => makeFakeParsedMri(5),
    );
    expect(
      getCachedMriVolume({ userId: 'u1', caseId: 'c1', fileId: 'f-1', sha256: 's-1' }),
    ).not.toBeNull();
    expect(
      getCachedMriVolume({ userId: 'u1', caseId: 'c1', fileId: 'f-2', sha256: 's-2' }),
    ).toBeNull();

    // 2. Concurrent in-flight dedup: 2 consumers share 1 loader; aborting consumer 1 keeps consumer 2 alive
    let loaderCalls = 0;
    let underlyingAborted = false;
    const gate = deferred<ParsedNiftiVolume>();

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const loader = (sig: AbortSignal) => {
      loaderCalls += 1;
      sig.addEventListener('abort', () => {
        underlyingAborted = true;
      });
      return gate.promise;
    };

    const keyShared = { userId: 'u1', caseId: 'c2', fileId: 'f-shared', sha256: 'sh' };
    const pA = getOrLoadMriVolume(keyShared, loader, { signal: ctrlA.signal });
    const pB = getOrLoadMriVolume(keyShared, loader, { signal: ctrlB.signal });
    expect(loaderCalls).toBe(1);

    ctrlA.abort();
    await expect(pA).rejects.toMatchObject({ name: 'AbortError' });
    expect(underlyingAborted).toBe(false);

    gate.resolve(makeFakeParsedMri(99));
    expect((await pB).data[0]).toBe(99);

    // Aborting sole active consumer aborts underlying request
    const ctrlSolo = new AbortController();
    let soloAborted = false;
    const neverEnding = deferred<ParsedNiftiVolume>();
    const pSolo = getOrLoadMriVolume(
      { userId: 'u1', caseId: 'c3', fileId: 'f-solo', sha256: 'ss' },
      (sig) => {
        sig.addEventListener('abort', () => {
          soloAborted = true;
        });
        return neverEnding.promise;
      },
      { signal: ctrlSolo.signal },
    );
    ctrlSolo.abort();
    await expect(pSolo).rejects.toMatchObject({ name: 'AbortError' });
    expect(soloAborted).toBe(true);

    // 3. Mask cache + purge via clearSessionCache() and bumpSessionEpoch()
    await getOrLoadMaskVolume(
      { userId: 'u1', caseId: 'c1', fileId: 'm-1', sha256: 'ms-1' },
      async () => ({
        shape: [2, 2, 2],
        spacingMm: [1, 1, 1],
        affine: [
          [1, 0, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0],
          [0, 0, 0, 1],
        ],
        datatype: 2,
        bitpix: 8,
        sclSlope: 1,
        sclInter: 0,
        qformCode: 0,
        sformCode: 1,
        data: new Uint8Array([0, 1, 2, 4, 0, 0, 0, 0]),
      }),
    );
    expect(getVolumeMemoryCacheStats().maskEntries).toBe(1);
    expect(
      getCachedMaskVolume({ userId: 'u1', caseId: 'c1', fileId: 'm-1', sha256: 'ms-1' })?.data[3],
    ).toBe(4);

    await clearSessionCache();
    expect(
      getCachedMaskVolume({ userId: 'u1', caseId: 'c1', fileId: 'm-1', sha256: 'ms-1' }),
    ).toBeNull();
    expect(getVolumeMemoryCacheStats()).toEqual({
      mriEntries: 0,
      maskEntries: 0,
      inFlightMri: 0,
      inFlightMask: 0,
    });

    await getOrLoadMriVolume(
      { userId: 'u1', caseId: 'c1', fileId: 'f-after', sha256: 's-after' },
      async () => makeFakeParsedMri(7),
    );
    bumpSessionEpoch();
    expect(
      getCachedMriVolume({ userId: 'u1', caseId: 'c1', fileId: 'f-after', sha256: 's-after' }),
    ).toBeNull();
  });

  it('fetches MRI and Mask in parallel, renders MRI slices before Mask finishes, and hits RAM cache on reopen until logout', async () => {
    const caseId = 'case-accel-live-1';
    const geometry: VolumeGeometry = {
      shape: [4, 4, 2],
      spacingMm: [1, 1, 1],
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    };

    const mriVoxels = new Int16Array(4 * 4 * 2).fill(180);
    const maskVoxels = new Uint8Array(4 * 4 * 2);
    maskVoxels[0] = 2;

    const mriGz = await gzipCompress(
      buildCustomNifti({ shape: geometry.shape, datatype: 4, values: mriVoxels }),
    );
    const maskGz = await gzipCompress(
      buildCustomNifti({ shape: geometry.shape, datatype: 2, values: maskVoxels }),
    );

    const putImageDataSpy = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          createImageData: (w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          }),
          putImageData: putImageDataSpy,
          save: vi.fn(),
          restore: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          stroke: vi.fn(),
          strokeStyle: '',
          lineWidth: 1,
        }) as unknown as CanvasRenderingContext2D,
    );

    let mriFetchCount = 0;
    let maskFetchCount = 0;
    let useImmediate = false;
    const mriGate = deferred<Response>();
    const maskGate = deferred<Response>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      const path = new URL(url, 'http://localhost').pathname;

      if (path.endsWith(`/cases/${caseId}`)) {
        return jsonResp({
          id: caseId,
          patient_id: 'pat-1',
          study_date: '2026-06-01',
          notes: null,
          reference_volume_id: 'vol-flair',
          readiness: 'ready',
          latest_mask_version_id: 'ver-1',
          created_at: '2026-06-01T00:00:00Z',
          updated_at: '2026-06-01T00:00:00Z',
        });
      }
      if (path.endsWith(`/cases/${caseId}/volumes`)) {
        return jsonResp([
          {
            id: 'vol-flair',
            case_id: caseId,
            modality: 'flair',
            file_id: 'file-flair-accel',
            validation_status: 'valid',
            shape: geometry.shape,
            spacing_mm: geometry.spacingMm,
            affine: geometry.affine,
            orientation: 'RAS',
            size_bytes: mriGz.byteLength,
            sha256: 'sha-flair-accel',
          },
        ]);
      }
      if (path.endsWith(`/cases/${caseId}/jobs`)) {
        return jsonResp({ items: [], total: 0, page: 1, page_size: 20 });
      }
      if (path.endsWith(`/cases/${caseId}/mask-versions`)) {
        return jsonResp({
          items: [
            {
              id: 'ver-1',
              case_id: caseId,
              version_number: 1,
              source: 'ai',
              base_version_id: null,
              reference_volume_id: 'vol-flair',
              file_id: 'file-mask-accel',
              created_by: FIXTURE_USERS.doctor.id,
              created_at: '2026-06-01T00:00:00Z',
              note: null,
              label_voxel_counts: { '1': 0, '2': 1, '4': 0 },
              label_volumes_mm3: { '1': 0, '2': 1, '4': 0 },
              sha256: 'sha-mask-accel',
            },
          ],
          total: 1,
          page: 1,
          page_size: 100,
        });
      }
      if (path.endsWith('/files/file-flair-accel/content')) {
        mriFetchCount += 1;
        return useImmediate
          ? new Response(mriGz.slice().buffer, { status: 200 })
          : mriGate.promise;
      }
      if (path.endsWith('/files/file-mask-accel/content')) {
        maskFetchCount += 1;
        return useImmediate
          ? new Response(maskGz.slice().buffer, { status: 200 })
          : maskGate.promise;
      }
      if (/\/mask-versions\/[^/]+\/metadata$/.test(path)) {
        return jsonResp({ error: { code: 'not_found' } }, 404);
      }
      return jsonResp({}, 404);
    });

    const mountViewer = () => {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      return render(
        <QueryClientProvider client={qc}>
          <ToastProvider>
            <MemoryRouter initialEntries={[`/doctor/cases/${caseId}/viewer`]}>
              <Routes>
                <Route
                  path="/doctor/cases/:id/viewer"
                  element={<ViewerWorkspacePage />}
                />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </QueryClientProvider>,
      );
    };

    const view1 = mountViewer();

    // Parallel download: BOTH MRI and Mask fetches start concurrently before MRI resolves!
    await waitFor(() => {
      expect(mriFetchCount).toBe(1);
      expect(maskFetchCount).toBe(1);
    });
    const callsBeforeMriResolves = putImageDataSpy.mock.calls.length;

    // Resolve ONLY MRI first -> MRI canvas draws progressively while Mask is still loading
    await act(async () => {
      mriGate.resolve(new Response(mriGz.slice().buffer, { status: 200 }));
    });
    await waitFor(() => {
      expect(putImageDataSpy.mock.calls.length).toBeGreaterThan(
        callsBeforeMriResolves,
      );
    });
    expect(screen.getByTestId('mri-viewer-workspace')).toHaveAttribute(
      'data-volume-status',
      'loading',
    );

    // Resolve Mask -> workspace transitions to 'ready'
    await act(async () => {
      maskGate.resolve(new Response(maskGz.slice().buffer, { status: 200 }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('mri-viewer-workspace')).toHaveAttribute(
        'data-volume-status',
        'ready',
      );
    });

    view1.unmount();

    // Reopen Viewer within same session -> RAM cache hit with ZERO extra binary fetches!
    useImmediate = true;
    const view2 = mountViewer();
    await waitFor(() => {
      expect(screen.getByTestId('mri-viewer-workspace')).toHaveAttribute(
        'data-volume-status',
        'ready',
      );
    });
    expect(mriFetchCount).toBe(1);
    expect(maskFetchCount).toBe(1);
    view2.unmount();

    // After logout / clearSessionCache -> cache cleared, triggers fresh fetch
    await clearSessionCache();
    const view3 = mountViewer();
    await waitFor(() => {
      expect(screen.getByTestId('mri-viewer-workspace')).toHaveAttribute(
        'data-volume-status',
        'ready',
      );
    });
    expect(mriFetchCount).toBe(2);
    expect(maskFetchCount).toBe(2);
    view3.unmount();
  });
});
