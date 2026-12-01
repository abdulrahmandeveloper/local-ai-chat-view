import type { AgentMessage, PendingToolApproval } from "../../../../agent/types/agent.types";
import type {
  AttachmentReference,
  ModelCapabilities,
} from "../../../../attachments/types/attachment.types";
import type { ContextMemory } from "../../types/context.types";
import type { ExecutionPhase } from "../../types/execution.types";
import type { InspectorSnapshot } from "../../types/inspector.types";
import type { ConversationMessage } from "../../types/message.types";
import type { ChatPreferences } from "../../types/preferences.types";
import type {
  ChatSessionSummary,
  SessionExecutionStatus,
  SessionStorageInfo,
} from "../../types/session.types";

export type ChatStatus =
  | "connecting"
  | "disconnected"
  | "ready"
  | "generating"
  | "error";

export interface ActiveExecutionSnapshot {
  requestId: string;
  active: boolean;
  mode: "chat" | "agent";
  phase: ExecutionPhase;
  streamedContent: string;
  streamedThinking: string;
  inspector: InspectorSnapshot;
}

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
