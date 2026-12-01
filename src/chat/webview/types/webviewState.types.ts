import type { ContextMemory } from "../../shared/types/context.types";
import type { AttachmentReference, ModelCapabilities } from "../../../attachments/types/attachment.types";
import type { ChatStatus } from "../../shared/protocol/types/snapshot.types";
import type { InspectorSnapshot } from "../../shared/types/inspector.types";
import type { ChatSessionSummary, SessionStorageInfo } from "../../shared/types/session.types";
import type { AgentMessage, PendingToolApproval } from "../../../agent/types/agent.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import type { ChatPreferences } from "../../shared/types/preferences.types";

export type ChatMode = "chat" | "agent";

export interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
}

export interface ChatViewState extends ChatPreferences {
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  status: ChatStatus;
  models: ModelInfo[];
  pendingAttachments: AttachmentReference[];
  modelCapabilities: ModelCapabilities;
  sessions: ChatSessionSummary[];
  currentSessionId: string;
  sessionReadOnly: boolean;
  sessionStorage: SessionStorageInfo;
  contextMemory?: ContextMemory;
  workspaceUri?: string;
  activeRequestId: string | null;
  activeMode: ChatMode;
  activeApproval: PendingToolApproval | null;
  streamedContent: string;
  streamedThinking: string;
  activeInspector?: InspectorSnapshot;
  activeInspectorRequestId: string | null;
}

export interface MentionOption {
  label: string;
  description: string;
  action:
    | {
        type: "workspace";
        candidate: { path: string; kind: "file" | "folder" };
      }
    | { type: "editor" }
    | { type: "selection" };
}
