import { DEFAULT_AGENT_MAX_ITERATIONS } from "../../../agent/constants/iterations.constants";
import type { ChatPreferences } from "../types/preferences.types";

export const DEFAULT_CHAT_PREFERENCES = {
  mode: "chat",
  systemPrompt: "",
  numCtx: 4096,
  autoCompactContext: true,
  contextCompactionThreshold: 85,
  reservedOutputTokens: 512,
  summaryTokenBudget: 256,
  historyEnabled: true,
  maxIterations: DEFAULT_AGENT_MAX_ITERATIONS,
} as const satisfies Readonly<ChatPreferences>;
