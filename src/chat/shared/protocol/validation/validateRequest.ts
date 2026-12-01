import type { AgentMessage } from "../../../../agent/types/agent.types";
import { DEFAULT_CHAT_PREFERENCES } from "../../constants/preferences.constants";
import type { ConversationMessage } from "../../types/message.types";
import type { ChatPreferences } from "../../types/preferences.types";
import { isRecord } from "../../utilities/isRecord";
import type { AgentPayload, ChatRequestPayload, WebviewRequest } from "../types/request.types";

export function validateRequest(message: unknown): WebviewRequest | undefined {
  if (!isRecord(message) || typeof message.type !== "string") {
    return undefined;
  }

  if (message.type === "webviewReady") {
    return { type: "webviewReady" };
  }
  if (
    message.type === "getSessionStorageInfo" ||
    message.type === "browseSessionStorage" ||
    message.type === "openSessionStorage"
  ) {
    return { type: message.type };
  }
  if (
    message.type === "changeSessionStorage" &&
    typeof message.isDefault === "boolean" &&
    typeof message.path === "string" &&
    message.path.length <= 4096
  ) {
    return {
      type: "changeSessionStorage",
      isDefault: message.isDefault,
      path: message.path,
    };
  }
  if (
    message.type === "getModelCapabilities" &&
    typeof message.model === "string" &&
    message.model.length > 0 &&
    message.model.length <= 200
  ) {
    return { type: "getModelCapabilities", model: message.model };
  }
  if (
    message.type === "attachFiles" ||
    message.type === "attachImages" ||
    message.type === "attachFolder" ||
    message.type === "attachActiveEditor" ||
    message.type === "attachSelection" ||
    message.type === "attachClipboardText"
  ) {
    return { type: message.type };
  }
  if (
    message.type === "attachDroppedFiles" &&
    Array.isArray(message.files) &&
    message.files.length > 0 &&
    message.files.length <= 4
  ) {
    const files = message.files.map((file) => {
      if (
        !isRecord(file) ||
        typeof file.name !== "string" ||
        file.name.length === 0 ||
        file.name.length > 256 ||
        typeof file.mediaType !== "string" ||
        file.mediaType.length > 100 ||
        typeof file.dataBase64 !== "string" ||
        file.dataBase64.length > 6 * 1024 * 1024
      ) {
        throw new Error("Invalid dropped attachment data.");
      }
      return {
        name: file.name,
        mediaType: file.mediaType,
        dataBase64: file.dataBase64,
      };
    });
    return { type: "attachDroppedFiles", files };
  }
  if (
    message.type === "attachWorkspacePath" &&
    isRecord(message.candidate) &&
    typeof message.candidate.path === "string" &&
    message.candidate.path.length > 0 &&
    message.candidate.path.length <= 2048 &&
    !message.candidate.path.includes("\0") &&
    (message.candidate.kind === "file" || message.candidate.kind === "folder")
  ) {
    return {
      type: "attachWorkspacePath",
      candidate: {
        path: message.candidate.path,
        kind: message.candidate.kind,
      },
    };
  }
  if (
    (message.type === "removePendingAttachment" ||
      message.type === "loadAttachmentPreview") &&
    validId(message.attachmentId) &&
    /^[a-f0-9]{32}$/.test(message.attachmentId)
  ) {
    return { type: message.type, attachmentId: message.attachmentId };
  }
  if (
    message.type === "searchWorkspaceAttachments" &&
    typeof message.query === "string" &&
    message.query.length <= 100
  ) {
    return { type: "searchWorkspaceAttachments", query: message.query };
  }
  if (
    message.type === "updatePreferences" &&
    isRecord(message.preferences)
  ) {
    return {
      type: "updatePreferences",
      preferences: validatePreferences(message.preferences),
    };
  }
  if (
    message.type === "getModels" ||
    message.type === "listSessions" ||
    message.type === "newConversation"
  ) {
    return { type: message.type };
  }
  if (
    message.type === "searchSessions" &&
    typeof message.query === "string" &&
    message.query.length <= 200
  ) {
    return { type: "searchSessions", query: message.query };
  }
  if (
    message.type === "switchSession" &&
    validSessionId(message.sessionId)
  ) {
    return { type: "switchSession", sessionId: message.sessionId };
  }
  if (
    message.type === "renameSession" &&
    validSessionId(message.sessionId) &&
    typeof message.title === "string" &&
    message.title.length <= 200
  ) {
    return {
      type: "renameSession",
      sessionId: message.sessionId,
      title: message.title,
    };
  }
  if (
    message.type === "deleteSession" &&
    validSessionId(message.sessionId)
  ) {
    return { type: "deleteSession", sessionId: message.sessionId };
  }
  if (message.type === "cancel" && validId(message.requestId)) {
    return { type: "cancel", requestId: message.requestId };
  }
  if (
    message.type === "compactContext" ||
    message.type === "clearContextSummary" ||
    message.type === "cancelContextCompaction"
  ) {
    return { type: message.type };
  }
  if (
    message.type === "approveTool" &&
    validId(message.approvalId) &&
    typeof message.approved === "boolean"
  ) {
    return {
      type: "approveTool",
      approvalId: message.approvalId,
      approved: message.approved,
    };
  }
  if (
    message.type === "chat" &&
    validId(message.requestId) &&
    isRecord(message.payload)
  ) {
    return {
      type: "chat",
      requestId: message.requestId,
      payload: validatePayload(message.payload, false),
      attachmentIds: validateAttachmentIds(message.attachmentIds),
    };
  }
  if (
    message.type === "agent" &&
    validId(message.requestId) &&
    isRecord(message.payload)
  ) {
    return {
      type: "agent",
      requestId: message.requestId,
      payload: validatePayload(message.payload, true),
      attachmentIds: validateAttachmentIds(message.attachmentIds),
    };
  }
  throw new Error("Invalid message from the chat view.");
}

function validatePreferences(value: Record<string, unknown>): ChatPreferences {
  if (
    (value.selectedModel !== undefined &&
      (typeof value.selectedModel !== "string" ||
        value.selectedModel.length > 200)) ||
    (value.mode !== "chat" && value.mode !== "agent") ||
    typeof value.systemPrompt !== "string" ||
    value.systemPrompt.length > 20_000 ||
    typeof value.numCtx !== "number" ||
    !Number.isInteger(value.numCtx) ||
    value.numCtx < 256 ||
    value.numCtx > 131072 ||
    (value.temperature !== undefined &&
      (typeof value.temperature !== "number" ||
        !Number.isFinite(value.temperature) ||
        value.temperature < 0 ||
        value.temperature > 2)) ||
    (value.numPredict !== undefined &&
      (typeof value.numPredict !== "number" ||
        !Number.isInteger(value.numPredict) ||
        value.numPredict < 1 ||
        value.numPredict > 131072)) ||
    (value.reasoningEffort !== undefined &&
      value.reasoningEffort !== "low" &&
      value.reasoningEffort !== "medium" &&
      value.reasoningEffort !== "high") ||
    (value.autoCompactContext !== undefined &&
      typeof value.autoCompactContext !== "boolean") ||
    (value.contextCompactionThreshold !== undefined &&
      (typeof value.contextCompactionThreshold !== "number" ||
        !Number.isInteger(value.contextCompactionThreshold) ||
        value.contextCompactionThreshold < 70 ||
        value.contextCompactionThreshold > 95)) ||
    (value.reservedOutputTokens !== undefined &&
      (typeof value.reservedOutputTokens !== "number" ||
        !Number.isInteger(value.reservedOutputTokens) ||
        value.reservedOutputTokens < 64 ||
        value.reservedOutputTokens > 32768)) ||
    (value.summaryTokenBudget !== undefined &&
      (typeof value.summaryTokenBudget !== "number" ||
        !Number.isInteger(value.summaryTokenBudget) ||
        value.summaryTokenBudget < 64 ||
        value.summaryTokenBudget > 2048)) ||
    typeof value.historyEnabled !== "boolean" ||
    typeof value.maxIterations !== "number" ||
    !Number.isInteger(value.maxIterations) ||
    value.maxIterations < 1 ||
    value.maxIterations > 16
  ) {
    throw new Error("Invalid chat preferences.");
  }
  return {
    ...(typeof value.selectedModel === "string"
      ? { selectedModel: value.selectedModel }
      : {}),
    mode: value.mode,
    systemPrompt: value.systemPrompt,
    numCtx: value.numCtx,
    ...(typeof value.temperature === "number"
      ? { temperature: value.temperature }
      : {}),
    ...(typeof value.numPredict === "number"
      ? { numPredict: value.numPredict }
      : {}),
    ...(value.reasoningEffort === "low" ||
    value.reasoningEffort === "medium" ||
    value.reasoningEffort === "high"
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
    autoCompactContext: value.autoCompactContext !== false,
    contextCompactionThreshold:
      typeof value.contextCompactionThreshold === "number"
        ? value.contextCompactionThreshold
        : DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
    reservedOutputTokens:
      typeof value.reservedOutputTokens === "number"
        ? value.reservedOutputTokens
        : DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
    summaryTokenBudget:
      typeof value.summaryTokenBudget === "number"
        ? value.summaryTokenBudget
        : DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
    historyEnabled: value.historyEnabled,
    maxIterations: value.maxIterations,
  };
}

function validatePayload(
  value: Record<string, unknown>,
  agent: false,
): ChatRequestPayload;
function validatePayload(
  value: Record<string, unknown>,
  agent: true,
): AgentPayload;
function validatePayload(
  value: Record<string, unknown>,
  agent: boolean,
): ChatRequestPayload | AgentPayload {
  if (
    typeof value.model !== "string" ||
    value.model.trim().length === 0 ||
    value.model.length > 200 ||
    !Array.isArray(value.messages) ||
    value.stream !== true ||
    !isRecord(value.options)
  ) {
    throw new Error("Invalid chat request.");
  }
  const options = value.options;
  if (
    typeof options.num_ctx !== "number" ||
    !Number.isInteger(options.num_ctx) ||
    options.num_ctx < 256 ||
    options.num_ctx > 131072
  ) {
    throw new Error("Invalid context length.");
  }
  const validatedOptions: ChatRequestPayload["options"] = {
    num_ctx: options.num_ctx,
  };
  if (options.temperature !== undefined) {
    if (
      typeof options.temperature !== "number" ||
      !Number.isFinite(options.temperature) ||
      options.temperature < 0 ||
      options.temperature > 2
    ) {
      throw new Error("Invalid temperature.");
    }
    validatedOptions.temperature = options.temperature;
  }
  if (options.num_predict !== undefined) {
    if (
      !Number.isInteger(options.num_predict) ||
      Number(options.num_predict) < 1
    ) {
      throw new Error("Invalid maximum output token count.");
    }
    validatedOptions.num_predict = Number(options.num_predict);
  }
  if (options.think !== undefined) {
    if (
      options.think !== "low" &&
      options.think !== "medium" &&
      options.think !== "high"
    ) {
      throw new Error("Invalid reasoning effort.");
    }
    validatedOptions.think = options.think;
  }
  if (agent) {
    if (
      typeof value.maxIterations !== "number" ||
      !Number.isInteger(value.maxIterations) ||
      value.maxIterations < 1 ||
      value.maxIterations > 16
    ) {
      throw new Error("Agent iteration limit must be from 1 to 16.");
    }
    const messages = value.messages.map((item) =>
      validateAgentMessage(item),
    );
    return {
      model: value.model,
      messages,
      stream: true,
      options: validatedOptions,
      maxIterations: value.maxIterations,
    };
  }
  const messages = value.messages.map((item) =>
    validateChatMessage(item),
  );
  return {
    model: value.model,
    messages,
    stream: true,
    options: validatedOptions,
  };
}

function validateChatMessage(value: unknown): ConversationMessage {
  if (
    !isRecord(value) ||
    (value.role !== "system" &&
      value.role !== "user" &&
      value.role !== "assistant") ||
    typeof value.content !== "string" ||
    value.content.length > 256 * 1024 ||
    (value.thinking !== undefined && typeof value.thinking !== "string") ||
    (typeof value.thinking === "string" && value.thinking.length > 256 * 1024)
  ) {
    throw new Error("Invalid conversation message.");
  }
  return {
    role: value.role,
    content: value.content,
    ...(typeof value.thinking === "string"
      ? { thinking: value.thinking }
      : {}),
  };
}

function validateAgentMessage(value: unknown): AgentMessage {
  if (
    !isRecord(value) ||
    (value.role !== "system" &&
      value.role !== "user" &&
      value.role !== "assistant" &&
      value.role !== "tool") ||
    typeof value.content !== "string" ||
    value.content.length > 256 * 1024 ||
    (value.thinking !== undefined && typeof value.thinking !== "string") ||
    (typeof value.thinking === "string" && value.thinking.length > 256 * 1024)
  ) {
    throw new Error("Invalid agent conversation message.");
  }
  const message: AgentMessage = { role: value.role, content: value.content };
  if (typeof value.thinking === "string") {
    message.thinking = value.thinking;
  }
  if (typeof value.name === "string" && value.name.length <= 100) {
    message.name = value.name;
  } else if (value.name !== undefined) {
    throw new Error("Invalid tool message name.");
  }
  if (value.tool_calls !== undefined) {
    if (value.role !== "assistant") {
      throw new Error("Only assistant messages may contain tool calls.");
    }
    if (!Array.isArray(value.tool_calls)) {
      throw new Error("Invalid tool calls.");
    }
    message.tool_calls = value.tool_calls.map((call) => {
      if (
        !isRecord(call) ||
        !isRecord(call.function) ||
        typeof call.function.name !== "string" ||
        !isRecord(call.function.arguments)
      ) {
        throw new Error("Invalid agent tool call.");
      }
      if (
        (call.id !== undefined && typeof call.id !== "string") ||
        (call.type !== undefined && call.type !== "function") ||
        JSON.stringify(call.function.arguments).length > 65536
      ) {
        throw new Error("Agent tool call metadata exceeds the allowed size.");
      }
      return {
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        ...(call.type === "function" ? { type: call.type } : {}),
        function: {
          name: call.function.name,
          arguments: call.function.arguments,
        },
      };
    });
  }
  return message;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function validateAttachmentIds(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.length > 12 ||
    !value.every(
      (item) => typeof item === "string" && /^[a-f0-9]{32}$/.test(item),
    ) ||
    new Set(value).size !== value.length
  ) {
    throw new Error("Invalid attachment identifiers.");
  }
  return value;
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}
