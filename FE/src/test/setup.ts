import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { clearVolumeMemoryCache } from '@/viewer-adapter/volumeMemoryCache';

beforeEach(() => {
  // Tránh cảnh báo jsdom chưa implement canvas getContext khi test kiểm tra fallback không WebGL
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  clearVolumeMemoryCache();
  cleanup();
  vi.restoreAllMocks();
});
