import { downloadProtectedFileBuffer } from '@/shared/api/maskVersions';
import type { MaskVersionDto, VolumeDto } from '@/shared/api/types';
import {
  getOrLoadMaskVolume,
  getOrLoadMriVolume,
  parseNiftiMaskVolumeInWorker,
  parseNiftiVolumeInWorker,
} from '@/viewer-adapter';

let viewerChunkPromise: Promise<unknown> | null = null;

/**
 * Tải trước bundle JS của ViewerWorkspacePage khi người dùng di chuột hoặc focus vào nút Mở Viewer.
 */
export function preloadViewerWorkspaceChunk(): void {
  if (!viewerChunkPromise) {
    viewerChunkPromise = import('@/features/viewer/ViewerWorkspacePage').catch(
      () => {
        viewerChunkPromise = null;
      },
    );
  }
}

export interface PrefetchViewerAssetsParams {
  userId?: string | null;
  caseId: string;
  volume?: VolumeDto | null;
  maskVersion?: MaskVersionDto | null;
  fixtureMode?: boolean;
}

/**
 * Nạp đón đầu chunk Viewer + khối MRI mặc định + mask mục tiêu vào RAM LRU cache (best-effort).
 */
export function prefetchCaseViewerAssets(
  params: PrefetchViewerAssetsParams,
): void {
  preloadViewerWorkspaceChunk();
  if (params.fixtureMode) {
    return;
  }

  const { userId, caseId, volume, maskVersion } = params;
  if (volume && (!volume.validation_status || volume.validation_status === 'valid')) {
    void getOrLoadMriVolume(
      {
        userId,
        caseId,
        fileId: volume.file_id,
        sha256: volume.sha256,
      },
      async (sig) => {
        const buf = await downloadProtectedFileBuffer(volume.file_id, {
          signal: sig,
          fixtureMode: false,
        });
        return parseNiftiVolumeInWorker(buf, { signal: sig });
      },
    ).catch(() => {});
  }

  if (maskVersion) {
    void getOrLoadMaskVolume(
      {
        userId,
        caseId,
        fileId: maskVersion.file_id,
        sha256: maskVersion.sha256,
      },
      async (sig) => {
        const buf = await downloadProtectedFileBuffer(maskVersion.file_id, {
          signal: sig,
          fixtureMode: false,
        });
        return parseNiftiMaskVolumeInWorker(buf, { signal: sig });
      },
    ).catch(() => {});
  }
}
