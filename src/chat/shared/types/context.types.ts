export interface ContextSummary {
  text: string;
  summarizedMessageCount: number;
  updatedAt: number;
  workspaceUri?: string;
}

export interface ContextMemory {
  schemaVersion: 1;
  chat?: ContextSummary;
  agent: ContextSummary[];
}

export interface ContextAllocation {
  estimated: true;
  contextLength: number;
  availableInputTokens: number;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  remainingTokens: number;
  utilization: number;
  systemTokens: number;
  toolDefinitionTokens: number;
  summaryTokens: number;
  recentMessageTokens: number;
  attachmentTokens: number;
  toolCallTokens: number;
  toolResultTokens: number;
  excludedMessageCount: number;
  warning?: "near-limit" | "over-limit";
}
