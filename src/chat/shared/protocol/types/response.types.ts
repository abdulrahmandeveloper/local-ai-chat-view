import type {
  AgentMessage,
  AgentToolStatus,
  PendingToolApproval,
} from "../../../../agent/types/agent.types";
import type {
  AttachmentReference,
  ModelCapabilities,
  WorkspaceAttachmentCandidate,
} from "../../../../attachments/types/attachment.types";
import type { InspectorPayload, InspectorSnapshot } from "../../types/inspector.types";
import type {
  ChatSessionSummary,
  SessionStorageInfo,
  SessionStorageOperationState,
} from "../../types/session.types";
import type { ChatStatus, WebviewStateSnapshot } from "./snapshot.types";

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
