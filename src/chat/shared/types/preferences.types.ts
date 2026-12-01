export interface ChatPreferences {
  selectedModel?: string;
  mode: "chat" | "agent";
  systemPrompt: string;
  numCtx: number;
  temperature?: number;
  numPredict?: number;
  reasoningEffort?: "low" | "medium" | "high";
  autoCompactContext?: boolean;
  contextCompactionThreshold?: number;
  reservedOutputTokens?: number;
  summaryTokenBudget?: number;
  historyEnabled: boolean;
  maxIterations: number;
}

export interface InferenceOptions {
  num_ctx: number;
  temperature?: number;
  num_predict?: number;
  think?: "low" | "medium" | "high";
}
