import type { AgentMessage } from "../../../../agent/types/agent.types";
import type { AttachmentReference, ModelCapabilities } from "../../../../attachments/types/attachment.types";
import type { InspectorSnapshot } from "../../types/inspector.types";
import type { ChatSessionSummary, SessionStorageInfo } from "../../types/session.types";
import { isRecord } from "../../utilities/isRecord";
import type { ExtensionResponse } from "../types/response.types";
import type { WebviewStateSnapshot } from "../types/snapshot.types";

export function isExtensionResponse(value: unknown): value is ExtensionResponse {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }
  switch (value.type) {
    case "stateSync":
    case "sessionLoaded":
      return isWebviewStateSnapshot(value.state);
    case "sessions":
      return (
        typeof value.currentSessionId === "string" &&
        Array.isArray(value.sessions) &&
        value.sessions.every(isSessionSummary)
      );
    case "sessionsUpdated":
      return (
        typeof value.currentSessionId === "string" &&
        typeof value.query === "string" &&
        Array.isArray(value.sessions) &&
        value.sessions.every(isSessionSummary)
      );
    case "sessionError":
      return typeof value.message === "string";
    case "sessionStorageInfo":
      return isSessionStorageInfo(value.info);
    case "sessionStoragePathSelected":
      return typeof value.path === "string";
    case "sessionStorageOperation":
      return (
        (value.state === "started" ||
          value.state === "progress" ||
          value.state === "succeeded" ||
          value.state === "failed" ||
          value.state === "cancelled") &&
        (value.message === undefined || typeof value.message === "string") &&
        (value.info === undefined || isSessionStorageInfo(value.info))
      );
    case "contextCompaction":
      return (
        (value.state === "started" ||
          value.state === "progress" ||
          value.state === "succeeded" ||
          value.state === "failed" ||
          value.state === "cancelled") &&
        typeof value.message === "string"
      );
    case "inspectorUpdate":
      return (
        typeof value.requestId === "string" &&
        isInspectorSnapshot(value.inspector)
      );
    case "status":
      return (
        value.status === "connecting" ||
        value.status === "disconnected" ||
        value.status === "ready" ||
        value.status === "generating" ||
        value.status === "error"
      );
    case "models":
      return Array.isArray(value.models);
    case "attachmentsUpdated":
      return (
        typeof value.sessionId === "string" &&
        Array.isArray(value.attachments) &&
        value.attachments.length <= 12 &&
        value.attachments.every(isAttachmentReference)
      );
    case "attachmentError":
      return typeof value.message === "string";
    case "attachmentPreview":
      return (
        typeof value.attachmentId === "string" &&
        /^[a-f0-9]{32}$/.test(value.attachmentId) &&
        typeof value.dataUri === "string" &&
        value.dataUri.length <= 6 * 1024 * 1024 &&
        /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(
          value.dataUri,
        )
      );
    case "workspaceAttachmentSuggestions":
      return (
        typeof value.query === "string" &&
        Array.isArray(value.candidates) &&
        value.candidates.length <= 60 &&
        value.candidates.every(
          (candidate) =>
            isRecord(candidate) &&
            typeof candidate.path === "string" &&
            (candidate.kind === "file" || candidate.kind === "folder"),
        )
      );
    case "modelCapabilities":
      return (
        typeof value.model === "string" &&
        isModelCapabilities(value.capabilities)
      );
    case "chatChunk":
      return (
        typeof value.requestId === "string" &&
        typeof value.content === "string" &&
        typeof value.thinking === "string"
      );
    case "chatDone":
    case "chatCancelled":
      return typeof value.requestId === "string";
    case "agentDone":
      return (
        typeof value.requestId === "string" &&
        Array.isArray(value.messages) &&
        value.messages.every(isAgentMessage)
      );
    case "agentHistory":
      return (
        typeof value.requestId === "string" &&
        Array.isArray(value.messages) &&
        value.messages.every(isAgentMessage)
      );
    case "chatError":
      return (
        typeof value.requestId === "string" && typeof value.message === "string"
      );
    case "agentStatus":
      return (
        isRecord(value.status) &&
        typeof value.status.requestId === "string" &&
        typeof value.status.iteration === "number" &&
        typeof value.status.toolName === "string" &&
        typeof value.status.targetPath === "string" &&
        typeof value.status.operation === "string"
      );
    case "toolApproval":
      return (
        isRecord(value.approval) &&
        typeof value.approval.approvalId === "string" &&
        typeof value.approval.requestId === "string" &&
        typeof value.approval.toolName === "string" &&
        typeof value.approval.targetPath === "string" &&
        typeof value.approval.operation === "string" &&
        typeof value.approval.diff === "string"
      );
    case "toolResult":
      return (
        typeof value.requestId === "string" &&
        typeof value.toolName === "string" &&
        typeof value.targetPath === "string" &&
        typeof value.result === "string" &&
        (typeof value.approved === "boolean" || value.approved === null)
      );
    case "requestInspector":
      return (
        typeof value.requestId === "string" &&
        isRecord(value.request) &&
        (value.request.mode === "chat" || value.request.mode === "agent")
      );
    default:
      return false;
  }
}

function isSessionSummary(value: unknown): value is ChatSessionSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number" &&
    (value.readOnly === undefined || typeof value.readOnly === "boolean")
  );
}

function isSessionStorageInfo(value: unknown): value is SessionStorageInfo {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.isDefault === "boolean" &&
    typeof value.available === "boolean" &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isSessionExecutionStatus(value: unknown): boolean {
  return (
    value === "idle" ||
    value === "running" ||
    value === "awaiting-approval" ||
    value === "completed" ||
    value === "cancelled" ||
    value === "failed" ||
    value === "interrupted"
  );
}

function isInspectorSnapshot(value: unknown): value is InspectorSnapshot {
  return (
    isRecord(value) &&
    typeof value.phase === "string" &&
    Array.isArray(value.events)
  );
}

function isContextSummary(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.text === "string" &&
    typeof value.summarizedMessageCount === "number" &&
    typeof value.updatedAt === "number" &&
    (value.workspaceUri === undefined || typeof value.workspaceUri === "string")
  );
}

function isContextMemory(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    (value.chat === undefined || isContextSummary(value.chat)) &&
    Array.isArray(value.agent) &&
    value.agent.every(isContextSummary)
  );
}

function isWebviewStateSnapshot(value: unknown): value is WebviewStateSnapshot {
  return (
    isRecord(value) &&
    isRecord(value.preferences) &&
    (value.preferences.mode === "chat" || value.preferences.mode === "agent") &&
    Array.isArray(value.sessions) &&
    value.sessions.every(isSessionSummary) &&
    typeof value.currentSessionId === "string" &&
    (value.workspaceUri === undefined || typeof value.workspaceUri === "string") &&
    (value.contextMemory === undefined || isContextMemory(value.contextMemory)) &&
    isSessionStorageInfo(value.sessionStorage) &&
    typeof value.sessionReadOnly === "boolean" &&
    isSessionExecutionStatus(value.executionStatus) &&
    Array.isArray(value.pendingAttachments) &&
    value.pendingAttachments.length <= 12 &&
    value.pendingAttachments.every(isAttachmentReference) &&
    (value.modelCapabilities === undefined ||
      isModelCapabilities(value.modelCapabilities)) &&
    (value.lastInspector === undefined ||
      isInspectorSnapshot(value.lastInspector)) &&
    Array.isArray(value.models) &&
    Array.isArray(value.chatConversation) &&
    value.chatConversation.every(
      (message) =>
        isRecord(message) &&
        (message.role === "system" ||
          message.role === "user" ||
          message.role === "assistant") &&
        typeof message.content === "string" &&
        (message.attachments === undefined ||
          (Array.isArray(message.attachments) &&
            message.attachments.every(isAttachmentReference))),
    ) &&
    Array.isArray(value.agentConversation) &&
    value.agentConversation.every(isAgentMessage) &&
    (value.status === "connecting" ||
      value.status === "disconnected" ||
      value.status === "ready" ||
      value.status === "generating" ||
      value.status === "error")
  );
}

function isAgentMessage(value: unknown): value is AgentMessage {
  if (
    !isRecord(value) ||
    (value.role !== "system" &&
      value.role !== "user" &&
      value.role !== "assistant" &&
      value.role !== "tool") ||
    typeof value.content !== "string"
  ) {
    return false;
  }
  if (
    value.attachments !== undefined &&
    (!Array.isArray(value.attachments) ||
      value.attachments.length > 12 ||
      !value.attachments.every(isAttachmentReference))
  ) {
    return false;
  }
  if (value.tool_calls === undefined) {
    return true;
  }
  return (
    Array.isArray(value.tool_calls) &&
    value.tool_calls.every(
      (call) =>
        isRecord(call) &&
        isRecord(call.function) &&
        typeof call.function.name === "string" &&
        isRecord(call.function.arguments),
    )
  );
}

function isAttachmentReference(value: unknown): value is AttachmentReference {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-f0-9]{32}$/.test(value.id) &&
    ["file", "folder", "editor", "selection", "image", "text"].includes(
      String(value.kind),
    ) &&
    typeof value.name === "string" &&
    typeof value.mediaType === "string" &&
    typeof value.sizeBytes === "number" &&
    typeof value.contentHash === "string" &&
    typeof value.storageRef === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.estimatedContextCostTokens === "number"
  );
}

function isModelCapabilities(value: unknown): value is ModelCapabilities {
  return (
    isRecord(value) &&
    (value.status === "known" || value.status === "unknown") &&
    ["completion", "vision", "toolCalling", "thinking", "embeddings"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    )
  );
}
