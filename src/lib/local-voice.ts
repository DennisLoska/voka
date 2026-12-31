import type {
  LocalVoiceRuntimeInfo,
  OnnxRuntimeWebLike,
  OnnxWorkerLike,
} from "@pelen/kit/ui";

export const DEFAULT_LOCAL_VOICE_MODEL_ID_WEBGPU = "parakeet-tdt-0.6b-v2-fp16";
export const DEFAULT_LOCAL_VOICE_MODEL_ID_WASM = "parakeet-tdt-0.6b-v2-int8";

const INT8_TO_FP16_MODEL: Record<string, string> = {
  "parakeet-tdt-0.6b-v2-int8": "parakeet-tdt-0.6b-v2-fp16",
  "whisper-base-int8": "whisper-base-fp16",
  "whisper-tiny-int8": "whisper-tiny-fp16",
};

const FP16_TO_INT8_MODEL: Record<string, string> = {
  "parakeet-tdt-0.6b-v2-fp16": "parakeet-tdt-0.6b-v2-int8",
  "whisper-base-fp16": "whisper-base-int8",
  "whisper-tiny-fp16": "whisper-tiny-int8",
};

export interface NavigatorWithGpuLike {
  gpu?: {
    requestAdapter?: unknown;
  };
}

/**
 * Synchronous heuristic for WebGPU availability before the async adapter probe
 * (`detectLocalVoiceRuntime`) completes.
 */
export function hasWebGpuApi(nav?: NavigatorWithGpuLike | null): boolean {
  const target =
    nav !== undefined
      ? nav
      : typeof navigator !== "undefined"
        ? (navigator as NavigatorWithGpuLike)
        : null;
  return typeof target?.gpu?.requestAdapter === "function";
}

/**
 * Maps a local voice model ID to the preferred WebGPU FP16 or WASM INT8 variant
 * of the same model family. Unknown or custom model IDs are returned unchanged.
 */
export function resolvePreferredLocalVoiceModelId(
  modelId: string,
  webgpuAvailable: boolean,
): string {
  if (webgpuAvailable) {
    return INT8_TO_FP16_MODEL[modelId] ?? modelId;
  }
  return FP16_TO_INT8_MODEL[modelId] ?? modelId;
}

/**
 * Selects the initial local STT catalog model ID, preferring the WebGPU FP16
 * variant when WebGPU is available and falling back to INT8 otherwise.
 */
export function getInitialLocalVoiceModelId(
  nav?: NavigatorWithGpuLike | null,
  baseModelId: string = DEFAULT_LOCAL_VOICE_MODEL_ID_WASM,
): string {
  return resolvePreferredLocalVoiceModelId(baseModelId, hasWebGpuApi(nav));
}

/**
 * Reconciles the auto-selected local STT model after the async WebGPU/WASM
 * runtime probe resolves. Respects explicit user model selections.
 */
export function reconcileAutoLocalVoiceModelId(options: {
  currentModelId: string;
  lastAutoModelId: string;
  runtime: Pick<LocalVoiceRuntimeInfo, "executionProvider">;
}): string {
  if (options.currentModelId !== options.lastAutoModelId) {
    return options.currentModelId;
  }
  return resolvePreferredLocalVoiceModelId(
    options.currentModelId,
    options.runtime.executionProvider === "webgpu",
  );
}

export interface CreateLocalVoiceOrtLoaderOptions {
  /** Factory creating the worker-backed ONNX runtime (pass `createWorkerOnnxRuntime` from `@pelen/kit/ui`). */
  createWorkerRuntime: (spawnWorker: () => OnnxWorkerLike) => OnnxRuntimeWebLike;
  /** Worker constructor factory (defaults to spawning `./onnx.worker.ts` as a module worker). */
  spawnWorker?: () => OnnxWorkerLike;
  /** Fallback dynamic loader when `Worker` is unavailable (SSR / non-worker test env). */
  loadFallbackOrt?: () => Promise<OnnxRuntimeWebLike>;
  /** Explicit override for whether `Worker` is available. */
  hasWorker?: boolean;
}

/**
 * Returns an async `loadOrt` callback for `createLocalWebGpuEngine` that runs
 * ONNX model loading and inference inside a dedicated module Web Worker so local
 * STT never blocks the main UI thread.
 */
export function createLocalVoiceOrtLoader(
  options: CreateLocalVoiceOrtLoaderOptions,
): () => Promise<OnnxRuntimeWebLike> {
  return async () => {
    const workerAvailable = options.hasWorker ?? typeof Worker === "function";
    if (workerAvailable) {
      const spawn =
        options.spawnWorker ??
        (() =>
          new Worker(new URL("./onnx.worker.ts", import.meta.url), {
            type: "module",
          }) as unknown as OnnxWorkerLike);
      return options.createWorkerRuntime(spawn);
    }
    if (options.loadFallbackOrt) {
      return options.loadFallbackOrt();
    }
    return (await import("onnxruntime-web")) as unknown as OnnxRuntimeWebLike;
  };
}
