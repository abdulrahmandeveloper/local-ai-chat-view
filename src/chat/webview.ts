declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

import {
  ActiveExecutionSnapshot,
  AgentMessage,
  AgentPayload,
  ChatPayload,
  ChatPreferences,
  ChatStatus,
  ConversationMessage,
  ExtensionResponse,
  InferenceMetrics,
  InspectorSnapshot,
  PendingToolApproval,
  WebviewRequest,
  WebviewStateSnapshot,
} from "./types";

type ChatMode = "chat" | "agent";

interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
}

interface ChatViewState extends ChatPreferences {
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
}

const vscode = acquireVsCodeApi();
let state: ChatViewState = {
  mode: "chat",
  chatConversation: [],
  agentConversation: [],
  systemPrompt: "",
  numCtx: 4096,
  historyEnabled: true,
  maxIterations: 8,
};
let status: ChatStatus = "connecting";
let models: ModelInfo[] = [];
let activeRequestId: string | null = null;
let activeMode: ChatMode = state.mode;
let activeAssistantItem: HTMLLIElement | null = null;
let activeApproval: PendingToolApproval | null = null;
let streamedContent = "";
let streamedThinking = "";
let activeInspector: InspectorSnapshot | undefined;
let activeInspectorRequestId: string | null = null;
let streamRenderPending = false;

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
const executionState =
  requiredElement<HTMLDivElement>("execution-state");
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
const inspectorMetrics =
  requiredElement<HTMLPreElement>("inspector-metrics");
const inspectorTimeline =
  requiredElement<HTMLPreElement>("inspector-timeline");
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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
  const preferences: ChatPreferences = {
    ...(state.selectedModel ? { selectedModel: state.selectedModel } : {}),
    mode: state.mode,
    systemPrompt: state.systemPrompt,
    numCtx: state.numCtx,
    ...(state.temperature === undefined ? {} : { temperature: state.temperature }),
    ...(state.numPredict === undefined ? {} : { numPredict: state.numPredict }),
    ...(state.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: state.reasoningEffort }),
    historyEnabled: state.historyEnabled,
    maxIterations: state.maxIterations,
  };
  vscode.postMessage({
    type: "updatePreferences",
    preferences,
  } satisfies WebviewRequest);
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

function scheduleStreamRender(): void {
  if (streamRenderPending) {return;}
  streamRenderPending = true;
  requestAnimationFrame(() => {
    streamRenderPending = false;
    if (!activeAssistantItem) {
      activeAssistantItem = appendMessage(
        "assistant",
        streamedContent,
        streamedThinking,
      );
      return;
    }
    if (streamedThinking) {appendThinking(activeAssistantItem, streamedThinking);}
    const content =
      activeAssistantItem.querySelector<HTMLSpanElement>(".message__content");
    if (content) {content.textContent = streamedContent;}
  });
}

function isExtensionResponse(value: unknown): value is ExtensionResponse {
  if (!isRecord(value) || typeof value.type !== "string") {return false;}
  switch (value.type) {
    case "stateSync":
      return isWebviewStateSnapshot(value.state);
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

function isInspectorSnapshot(value: unknown): value is InspectorSnapshot {
  return (
    isRecord(value) &&
    typeof value.phase === "string" &&
    Array.isArray(value.events)
  );
}

function isWebviewStateSnapshot(value: unknown): value is WebviewStateSnapshot {
  return (
    isRecord(value) &&
    isRecord(value.preferences) &&
    (value.preferences.mode === "chat" || value.preferences.mode === "agent") &&
    Array.isArray(value.models) &&
    Array.isArray(value.chatConversation) &&
    value.chatConversation.every(
      (message) =>
        isRecord(message) &&
        (message.role === "system" ||
          message.role === "user" ||
          message.role === "assistant") &&
        typeof message.content === "string",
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

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) {return "Unavailable";}
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDuration(milliseconds: number | undefined): string {
  return milliseconds === undefined || !Number.isFinite(milliseconds)
    ? "Unavailable"
    : `${milliseconds.toFixed(1)} ms`;
}

function updateExecutionState(phase: InspectorSnapshot["phase"]): void {
  const labels: Record<InspectorSnapshot["phase"], string> = {
    idle: "Idle",
    "loading-model": "Loading model",
    "processing-request": "Processing request",
    "receiving-reasoning": "Receiving reasoning output",
    "generating-response": "Generating response",
    "requesting-tool": "Requesting tool",
    "executing-tool": "Executing tool",
    "awaiting-approval": "Awaiting user approval",
    completed: "Completed",
    cancelled: "Cancelled",
    failed: "Failed",
  };
  executionState.textContent = `Execution: ${labels[phase] ?? "Idle"}`;
  executionState.hidden = false;
}

function renderInspector(
  inspector: InspectorSnapshot,
  appendEvents = false,
): void {
  const events =
    appendEvents && activeInspector
      ? [...activeInspector.events, ...inspector.events].slice(-300)
      : inspector.events;
  activeInspector = { ...inspector, events };
  if (inspector.request) {
    inspectorContent.textContent = JSON.stringify(inspector.request, null, 2);
  }
  const metrics = inspector.metrics;
  if (metrics) {
    const estimatedIsFinal =
      inspector.phase === "completed" ||
      inspector.phase === "cancelled" ||
      inspector.phase === "failed";
    const tokenLabel = metrics.generatedTokensEstimated
      ? estimatedIsFinal
        ? "Generated tokens (estimated; final stats unavailable)"
        : "Generated tokens (estimated live)"
      : "Generated tokens (final)";
    const speedLabel = metrics.generatedTokensEstimated
      ? estimatedIsFinal
        ? "Generation speed (estimated; final stats unavailable)"
        : "Generation speed (estimated live)"
      : "Generation speed (final)";
    const rows = [
      `State: ${inspector.phase}`,
      `Selected model: ${metrics.model || "Unavailable"}`,
      `Model size: ${formatBytes(metrics.modelSizeBytes)}`,
      `Loaded model size: ${formatBytes(metrics.loadedModelSizeBytes)}`,
      `CPU/GPU placement: ${metrics.modelPlacement ?? "Unavailable"}`,
      `Allocated context length: ${metrics.contextLength || "Unavailable"}`,
      `Elapsed request duration: ${formatDuration(metrics.elapsedMs)}`,
      `Ollama total inference duration: ${formatDuration(metrics.totalInferenceMs)}`,
      `${tokenLabel}: ${metrics.generatedTokens ?? "Unavailable"}`,
      `${speedLabel}: ${metrics.generationTokensPerSecond === undefined
        ? "Unavailable"
        : `${metrics.generationTokensPerSecond.toFixed(2)} tokens/s`}`,
      `Prompt evaluation duration: ${formatDuration(metrics.promptEvaluationMs)}`,
      `Prompt evaluation speed: ${metrics.promptTokensPerSecond === undefined
        ? "Unavailable"
        : `${metrics.promptTokensPerSecond.toFixed(2)} tokens/s`}`,
      `Model loading duration: ${formatDuration(metrics.modelLoadMs)}`,
      `Agent iterations: ${metrics.iterations}`,
      `Executed tools: ${metrics.executedTools}`,
      `Context utilization: ${metrics.contextUtilization === undefined
        ? "Unavailable"
        : `${(metrics.contextUtilization * 100).toFixed(1)}% (based on prompt token count)`}`,
    ];
    inspectorMetrics.textContent = rows.join("\n");
  }
  inspectorTimeline.textContent = events.length > 0
    ? events
        .map((item) =>
          `${item.timestamp}${item.iteration === undefined ? "" : ` · iteration ${item.iteration}`} · ${item.type}: ${item.summary}` +
          (item.details === undefined ? "" : `\n${JSON.stringify(item.details, null, 2)}`),
        )
        .join("\n\n")
    : "No execution events yet.";
  updateExecutionState(inspector.phase);
}

function renderApproval(approval: PendingToolApproval | undefined): void {
  activeApproval = approval ?? null;
  if (!approval) {
    approvalPanel.hidden = true;
    return;
  }
  approvalOperation.textContent =
    `${approval.operation} requested by ${approval.toolName}`;
  approvalPath.textContent = approval.targetPath;
  approvalDiff.textContent = approval.diff;
  approvalPanel.hidden = false;
  approveButton.disabled = false;
  rejectButton.disabled = false;
}

function applyStateSnapshot(snapshot: WebviewStateSnapshot): void {
  state = {
    ...snapshot.preferences,
    chatConversation: snapshot.chatConversation,
    agentConversation: snapshot.agentConversation,
  };
  contextLength.value = String(state.numCtx);
  temperatureInput.value = state.temperature === undefined ? "" : String(state.temperature);
  maxOutput.value = state.numPredict === undefined ? "" : String(state.numPredict);
  maxIterations.value = String(state.maxIterations);
  reasoningEffort.value = state.reasoningEffort ?? "";
  systemPrompt.value = state.systemPrompt;
  historyEnabled.checked = state.historyEnabled;
  modeSelect.value = state.mode;
  activeMode = snapshot.activeExecution?.mode ?? state.mode;
  state.chatConversation = snapshot.chatConversation;
  state.agentConversation = snapshot.agentConversation;
  models = snapshot.models;
  modelSelect.replaceChildren();
  if (models.length === 0) {
    modelSelect.add(new Option("No models installed", ""));
  } else {
    for (const model of models) {modelSelect.add(new Option(model.name, model.name));}
    if (state.selectedModel && models.some((model) => model.name === state.selectedModel)) {
      modelSelect.value = state.selectedModel;
    } else {
      modelSelect.value = models[0].name;
    }
  }

  messageList.replaceChildren();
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

  const execution: ActiveExecutionSnapshot | undefined = snapshot.activeExecution;
  activeRequestId = execution?.active ? execution.requestId : null;
  activeInspectorRequestId = execution?.requestId ?? null;
  streamedContent = execution?.streamedContent ?? "";
  streamedThinking = execution?.streamedThinking ?? "";
  activeAssistantItem = null;
  if (execution && (execution.active || execution.phase === "cancelled" || execution.phase === "failed")) {
    if (streamedContent || streamedThinking) {
      activeAssistantItem = appendMessage("assistant", streamedContent, streamedThinking);
    }
  }
  if (execution) {
    renderInspector(execution.inspector);
  } else {
    activeInspector = undefined;
    inspectorContent.textContent = "No request submitted yet.";
    inspectorMetrics.textContent = "No request metrics yet.";
    inspectorTimeline.textContent = "No execution events yet.";
    updateExecutionState("idle");
  }
  agentStatus.hidden = !activeRequestId || activeMode !== "agent";
  renderApproval(snapshot.pendingApproval);
  setStatus(snapshot.status);
  scrollToLatest();
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (!isExtensionResponse(data)) {return;}

  if (data.type === "stateSync") {
    applyStateSnapshot(data.state);
  } else if (data.type === "inspectorUpdate") {
    if (data.requestId === activeInspectorRequestId) {
      renderInspector(data.inspector, true);
    }
  } else if (data.type === "status") {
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
    scheduleStreamRender();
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
    renderApproval(data.approval);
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
    activeInspectorRequestId = data.requestId;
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
  vscode.postMessage({ type: "webviewReady" } satisfies WebviewRequest);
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
  activeInspectorRequestId = requestId;
  activeInspector = undefined;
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
