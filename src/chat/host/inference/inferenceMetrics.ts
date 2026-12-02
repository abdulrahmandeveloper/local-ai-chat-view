import type { OllamaInferenceStats } from "../../../integrations/ollama/OllamaService";
import type { InferenceMetrics } from "../../shared/types/inspector.types";
import type { ActiveRequest } from "../types/execution.types";

export function inferenceMetrics(active: ActiveRequest, requestActive: boolean): InferenceMetrics {
  const model = active.inspector.request?.payload.model ?? "";
  const options = active.inspector.request?.payload.options;
  const elapsedMs = Math.max(0, Date.now() - active.startedAt);
  const generatedTokens = requestActive ? undefined : active.stats?.evalCount;
  const estimatedTokens = Math.ceil(
    (active.streamedContent.length + active.streamedThinking.length) / 4,
  );
  const promptTokens = active.stats?.promptEvalCount;
  const contextTokens = active.lastPromptTokens ?? promptTokens;
  const promptEvaluationMs =
    active.stats?.promptEvalDurationNs === undefined
      ? undefined
      : active.stats.promptEvalDurationNs / 1e6;
  const generationMs =
    active.stats?.evalDurationNs === undefined
      ? undefined
      : active.stats.evalDurationNs / 1e6;
  const modelLoadMs =
    active.stats?.loadDurationNs === undefined
      ? undefined
      : active.stats.loadDurationNs / 1e6;
  const totalInferenceMs =
    active.stats?.totalDurationNs === undefined
      ? undefined
      : active.stats.totalDurationNs / 1e6;
  return {
    model,
    ...(active.modelSizeBytes === undefined
      ? {}
      : { modelSizeBytes: active.modelSizeBytes }),
    ...(active.loadedModel
      ? {
          loadedModelSizeBytes: active.loadedModel.size,
          ...(active.loadedModel.sizeVram === undefined
            ? {}
            : {
                modelPlacement:
                  active.loadedModel.sizeVram <= 0
                    ? "CPU"
                    : active.loadedModel.sizeVram >= active.loadedModel.size
                      ? "GPU"
                      : "Mixed",
              }),
        }
      : {}),
    contextLength: options?.num_ctx ?? 0,
    elapsedMs,
    ...(generatedTokens === undefined
      ? estimatedTokens > 0
        ? {
            generatedTokens: estimatedTokens,
            generationTokensPerSecond:
              elapsedMs > 0 ? (estimatedTokens * 1000) / elapsedMs : 0,
          }
        : {}
      : {
          generatedTokens,
          ...(generationMs === undefined || generationMs === 0
            ? {}
            : {
                generationTokensPerSecond:
                  (generatedTokens * 1000) / generationMs,
              }),
        }),
    ...(totalInferenceMs === undefined ? {} : { totalInferenceMs }),
    generatedTokensEstimated: generatedTokens === undefined,
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(promptEvaluationMs === undefined ? {} : { promptEvaluationMs }),
    ...(promptTokens === undefined ||
    promptEvaluationMs === undefined ||
    promptEvaluationMs === 0
      ? {}
      : {
          promptTokensPerSecond: (promptTokens * 1000) / promptEvaluationMs,
        }),
    ...(modelLoadMs === undefined ? {} : { modelLoadMs }),
    iterations: active.iterations,
    executedTools: active.executedTools,
    ...(contextTokens === undefined || !options?.num_ctx
      ? {}
      : { contextUtilization: Math.min(1, contextTokens / options.num_ctx) }),
  };
}

export function mergeInferenceStats(active: ActiveRequest, stats: OllamaInferenceStats): void {
  if (stats.promptEvalCount !== undefined) {
    active.lastPromptTokens = stats.promptEvalCount;
  }
  const previous = active.stats ?? {};
  active.stats = {
    ...(previous.totalDurationNs === undefined &&
    stats.totalDurationNs === undefined
      ? {}
      : {
          totalDurationNs:
            (previous.totalDurationNs ?? 0) + (stats.totalDurationNs ?? 0),
        }),
    ...(previous.loadDurationNs === undefined &&
    stats.loadDurationNs === undefined
      ? {}
      : {
          loadDurationNs:
            (previous.loadDurationNs ?? 0) + (stats.loadDurationNs ?? 0),
        }),
    ...(previous.promptEvalCount === undefined &&
    stats.promptEvalCount === undefined
      ? {}
      : {
          promptEvalCount:
            (previous.promptEvalCount ?? 0) + (stats.promptEvalCount ?? 0),
        }),
    ...(previous.promptEvalDurationNs === undefined &&
    stats.promptEvalDurationNs === undefined
      ? {}
      : {
          promptEvalDurationNs:
            (previous.promptEvalDurationNs ?? 0) +
            (stats.promptEvalDurationNs ?? 0),
        }),
    ...(previous.evalCount === undefined && stats.evalCount === undefined
      ? {}
      : { evalCount: (previous.evalCount ?? 0) + (stats.evalCount ?? 0) }),
    ...(previous.evalDurationNs === undefined &&
    stats.evalDurationNs === undefined
      ? {}
      : {
          evalDurationNs:
            (previous.evalDurationNs ?? 0) + (stats.evalDurationNs ?? 0),
        }),
  };
}
