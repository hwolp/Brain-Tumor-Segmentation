import {
  parseNiftiMaskVolume,
  parseNiftiVolume,
  type ParsedNiftiMaskVolume,
  type ParsedNiftiVolume,
} from './niftiCodec';

export interface NiftiWorkerRequest {
  id: number;
  kind: 'mri' | 'mask';
  buffer: ArrayBuffer;
}

export type NiftiWorkerResponse =
  | { id: number; ok: true; result: ParsedNiftiVolume | ParsedNiftiMaskVolume }
  | { id: number; ok: false; errorMessage: string };

interface WorkerScopeMinimal {
  addEventListener: (
    type: 'message',
    listener: (event: MessageEvent<NiftiWorkerRequest>) => void,
  ) => void;
  postMessage: (
    message: NiftiWorkerResponse,
    transfer?: Transferable[],
  ) => void;
}

const workerScope = globalThis as unknown as WorkerScopeMinimal;

workerScope.addEventListener(
  'message',
  (event: MessageEvent<NiftiWorkerRequest>) => {
    const { id, kind, buffer } = event.data;
    void (async () => {
      try {
        const result =
          kind === 'mask'
            ? await parseNiftiMaskVolume(buffer)
            : await parseNiftiVolume(buffer);
        const msg: NiftiWorkerResponse = { id, ok: true, result };
        workerScope.postMessage(msg, [result.data.buffer]);
      } catch (err) {
        const msg: NiftiWorkerResponse = {
          id,
          ok: false,
          errorMessage:
            err instanceof Error
              ? err.message
              : 'Không thể giải mã tệp NIfTI trong Web Worker.',
        };
        workerScope.postMessage(msg);
      }
    })();
  },
);
