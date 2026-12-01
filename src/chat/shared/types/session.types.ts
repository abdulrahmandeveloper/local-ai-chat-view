import type { AgentMessage } from "../../../agent/types/agent.types";
import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import type { ContextMemory } from "./context.types";
import type { InspectorSnapshot } from "./inspector.types";
import type { ConversationMessage } from "./message.types";
import type { ChatPreferences } from "./preferences.types";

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
