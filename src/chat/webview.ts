declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

import {
  AgentMessage,
  AgentPayload,
  ChatPayload,
  ChatStatus,
  ConversationMessage,
  ExtensionResponse,
  PendingToolApproval,
  WebviewRequest,
} from "./types";

type ChatMode = "chat" | "agent";

interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
}

interface ChatViewState {
  selectedModel?: string;
  mode: ChatMode;
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  systemPrompt: string;
  numCtx: number;
  temperature?: number;
  numPredict?: number;
  reasoningEffort?: "low" | "medium" | "high";
  historyEnabled: boolean;
  maxIterations: number;
}

const vscode = acquireVsCodeApi();
const state = loadState(vscode.getState());
let status: ChatStatus = "connecting";
let models: ModelInfo[] = [];
let activeRequestId: string | null = null;
let activeMode: ChatMode = state.mode;
let activeAssistantItem: HTMLLIElement | null = null;
let activeApproval: PendingToolApproval | null = null;
let streamedContent = "";
let streamedThinking = "";

const chatForm = requiredElement<HTMLFormElement>("chat-form");
const messageInput = requiredElement<HTMLTextAreaElement>("message-input");
const messageList = requiredElement<HTMLOListElement>("messages");
const modelSelect = requiredElement<HTMLSelectElement>("model-select");
const modeSelect = requiredElement<HTMLSelectElement>("mode-select");
const sendButton = requiredElement<HTMLButtonElement>("send-button");
const stopButton = requiredElement<HTMLButtonElement>("stop-button");
const refreshButton = requiredElement<HTMLButtonElement>("refresh-button");
const newConversationButton =
  requiredElement<HTMLButtonElement>("new-conversation-button");
const connectionStatus =
  requiredElement<HTMLDivElement>("connection-status");
const agentStatus = requiredElement<HTMLDivElement>("agent-status");
const contextLength = requiredElement<HTMLInputElement>("context-length");
const temperatureInput = requiredElement<HTMLInputElement>("temperature");
const maxOutput = requiredElement<HTMLInputElement>("max-output");
const maxIterations = requiredElement<HTMLInputElement>("max-iterations");
const iterationsSetting =
  requiredElement<HTMLLabelElement>("iterations-setting");
const reasoningEffort =
  requiredElement<HTMLSelectElement>("reasoning-effort");
const systemPrompt = requiredElement<HTMLTextAreaElement>("system-prompt");
const historyEnabled =
  requiredElement<HTMLInputElement>("history-enabled");
const inspectorContent =
  requiredElement<HTMLPreElement>("inspector-content");
const messageCount = requiredElement<HTMLSpanElement>("message-count");
const approvalPanel = requiredElement<HTMLElement>("approval-panel");
const approvalOperation =
  requiredElement<HTMLDivElement>("approval-operation");
const approvalPath = requiredElement<HTMLElement>("approval-path");
const approvalDiff = requiredElement<HTMLPreElement>("approval-diff");
const approveButton = requiredElement<HTMLButtonElement>("approve-button");
const rejectButton = requiredElement<HTMLButtonElement>("reject-button");

contextLength.value = String(state.numCtx);
temperatureInput.value = state.temperature === undefined ? "" : String(state.temperature);
maxOutput.value = state.numPredict === undefined ? "" : String(state.numPredict);
maxIterations.value = String(state.maxIterations);
reasoningEffort.value = state.reasoningEffort ?? "";
systemPrompt.value = state.systemPrompt;
historyEnabled.checked = state.historyEnabled;
modeSelect.value = state.mode;

for (const message of state.chatConversation) {
  if (message.role !== "system") {
    appendMessage(message.role, message.content, message.thinking);
  }
}
for (const message of state.agentConversation) {
  if (message.role === "system") {continue;}
  appendMessage(
    message.role === "tool" ? "tool" : message.role,
    message.content,
    message.thinking,
    message.name,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function loadState(value: unknown): ChatViewState {
  const saved = isRecord(value) ? value : {};
  const chatValue = Array.isArray(saved.chatConversation)
    ? saved.chatConversation
    : Array.isArray(saved.conversation)
      ? saved.conversation
      : [];
  const chatConversation = chatValue.filter(isConversationMessage);
  const agentConversation = Array.isArray(saved.agentConversation)
    ? saved.agentConversation.filter(isAgentMessage)
    : [];
  return {
    selectedModel:
      typeof saved.selectedModel === "string" ? saved.selectedModel : undefined,
    mode: saved.mode === "agent" ? "agent" : "chat",
    chatConversation,
    agentConversation,
    systemPrompt:
      typeof saved.systemPrompt === "string" ? saved.systemPrompt : "",
    numCtx:
      typeof saved.numCtx === "number" &&
      Number.isInteger(saved.numCtx) &&
      saved.numCtx >= 256 &&
      saved.numCtx <= 131072
        ? saved.numCtx
        : 4096,
    temperature:
      typeof saved.temperature === "number" ? saved.temperature : undefined,
    numPredict:
      typeof saved.numPredict === "number" ? saved.numPredict : undefined,
    reasoningEffort:
      saved.reasoningEffort === "low" ||
      saved.reasoningEffort === "medium" ||
      saved.reasoningEffort === "high"
        ? saved.reasoningEffort
        : undefined,
    historyEnabled: saved.historyEnabled !== false,
    maxIterations:
      typeof saved.maxIterations === "number" &&
      Number.isInteger(saved.maxIterations) &&
      saved.maxIterations >= 1 &&
      saved.maxIterations <= 16
        ? saved.maxIterations
        : 8,
  };
}

function isConversationMessage(value: unknown): value is ConversationMessage {
  return (
    isRecord(value) &&
    (value.role === "system" ||
      value.role === "user" ||
      value.role === "assistant") &&
    typeof value.content === "string"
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
  if (value.tool_calls === undefined) {return true;}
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

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {throw new Error(`Missing required chat element: ${id}`);}
  return element as T;
}

function saveState(): void {
  vscode.setState(state);
}

function setStatus(nextStatus: ChatStatus, message?: string): void {
  status = nextStatus;
  connectionStatus.className = `status status--${nextStatus}`;
  const labels: Record<ChatStatus, string> = {
    connecting: "Connecting to Ollama...",
    disconnected: "Ollama is not available",
    ready: "Connected",
    generating: activeMode === "agent" ? "Agent working..." : "Generating...",
    error: "Ollama error",
  };
  connectionStatus.textContent = message
    ? `${labels[nextStatus]}: ${message}`
    : labels[nextStatus];
  updateControls();
}

function updateControls(): void {
  const generating = activeRequestId !== null;
  const hasModel = models.some((model) => model.name === modelSelect.value);
  const conversation =
    modeSelect.value === "agent"
      ? state.agentConversation
      : state.chatConversation;
  modelSelect.disabled = generating;
  modeSelect.disabled = generating;
  refreshButton.disabled = generating;
  stopButton.hidden = !generating;
  stopButton.textContent =
    activeMode === "agent" ? "Stop agent" : "Stop generation";
  iterationsSetting.hidden = modeSelect.value !== "agent";
  sendButton.disabled =
    generating ||
    status !== "ready" ||
    !hasModel ||
    messageInput.value.trim().length === 0;
  sendButton.textContent = generating
    ? activeMode === "agent"
      ? "Agent working..."
      : "Generating..."
    : modeSelect.value === "agent"
      ? "Run agent"
      : "Send";
  messageCount.textContent = `${conversation.length} messages`;
}

function appendMessage(
  role: "user" | "assistant" | "tool",
  text: string,
  thinking = "",
  toolName?: string,
): HTMLLIElement {
  const item = document.createElement("li");
  item.className = `message message--${role}`;
  if (role === "assistant" && thinking) {appendThinking(item, thinking);}
  if (role === "tool") {
    const title = document.createElement("strong");
    title.textContent = `Tool result${toolName ? ` · ${toolName}` : ""}`;
    item.append(title);
  }
  const content = document.createElement("span");
  content.className = "message__content";
  content.textContent = text;
  item.append(content);
  messageList.append(item);
  scrollToLatest();
  return item;
}

function appendThinking(item: HTMLLIElement, thinking: string): void {
  let details = item.querySelector<HTMLDetailsElement>("details");
  if (!details) {
    details = document.createElement("details");
    details.className = "message__reasoning";
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const pre = document.createElement("pre");
    pre.className = "message__thinking";
    details.append(summary, pre);
    item.prepend(details);
  }
  const pre = details.querySelector<HTMLPreElement>("pre");
  if (pre) {pre.textContent = thinking;}
}

function scrollToLatest(): void {
  const nearBottom =
    messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 100;
  if (nearBottom || activeRequestId) {messageList.scrollTop = messageList.scrollHeight;}
}

function isExtensionResponse(value: unknown): value is ExtensionResponse {
  if (!isRecord(value) || typeof value.type !== "string") {return false;}
  switch (value.type) {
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
      return typeof value.requestId === "string" && typeof value.message === "string";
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

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (!isExtensionResponse(data)) {return;}

  if (data.type === "status") {
    setStatus(data.status, data.message);
  } else if (data.type === "models") {
    models = data.models.filter(
      (model): model is ModelInfo =>
        isRecord(model) &&
        typeof model.name === "string" &&
        model.name.length > 0 &&
        typeof model.size === "number" &&
        typeof model.modifiedAt === "string",
    );
    modelSelect.replaceChildren();
    if (models.length === 0) {
      modelSelect.add(new Option("No models installed", ""));
    } else {
      for (const model of models) {modelSelect.add(new Option(model.name, model.name));}
      if (state.selectedModel && models.some((model) => model.name === state.selectedModel)) {
        modelSelect.value = state.selectedModel;
      } else {
        modelSelect.value = models[0].name;
        state.selectedModel = models[0].name;
        saveState();
      }
    }
    updateControls();
  } else if (data.type === "chatChunk") {
    if (data.requestId !== activeRequestId) {return;}
    streamedContent += data.content;
    streamedThinking += data.thinking;
    if (!activeAssistantItem) {
      activeAssistantItem = appendMessage(
        "assistant",
        streamedContent,
        streamedThinking,
      );
    } else {
      if (streamedThinking) {appendThinking(activeAssistantItem, streamedThinking);}
      const content =
        activeAssistantItem.querySelector<HTMLSpanElement>(".message__content");
      if (content) {content.textContent = streamedContent;}
    }
  } else if (data.type === "chatDone") {
    if (data.requestId !== activeRequestId) {return;}
    state.chatConversation.push({
      role: "assistant",
      content: streamedContent,
      thinking: streamedThinking || undefined,
    });
    saveState();
    finishActiveRequest();
  } else if (data.type === "agentDone") {
    if (data.requestId !== activeRequestId) {return;}
    state.agentConversation = data.messages.filter(
      (message) => message.role !== "system",
    );
    const finalMessage = [...data.messages]
      .reverse()
      .find((message) => message.role === "assistant" && message.content);
    if (!activeAssistantItem && finalMessage) {
      appendMessage("assistant", finalMessage.content, finalMessage.thinking);
    }
    saveState();
    finishActiveRequest();
  } else if (data.type === "agentHistory") {
    if (data.requestId !== activeRequestId) {return;}
    state.agentConversation = data.messages.filter(
      (message) => message.role !== "system",
    );
    saveState();
  } else if (data.type === "chatError") {
    if (data.requestId !== activeRequestId) {return;}
    appendMessage("assistant", `Error: ${data.message}`);
    finishActiveRequest();
  } else if (data.type === "chatCancelled") {
    if (data.requestId !== activeRequestId) {return;}
    appendMessage("assistant", "Generation cancelled.");
    finishActiveRequest();
  } else if (data.type === "agentStatus") {
    if (data.status.requestId !== activeRequestId) {return;}
    agentStatus.hidden = false;
    agentStatus.textContent =
      `${data.status.operation}: ${data.status.toolName} · ${data.status.targetPath} · ` +
      `iteration ${data.status.iteration}`;
  } else if (data.type === "toolApproval") {
    if (data.approval.requestId !== activeRequestId) {return;}
    activeApproval = data.approval;
    approvalOperation.textContent =
      `${data.approval.operation} requested by ${data.approval.toolName}`;
    approvalPath.textContent = data.approval.targetPath;
    approvalDiff.textContent = data.approval.diff;
    approvalPanel.hidden = false;
    approveButton.disabled = false;
    rejectButton.disabled = false;
  } else if (data.type === "toolResult") {
    if (data.requestId !== activeRequestId) {return;}
    const outcome =
      data.approved === null
        ? "completed"
        : data.approved
          ? "approved"
          : "rejected / no changes";
    appendMessage(
      "tool",
      `${data.targetPath} · ${outcome}\n${data.result}`,
      "",
      data.toolName,
    );
  } else if (data.type === "requestInspector") {
    if (data.requestId !== activeRequestId) {return;}
    inspectorContent.textContent = JSON.stringify(data.request, null, 2);
  }
  updateControls();
});

function finishActiveRequest(): void {
  activeRequestId = null;
  activeAssistantItem = null;
  activeApproval = null;
  streamedContent = "";
  streamedThinking = "";
  approvalPanel.hidden = true;
  agentStatus.hidden = true;
  messageInput.focus();
}

function createRequestId(): string {
  return crypto.randomUUID();
}

function readNumber(
  input: HTMLInputElement,
  minimum: number,
  maximum: number,
  integer = false,
): number | undefined {
  if (!input.value.trim()) {return undefined;}
  const value = Number(input.value);
  if (
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isInteger(value))
  ) {
    return undefined;
  }
  return value;
}

function submitApproval(approved: boolean): void {
  if (!activeApproval) {return;}
  vscode.postMessage({
    type: "approveTool",
    approvalId: activeApproval.approvalId,
    approved,
  } satisfies WebviewRequest);
  approvalPanel.hidden = true;
  approveButton.disabled = true;
  rejectButton.disabled = true;
  agentStatus.textContent = approved
    ? "Approval granted; applying change..."
    : "Change rejected.";
  activeApproval = null;
}

messageInput.addEventListener("input", updateControls);
messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!sendButton.disabled) {chatForm.requestSubmit();}
  }
});

modelSelect.addEventListener("change", () => {
  state.selectedModel =
    modelSelect.value && models.some((model) => model.name === modelSelect.value)
      ? modelSelect.value
      : undefined;
  saveState();
  updateControls();
});

modeSelect.addEventListener("change", () => {
  state.mode = modeSelect.value === "agent" ? "agent" : "chat";
  activeMode = state.mode;
  saveState();
  updateControls();
});

refreshButton.addEventListener("click", () => {
  vscode.postMessage({ type: "getModels" } satisfies WebviewRequest);
});

stopButton.addEventListener("click", () => {
  if (!activeRequestId) {return;}
  vscode.postMessage({
    type: "cancel",
    requestId: activeRequestId,
  } satisfies WebviewRequest);
});

newConversationButton.addEventListener("click", () => {
  if (activeRequestId) {
    vscode.postMessage({
      type: "cancel",
      requestId: activeRequestId,
    } satisfies WebviewRequest);
  }
  state.chatConversation = [];
  state.agentConversation = [];
  saveState();
  messageList.replaceChildren();
  finishActiveRequest();
  vscode.postMessage({ type: "newConversation" } satisfies WebviewRequest);
});

approveButton.addEventListener("click", () => submitApproval(true));
rejectButton.addEventListener("click", () => submitApproval(false));

contextLength.addEventListener("change", () => {
  const value = readNumber(contextLength, 256, 131072, true);
  if (value !== undefined) {
    state.numCtx = value;
    saveState();
  } else {
    contextLength.value = String(state.numCtx);
  }
});

temperatureInput.addEventListener("change", () => {
  state.temperature = readNumber(temperatureInput, 0, 2);
  saveState();
});

maxOutput.addEventListener("change", () => {
  state.numPredict = readNumber(maxOutput, 1, 131072, true);
  saveState();
});

maxIterations.addEventListener("change", () => {
  state.maxIterations = readNumber(maxIterations, 1, 16, true) ?? 8;
  maxIterations.value = String(state.maxIterations);
  saveState();
});

reasoningEffort.addEventListener("change", () => {
  const value = reasoningEffort.value;
  state.reasoningEffort =
    value === "low" || value === "medium" || value === "high"
      ? value
      : undefined;
  saveState();
});

systemPrompt.addEventListener("input", () => {
  state.systemPrompt = systemPrompt.value;
  saveState();
});

historyEnabled.addEventListener("change", () => {
  state.historyEnabled = historyEnabled.checked;
  saveState();
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (
    status !== "ready" ||
    activeRequestId ||
    !modelSelect.value ||
    !models.some((model) => model.name === modelSelect.value)
  ) {
    return;
  }
  const text = messageInput.value.trim();
  if (!text) {return;}

  activeMode = modeSelect.value === "agent" ? "agent" : "chat";
  const requestId = createRequestId();
  activeRequestId = requestId;
  streamedContent = "";
  streamedThinking = "";
  activeAssistantItem = null;
  messageInput.value = "";
  setStatus("generating");
  saveState();

  if (activeMode === "chat") {
    state.chatConversation.push({ role: "user", content: text });
    appendMessage("user", text);
    const messages: ConversationMessage[] = [];
    if (state.systemPrompt.trim()) {
      messages.push({ role: "system", content: state.systemPrompt.trim() });
    }
    messages.push(
      ...(state.historyEnabled
        ? state.chatConversation.map((message) => ({
            role: message.role,
            content: message.content,
          }))
        : [{ role: "user" as const, content: text }]),
    );
    const payload: ChatPayload = {
      model: modelSelect.value,
      messages,
      stream: true,
      options: {
        num_ctx: state.numCtx,
        ...(state.temperature !== undefined
          ? { temperature: state.temperature }
          : {}),
        ...(state.numPredict !== undefined
          ? { num_predict: state.numPredict }
          : {}),
        ...(state.reasoningEffort !== undefined
          ? { think: state.reasoningEffort }
          : {}),
      },
    };
    saveState();
    vscode.postMessage({
      type: "chat",
      requestId,
      payload,
    } satisfies WebviewRequest);
  } else {
    state.agentConversation.push({ role: "user", content: text });
    appendMessage("user", text);
    const messages: AgentMessage[] = [];
    if (state.systemPrompt.trim()) {
      messages.push({ role: "system", content: state.systemPrompt.trim() });
    }
    messages.push(
      ...(state.historyEnabled
        ? state.agentConversation
        : [{ role: "user" as const, content: text }]),
    );
    const payload: AgentPayload = {
      model: modelSelect.value,
      messages,
      stream: true,
      options: {
        num_ctx: state.numCtx,
        ...(state.temperature !== undefined
          ? { temperature: state.temperature }
          : {}),
        ...(state.numPredict !== undefined
          ? { num_predict: state.numPredict }
          : {}),
        ...(state.reasoningEffort !== undefined
          ? { think: state.reasoningEffort }
          : {}),
      },
      maxIterations: state.maxIterations,
    };
    saveState();
    vscode.postMessage({
      type: "agent",
      requestId,
      payload,
    } satisfies WebviewRequest);
  }
});

vscode.postMessage({ type: "getModels" } satisfies WebviewRequest);
