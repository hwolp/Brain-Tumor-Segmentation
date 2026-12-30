import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/app/auth-store';
import { AppProviders } from '@/app/providers';
import { AppRoutes } from '@/app/router';
import { BenchmarkComparisonPanel } from '@/features/admin/BenchmarkComparisonPanel';
import {
  computeAutoWindowLevel,
  computeErrorMapVolume,
  computeSliceErrorCounts,
  ERROR_CODE_FN,
  ERROR_CODE_FP,
  ERROR_CODE_NONE,
  ERROR_CODE_TP,
} from '@/features/admin/benchmarkErrorMap';
import * as endpoints from '@/shared/api/endpoints';
import { FIXTURE_USERS } from '@/shared/api/fixtures';
import { createAppQueryClient } from '@/shared/api/queryClient';
import type { AdminBenchmarkDetailDto } from '@/shared/api/types';
import { serializeNiftiMask } from '@/viewer-adapter';

function createTestClient(): QueryClient {
  const client = createAppQueryClient();
  client.setDefaultOptions({
    queries: { retry: false, gcTime: 0 },
  });
  return client;
}

describe('benchmarkErrorMap helpers', () => {
  it('computes TP, FP, FN voxels and slice counts accurately across WT and label scopes', () => {
    const shape: [number, number, number] = [4, 4, 2];
    const affine = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ];
    const total = 4 * 4 * 2;
    const gt = new Uint8Array(total);
    const pred = new Uint8Array(total);

    // Flat index for Nibabel column-major (x + y*nx + z*nx*ny)
    const idx = (x: number, y: number, z: number) => x + y * 4 + z * 16;

    // z=1:
    // (0,0,1): GT=2, Pred=2 -> TP
    gt[idx(0, 0, 1)] = 2;
    pred[idx(0, 0, 1)] = 2;
    // (1,0,1): GT=0, Pred=4 -> FP
    pred[idx(1, 0, 1)] = 4;
    // (2,0,1): GT=1, Pred=0 -> FN
    gt[idx(2, 0, 1)] = 1;

    const wtMap = computeErrorMapVolume(pred, gt, 'WT');
    expect(wtMap[idx(0, 0, 1)]).toBe(ERROR_CODE_TP);
    expect(wtMap[idx(1, 0, 1)]).toBe(ERROR_CODE_FP);
    expect(wtMap[idx(2, 0, 1)]).toBe(ERROR_CODE_FN);
    expect(wtMap[idx(3, 3, 1)]).toBe(ERROR_CODE_NONE);

    const countsZ1 = computeSliceErrorCounts(wtMap, 'axial', 1, shape, affine);
    expect(countsZ1).toEqual({ tp: 1, fp: 1, fn: 1 });

    // Under TC ({1, 4}), (0,0,1) label=2 is ignored while (1,0,1) is FP and (2,0,1) is FN
    const tcMap = computeErrorMapVolume(pred, gt, 'TC');
    const tcCounts = computeSliceErrorCounts(tcMap, 'axial', 1, shape, affine);
    expect(tcCounts).toEqual({ tp: 0, fp: 1, fn: 1 });
  });

  it('computes non-zero finite window/level bounds cleanly', () => {
    const mri = new Float32Array([0, 0, 10, 50, Number.NaN, 0]);
    const wl = computeAutoWindowLevel(mri);
    expect(wl.center).toBeCloseTo(30);
    expect(wl.width).toBeCloseTo(40);
  });
});

describe('AdminBenchmarksPage & Route Guard', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'authenticated',
      user: FIXTURE_USERS.admin,
      accessToken: 'admin-tok',
      bootstrapError: null,
      fixtureMode: true,
    });
  });

  function renderBenchmarks(client = createTestClient()) {
    return render(
      <AppProviders client={client} autoBootstrap={false}>
        <MemoryRouter initialEntries={['/admin/benchmarks']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>,
    );
  }

  it('blocks Doctor from /admin/benchmarks (403)', () => {
    useAuthStore.setState({
      status: 'authenticated',
      user: FIXTURE_USERS.doctor,
      accessToken: 'doc-tok',
      fixtureMode: true,
    });
    renderBenchmarks();
    expect(screen.getByText('Không có quyền truy cập')).toBeInTheDocument();
  });

  it('renders worker selector, loads fixture history, shows quantitative metrics, and deletes a benchmark', async () => {
    const user = userEvent.setup();
    renderBenchmarks();

    // Navigation & Heading
    expect(
      screen.getByRole('heading', {
        name: /Kiểm định & So sánh AI với Nhãn Bác sĩ/i,
      }),
    ).toBeInTheDocument();

    // Worker dropdown populated
    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /worker-local-01/i }),
      ).toBeInTheDocument();
    });

    // History table populated from fixture
    await waitFor(() => {
      expect(
        screen.getByText('BraTS20_Training_001 - Worker GPU'),
      ).toBeInTheDocument();
    });

    // Click "Xem kết quả" -> Quantitative table appears
    await user.click(screen.getByRole('button', { name: 'Xem kết quả' }));
    await waitFor(() => {
      expect(screen.getByText('Mean Dice (BraTS)')).toBeInTheDocument();
      expect(screen.getAllByText('0.9125').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('WT — Toàn bộ khối u (1 + 2 + 4)')).toBeInTheDocument();
      expect(screen.getByText('99.7%')).toBeInTheDocument();
    });

    // Delete the benchmark via ConfirmDialog
    await user.click(
      screen.getByRole('button', {
        name: 'Xóa BraTS20_Training_001 - Worker GPU',
      }),
    );
    expect(
      screen.getByText('Xóa lượt kiểm định AI?'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Xóa và dọn tệp' }));
    await waitFor(() => {
      expect(
        screen.getByText('Chưa có lượt kiểm định AI nào'),
      ).toBeInTheDocument();
    });
  });

  it('supports uploading 4 MRI sequences (FLAIR, T1ce, T1, T2) + gt_mask and shows T1/T2 comparison buttons', async () => {
    const user = userEvent.setup();
    renderBenchmarks();

    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /worker-local-01/i }),
      ).toBeInTheDocument();
    });

    const titleInput = screen.getByLabelText(/Tên bài kiểm định/i);
    const submitBtn = screen.getByRole('button', { name: /Chạy kiểm định AI/i });
    const flairInput = screen.getByLabelText(/Xung FLAIR/i) as HTMLInputElement;
    const t1ceInput = screen.getByLabelText(/Xung T1ce/i) as HTMLInputElement;
    const t1Input = screen.getByLabelText(/Xung T1 \(/i) as HTMLInputElement;
    const t2Input = screen.getByLabelText(/Xung T2 \(/i) as HTMLInputElement;
    const gtInput = screen.getByLabelText(/Nhãn chuẩn bác sĩ/i) as HTMLInputElement;

    await user.type(titleInput, 'BraTS_002 V2 4-MRI');
    await user.upload(flairInput, new File(['f'], 'flair.nii.gz'));
    await user.upload(t1ceInput, new File(['c'], 't1ce.nii.gz'));
    await user.upload(gtInput, new File(['g'], 'seg.nii.gz'));
    // V2 requires T1 & T2 before submit is enabled
    expect(submitBtn).toBeDisabled();

    await user.upload(t1Input, new File(['1'], 't1.nii.gz'));
    expect(submitBtn).toBeDisabled();

    await user.upload(t2Input, new File(['2'], 't2.nii.gz'));
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });

    await user.click(submitBtn);
    expect(
      await screen.findByRole('heading', { name: 'BraTS_002 V2 4-MRI' }),
    ).toBeInTheDocument();
  });

  it('auto-matches a 5-file BraTS2020 batch selection and fills benchmark title automatically', async () => {
    const user = userEvent.setup();
    renderBenchmarks();

    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /worker-local-01/i }),
      ).toBeInTheDocument();
    });

    const quickInput = screen.getByLabelText(
      /Chọn nhanh bộ 5 tệp kiểm định BraTS2020/i,
    ) as HTMLInputElement;
    const files = [
      new File(['f'], 'BraTS20_Training_042_flair.nii.gz'),
      new File(['c'], 'BraTS20_Training_042_t1ce.nii.gz'),
      new File(['1'], 'BraTS20_Training_042_t1.nii.gz'),
      new File(['2'], 'BraTS20_Training_042_t2.nii.gz'),
      new File(['s'], 'BraTS20_Training_042_seg.nii.gz'),
    ];
    await user.upload(quickInput, files);

    expect(screen.getByLabelText(/Tên bài kiểm định/i)).toHaveValue(
      'BraTS20_Training_042',
    );
    const submitBtn = screen.getByRole('button', { name: /Chạy kiểm định AI/i });
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });
    expect(
      screen.getByText(/Đã chọn: BraTS20_Training_042_flair\.nii\.gz/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Đã chọn: BraTS20_Training_042_seg\.nii\.gz/i),
    ).toBeInTheDocument();
  });

  it('warns on filename modality mismatches, swaps slots with auto-reassign, supports manual confirmation, and blocks duplicate file selection', async () => {
    const user = userEvent.setup();
    renderBenchmarks();

    await waitFor(() => {
      expect(
        screen.getByRole('option', { name: /worker-local-01/i }),
      ).toBeInTheDocument();
    });

    const titleInput = screen.getByLabelText(/Tên bài kiểm định/i);
    const submitBtn = screen.getByRole('button', { name: /Chạy kiểm định AI/i });
    const flairInput = screen.getByLabelText(/Xung FLAIR/i) as HTMLInputElement;
    const t1ceInput = screen.getByLabelText(/Xung T1ce/i) as HTMLInputElement;
    const t1Input = screen.getByLabelText(/Xung T1 \(/i) as HTMLInputElement;
    const t2Input = screen.getByLabelText(/Xung T2 \(/i) as HTMLInputElement;
    const gtInput = screen.getByLabelText(/Nhãn chuẩn bác sĩ/i) as HTMLInputElement;

    await user.type(titleInput, 'Guard Swap Test');
    await user.upload(flairInput, new File(['f'], 'case_01_flair.nii.gz'));
    await user.upload(t1ceInput, new File(['1'], 'case_01_t1.nii.gz'));
    await user.upload(t1Input, new File(['c'], 'case_01_t1ce.nii.gz'));
    await user.upload(t2Input, new File(['2'], 'case_01_t2.nii.gz'));
    await user.upload(gtInput, new File(['s'], 'case_01_seg.nii.gz'));

    // Mismatch alert shown and submit disabled
    expect(
      screen.getByText('Cảnh báo có thể chọn nhầm xung MRI'),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // Auto-reassign swaps T1 <-> T1ce cleanly and enables submit
    await user.click(
      screen.getByRole('button', { name: 'Tự sắp xếp lại đúng ô' }),
    );
    expect(
      screen.queryByText('Cảnh báo có thể chọn nhầm xung MRI'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Đã chọn: case_01_t1ce\.nii\.gz/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Đã chọn: case_01_t1\.nii\.gz/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });

    // Collision / un-swappable mismatch requires checkbox confirmation
    await user.upload(t1Input, new File(['2b'], 'case_02_t2.nii.gz'));
    expect(
      screen.getByText('Cảnh báo có thể chọn nhầm xung MRI'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Tự sắp xếp lại đúng ô' }),
    ).not.toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    await user.click(
      screen.getByLabelText(/Tôi đã kiểm tra và xác nhận các tệp đã chọn đúng xung/i),
    );
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });

    // Exact same File selected for both FLAIR and T1ce -> error alert and submit stays disabled
    const sharedFlair = new File(['same'], 'scan_flair.nii.gz', {
      lastModified: 9999,
    });
    await user.upload(flairInput, sharedFlair);
    await user.upload(t1ceInput, sharedFlair);
    expect(
      screen.getByText('Phát hiện chọn trùng tệp giữa các ô'),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();
  });
});

describe('BenchmarkComparisonPanel error map zoom & pan', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports zoom buttons, Ctrl+Wheel zoom, 1:1 reset, and syncs zoom with side-by-side view', async () => {
    const user = userEvent.setup();
    const shape: [number, number, number] = [4, 4, 2];
    const affine = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ];
    const geometry = {
      shape,
      spacingMm: [1, 1, 1] as [number, number, number],
      affine,
      orientation: 'RAS',
    };
    const total = shape[0] * shape[1] * shape[2];
    const mri = new Uint8Array(total).fill(50);
    const gt = new Uint8Array(total);
    const pred = new Uint8Array(total);
    gt[0] = 1;
    pred[0] = 1;
    pred[1] = 2;

    const [mriBytes, gtBytes, predBytes] = await Promise.all([
      serializeNiftiMask(mri, geometry, { gzip: false }),
      serializeNiftiMask(gt, geometry, { gzip: false }),
      serializeNiftiMask(pred, geometry, { gzip: false }),
    ]);

    vi.spyOn(endpoints, 'downloadAdminBenchmarkArtifactBuffer').mockImplementation(
      async (_id, artifact) => {
        const src =
          artifact === 'gt_mask'
            ? gtBytes
            : artifact === 'pred_mask'
              ? predBytes
              : mriBytes;
        return src.slice().buffer;
      },
    );

    const detail: AdminBenchmarkDetailDto = {
      id: '90000000-0000-4000-8000-000000000099',
      title: 'Zoom Test Benchmark',
      notes: null,
      target_worker_id: 'worker-local-01',
      executed_worker_id: 'worker-local-01',
      worker_device_type: 'GPU',
      model_version_id: 'tda-test:v1',
      state: 'succeeded',
      stage: 'done',
      completed_slices: 2,
      total_slices: 2,
      error_code: null,
      mean_dice_brats: 0.9,
      wt_dice: 0.9,
      tc_dice: 0.9,
      et_dice: 0.9,
      inference_duration_ms: 1000,
      created_at: '2026-05-15T09:15:00Z',
      started_at: '2026-05-15T09:15:02Z',
      finished_at: '2026-05-15T09:15:03Z',
      shape,
      spacing_mm: [1, 1, 1],
      affine,
      metrics: null,
      coverage: null,
      has_pred_mask: true,
      has_t1: false,
      has_t2: false,
      created_by_username: 'adminops',
    };

    render(<BenchmarkComparisonPanel detail={detail} fixtureMode={false} />);

    await user.click(
      screen.getByRole('button', { name: 'Xem lát cắt đối chiếu trực quan' }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'Bản đồ sai khác (TP / FP / FN)' }),
    );

    const pane = await screen.findByTestId('benchmark-error-map-pane');
    const canvas = within(pane).getByLabelText(
      'Bản đồ sai khác AI so với nhãn bác sĩ',
    );
    const zoomInBtn = within(pane).getByRole('button', {
      name: 'Phóng to Bản đồ sai khác (TP / FP / FN)',
    });
    const zoomOutBtn = within(pane).getByRole('button', {
      name: 'Thu nhỏ Bản đồ sai khác (TP / FP / FN)',
    });
    const resetBtn = within(pane).getByRole('button', {
      name: 'Đặt lại góc nhìn Bản đồ sai khác (TP / FP / FN)',
    });

    expect(zoomOutBtn).toBeInTheDocument();
    expect(within(pane).getByText('1.0x')).toBeInTheDocument();

    await user.click(zoomInBtn);
    expect(within(pane).getByText('1.1x')).toBeInTheDocument();
    expect(canvas.style.transform).toContain('scale(1.15)');

    fireEvent.wheel(canvas, { deltaY: -100, ctrlKey: true });
    expect(within(pane).getByText('1.3x')).toBeInTheDocument();
    expect(canvas.style.transform).toContain('scale(1.3)');

    // Zoom state stays synced when switching back to side-by-side view
    await user.click(
      screen.getByRole('button', { name: 'So sánh song song (GT vs AI)' }),
    );
    expect(screen.getAllByText('1.3x')).toHaveLength(2);
    const gtCanvas = screen.getByLabelText('Nhãn bác sĩ (Ground Truth)');
    expect(gtCanvas.style.transform).toContain('scale(1.3)');

    // Switch back to error map and reset to 1:1
    await user.click(
      screen.getByRole('button', { name: 'Bản đồ sai khác (TP / FP / FN)' }),
    );
    await user.click(
      within(screen.getByTestId('benchmark-error-map-pane')).getByRole('button', {
        name: 'Đặt lại góc nhìn Bản đồ sai khác (TP / FP / FN)',
      }),
    );
    const resetCanvas = screen.getByLabelText(
      'Bản đồ sai khác AI so với nhãn bác sĩ',
    );
    expect(
      within(screen.getByTestId('benchmark-error-map-pane')).getByText('1.0x'),
    ).toBeInTheDocument();
    expect(resetCanvas.style.transform).toContain('translate(0px, 0px) scale(1)');
    expect(resetBtn).toBeDefined();
  });
});
