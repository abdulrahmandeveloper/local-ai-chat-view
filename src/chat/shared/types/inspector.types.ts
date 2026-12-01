import type {
  ChatPayload,
  OllamaAgentPayload,
} from "../../../integrations/ollama/types/payload.types";
import type { ContextAllocation } from "./context.types";
import type { ExecutionPhase } from "./execution.types";

export interface InspectorEvent {
  id: number;
  timestamp: string;
  type: string;
  summary: string;
  iteration?: number;
  details?: unknown;
}

export interface InferenceMetrics {
  model: string;
  modelSizeBytes?: number;
  loadedModelSizeBytes?: number;
  modelPlacement?: "CPU" | "GPU" | "Mixed";
  contextLength: number;
  elapsedMs: number;
  generatedTokens?: number;
  generatedTokensEstimated: boolean;
  generationTokensPerSecond?: number;
  totalInferenceMs?: number;
  promptTokens?: number;
  promptEvaluationMs?: number;
  promptTokensPerSecond?: number;
  modelLoadMs?: number;
  iterations: number;
  executedTools: number;
  contextUtilization?: number;
}

export interface InspectorSnapshot {
  phase: ExecutionPhase;
  request?: InspectorPayload;
  metrics?: InferenceMetrics;
  contextAllocation?: ContextAllocation;
  events: InspectorEvent[];
}

export type InspectorPayload =
  | { mode: "chat"; payload: ChatPayload }
  | {
      mode: "agent";
      payload: OllamaAgentPayload;
    };
