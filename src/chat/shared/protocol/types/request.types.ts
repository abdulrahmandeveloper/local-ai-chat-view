import type { AgentMessage } from "../../../../agent/types/agent.types";
import type { WorkspaceAttachmentCandidate } from "../../../../attachments/types/attachment.types";
import type { ConversationMessage } from "../../types/message.types";
import type { ChatPreferences, InferenceOptions } from "../../types/preferences.types";

export interface ChatRequestPayload {
  model: string;
  messages: ConversationMessage[];
  stream: true;
  options: InferenceOptions;
}

export interface AgentPayload {
  model: string;
  messages: AgentMessage[];
  stream: true;
  options: InferenceOptions;
  maxIterations: number;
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
