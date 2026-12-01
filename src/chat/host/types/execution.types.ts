import type { AgentMessage, PendingToolApproval } from "../../../agent/types/agent.types";
import type { OllamaInferenceStats, OllamaRunningModel } from "../../../service/ollama-service";
import type { ContextSummary } from "../../shared/types/context.types";
import type { ExecutionPhase } from "../../shared/types/execution.types";
import type { InspectorSnapshot } from "../../shared/types/inspector.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import type { PersistedSession } from "../../shared/types/session.types";

export interface ActiveRequest {
  requestId: string;
  sessionId: string;
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
  kind: "chat" | "agent";
  timedOut: boolean;
  startedAt: number;
  phase: ExecutionPhase;
  streamedContent: string;
  streamedThinking: string;
  inspector: InspectorSnapshot;
  nextInspectorEventId: number;
  lastInspectorEventId: number;
  iterations: number;
  currentIteration?: number;
  executedTools: number;
  conversationPrefix: AgentMessage[];
  stats?: OllamaInferenceStats;
  lastPromptTokens?: number;
  modelSizeBytes?: number;
  loadedModel?: OllamaRunningModel;
  inspectorPostTimer?: ReturnType<typeof setTimeout>;
  pollErrorReported?: boolean;
}

export interface PendingApproval {
  requestId: string;
  approval: PendingToolApproval;
  resolve: (approved: boolean) => void;
  abortHandler: () => void;
}

export interface ContextCompactionCandidate {
  messages: Array<ConversationMessage | AgentMessage>;
  offsets: number[];
  summary?: ContextSummary;
  workspaceUri?: string;
}

export interface ChatSession extends PersistedSession {
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  latestExecution?: ActiveRequest;
  readOnly: boolean;
}
