export interface ConversationMessage {
  role: "system" | "user" | "assistant";
  content: string;
  attachments?: AttachmentReference[];
  thinking?: string;
  id?: string;
  timestamp?: number;
  model?: string;
  executionStatus?: ExecutionPhase;
}

export interface ToolCall {
  id?: string;
  type?: "function";
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  attachments?: AttachmentReference[];
  thinking?: string;
  tool_calls?: ToolCall[];
  name?: string;
  id?: string;
  timestamp?: number;
  model?: string;
  workspaceUri?: string;
  executionStatus?: ExecutionPhase;
}

export interface InferenceOptions {
  num_ctx: number;
  temperature?: number;
  num_predict?: number;
  think?: "low" | "medium" | "high";
}

export interface ChatPayload {
  model: string;
  messages: OllamaChatMessage[];
  stream: true;
  options: InferenceOptions;
}

export interface ChatRequestPayload {
  model: string;
  messages: ConversationMessage[];
  stream: true;
  options: InferenceOptions;
}

export interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: string[];
}

export interface AgentPayload {
  model: string;
  messages: AgentMessage[];
  stream: true;
  options: InferenceOptions;
  maxIterations: number;
}

export interface OllamaAgentPayload {
  model: string;
  messages: OllamaAgentMessage[];
  stream: true;
  options: InferenceOptions;
  tools: OllamaToolDefinition[];
}

export interface OllamaAgentMessage extends AgentMessage {
  images?: string[];
}

export type AttachmentKind =
  | "file"
  | "folder"
  | "editor"
  | "selection"
  | "image"
  | "text";

export interface AttachmentReference {
  id: string;
  kind: AttachmentKind;
  name: string;
  mediaType: string;
  sizeBytes: number;
  contentHash: string;
  storageRef: string;
  createdAt: number;
  estimatedContextCostTokens: number;
  workspaceRelativePath?: string;
  startLine?: number;
  endLine?: number;
  wasDirty?: boolean;
}

export interface WorkspaceAttachmentCandidate {
  path: string;
  kind: "file" | "folder";
}

export interface ModelCapabilities {
  status: "known" | "unknown";
  completion?: boolean;
  vision?: boolean;
  toolCalling?: boolean;
  thinking?: boolean;
  embeddings?: boolean;
}

export interface OllamaToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<
        string,
        { type: "string"; description: string }
      >;
      required: string[];
      additionalProperties: false;
    };
  };
}

export interface AgentToolStatus {
  requestId: string;
  iteration: number;
  toolName: string;
  targetPath: string;
  operation: string;
}

export interface PendingToolApproval extends AgentToolStatus {
  approvalId: string;
  diff: string;
}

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

export type ExecutionPhase =
  | "idle"
  | "loading-model"
  | "processing-request"
  | "receiving-reasoning"
  | "generating-response"
  | "requesting-tool"
  | "executing-tool"
  | "awaiting-approval"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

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

export interface ActiveExecutionSnapshot {
  requestId: string;
  active: boolean;
  mode: "chat" | "agent";
  phase: ExecutionPhase;
  streamedContent: string;
  streamedThinking: string;
  inspector: InspectorSnapshot;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  readOnly?: boolean;
}

export type SessionExecutionStatus =
  | "idle"
  | "running"
  | "awaiting-approval"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

export interface PersistedSession {
  schemaVersion: 1;
  revision: number;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  titleIsCustom: boolean;
  preferences: ChatPreferences;
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  pendingAttachments?: AttachmentReference[];
  executionStatus: SessionExecutionStatus;
  partialExecution?: {
    mode: "chat" | "agent";
    content: string;
    thinking: string;
  };
  contextMemory?: ContextMemory;
  lastInspector?: InspectorSnapshot;
  workspaceUri?: string;
}

export interface SessionStorageInfo {
  path: string;
  isDefault: boolean;
  available: boolean;
  error?: string;
}

export type SessionStorageOperationState =
  | "started"
  | "progress"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface WebviewStateSnapshot {
  preferences: ChatPreferences;
  models: Array<{ name: string; size: number; modifiedAt: string }>;
  sessions: ChatSessionSummary[];
  currentSessionId: string;
  workspaceUri?: string;
  sessionStorage: SessionStorageInfo;
  status: ChatStatus;
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  pendingAttachments: AttachmentReference[];
  modelCapabilities?: ModelCapabilities;
  activeExecution?: ActiveExecutionSnapshot;
  pendingApproval?: PendingToolApproval;
  sessionReadOnly: boolean;
  executionStatus: SessionExecutionStatus;
  lastInspector?: InspectorSnapshot;
  contextMemory?: ContextMemory;
}

export type WebviewRequest =
  | { type: "webviewReady" }
  | { type: "updatePreferences"; preferences: ChatPreferences }
  | { type: "getSessionStorageInfo" }
  | { type: "browseSessionStorage" }
  | { type: "openSessionStorage" }
  | { type: "changeSessionStorage"; isDefault: boolean; path: string }
  | { type: "getModels" }
  | { type: "listSessions" }
  | { type: "searchSessions"; query: string }
  | { type: "chat"; requestId: string; payload: ChatRequestPayload; attachmentIds: string[] }
  | { type: "agent"; requestId: string; payload: AgentPayload; attachmentIds: string[] }
  | { type: "attachFiles" }
  | { type: "attachImages" }
  | { type: "attachFolder" }
  | { type: "attachActiveEditor" }
  | { type: "attachSelection" }
  | { type: "attachClipboardText" }
  | { type: "attachDroppedFiles"; files: Array<{ name: string; mediaType: string; dataBase64: string }> }
  | { type: "attachWorkspacePath"; candidate: WorkspaceAttachmentCandidate }
  | { type: "removePendingAttachment"; attachmentId: string }
  | { type: "loadAttachmentPreview"; attachmentId: string }
  | { type: "searchWorkspaceAttachments"; query: string }
  | { type: "getModelCapabilities"; model: string }
  | { type: "switchSession"; sessionId: string }
  | { type: "renameSession"; sessionId: string; title: string }
  | { type: "deleteSession"; sessionId: string }
  | { type: "cancel"; requestId: string }
  | { type: "compactContext" }
  | { type: "clearContextSummary" }
  | { type: "cancelContextCompaction" }
  | { type: "approveTool"; approvalId: string; approved: boolean }
  | { type: "newConversation" };

export type ChatStatus =
  | "connecting"
  | "disconnected"
  | "ready"
  | "generating"
  | "error";

export type InspectorPayload =
  | { mode: "chat"; payload: ChatPayload }
  | {
      mode: "agent";
      payload: OllamaAgentPayload;
    };

export type ExtensionResponse =
  | { type: "stateSync"; state: WebviewStateSnapshot }
  | { type: "sessionStorageInfo"; info: SessionStorageInfo }
  | { type: "sessionStoragePathSelected"; path: string }
  | {
      type: "sessionStorageOperation";
      state: SessionStorageOperationState;
      message?: string;
      info?: SessionStorageInfo;
    }
  | {
      type: "sessionsUpdated";
      sessions: ChatSessionSummary[];
      currentSessionId: string;
      query: string;
    }
  | { type: "sessionLoaded"; state: WebviewStateSnapshot }
  | { type: "sessionError"; message: string }
  | {
      type: "sessions";
      sessions: ChatSessionSummary[];
      currentSessionId: string;
    }
  | { type: "inspectorUpdate"; requestId: string; inspector: InspectorSnapshot }
  | {
      type: "contextCompaction";
      state: "started" | "progress" | "succeeded" | "failed" | "cancelled";
      message: string;
    }
  | { type: "status"; status: ChatStatus; message?: string }
  | {
      type: "models";
      models: Array<{ name: string; size: number; modifiedAt: string }>;
    }
  | { type: "chatChunk"; requestId: string; content: string; thinking: string }
  | { type: "chatDone"; requestId: string }
  | { type: "agentDone"; requestId: string; messages: AgentMessage[] }
  | { type: "agentHistory"; requestId: string; messages: AgentMessage[] }
  | { type: "chatError"; requestId: string; message: string }
  | { type: "chatCancelled"; requestId: string }
  | { type: "agentStatus"; status: AgentToolStatus }
  | { type: "attachmentsUpdated"; sessionId: string; attachments: AttachmentReference[] }
  | { type: "attachmentError"; message: string }
  | { type: "attachmentPreview"; attachmentId: string; dataUri: string }
  | {
      type: "workspaceAttachmentSuggestions";
      query: string;
      candidates: WorkspaceAttachmentCandidate[];
    }
  | { type: "modelCapabilities"; model: string; capabilities: ModelCapabilities }
  | { type: "toolApproval"; approval: PendingToolApproval }
  | {
      type: "toolResult";
      requestId: string;
      toolName: string;
      targetPath: string;
      result: string;
      approved: boolean | null;
    }
  | { type: "requestInspector"; requestId: string; request: InspectorPayload };
