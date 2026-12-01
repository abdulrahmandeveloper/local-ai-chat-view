declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

import {
  ChatPayload,
  ChatStatus,
  ConversationMessage,
  ExtensionResponse,
  WebviewRequest,
} from "./types";

interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
}

interface ChatViewState {
  selectedModel?: string;
  conversation: ConversationMessage[];
  systemPrompt: string;
  numCtx: number;
  temperature?: number;
  numPredict?: number;
  reasoningEffort?: "low" | "medium" | "high";
  historyEnabled: boolean;
}

const vscode = acquireVsCodeApi();
const stored = vscode.getState();
const initialState: ChatViewState =
  stored && typeof stored === "object"
    ? {
        selectedModel:
          "selectedModel" in stored && typeof stored.selectedModel === "string"
            ? stored.selectedModel
            : undefined,
        conversation:
          "conversation" in stored && Array.isArray(stored.conversation)
            ? stored.conversation.filter(
                (item): item is ConversationMessage =>
                  typeof item === "object" &&
                  item !== null &&
                  (item.role === "user" ||
                    item.role === "assistant" ||
                    item.role === "system") &&
                  typeof item.content === "string",
              )
            : [],
        systemPrompt:
          "systemPrompt" in stored && typeof stored.systemPrompt === "string"
            ? stored.systemPrompt
            : "",
        numCtx:
          "numCtx" in stored &&
          typeof stored.numCtx === "number" &&
          stored.numCtx >= 256
            ? stored.numCtx
            : 4096,
        temperature:
          "temperature" in stored &&
          typeof stored.temperature === "number"
            ? stored.temperature
            : undefined,
        numPredict:
          "numPredict" in stored &&
          typeof stored.numPredict === "number"
            ? stored.numPredict
            : undefined,
        reasoningEffort:
          "reasoningEffort" in stored &&
          (stored.reasoningEffort === "low" ||
            stored.reasoningEffort === "medium" ||
            stored.reasoningEffort === "high")
            ? stored.reasoningEffort
            : undefined,
        historyEnabled:
          "historyEnabled" in stored
            ? stored.historyEnabled === true
            : true,
      }
    : {
        conversation: [],
        systemPrompt: "",
        numCtx: 4096,
        historyEnabled: true,
      };

let state = initialState;
let status: ChatStatus = "connecting";
let models: ModelInfo[] = [];
let activeRequestId: string | null = null;
let activeAssistantItem: HTMLLIElement | null = null;
let streamedContent = "";
let streamedThinking = "";

const chatForm = requiredElement<HTMLFormElement>("chat-form");
const messageInput = requiredElement<HTMLTextAreaElement>("message-input");
const messageList = requiredElement<HTMLOListElement>("messages");
const modelSelect = requiredElement<HTMLSelectElement>("model-select");
const sendButton = requiredElement<HTMLButtonElement>("send-button");
const stopButton = requiredElement<HTMLButtonElement>("stop-button");
const refreshButton = requiredElement<HTMLButtonElement>("refresh-button");
const newConversationButton =
  requiredElement<HTMLButtonElement>("new-conversation-button");
const connectionStatus =
  requiredElement<HTMLDivElement>("connection-status");
const contextLength =
  requiredElement<HTMLInputElement>("context-length");
const temperatureInput =
  requiredElement<HTMLInputElement>("temperature");
const maxOutput = requiredElement<HTMLInputElement>("max-output");
const reasoningEffort =
  requiredElement<HTMLSelectElement>("reasoning-effort");
const systemPrompt = requiredElement<HTMLTextAreaElement>("system-prompt");
const historyEnabled =
  requiredElement<HTMLInputElement>("history-enabled");
const inspectorContent =
  requiredElement<HTMLPreElement>("inspector-content");
const messageCount = requiredElement<HTMLSpanElement>("message-count");

contextLength.value = String(state.numCtx);
temperatureInput.value =
  state.temperature === undefined ? "" : String(state.temperature);
maxOutput.value =
  state.numPredict === undefined ? "" : String(state.numPredict);
reasoningEffort.value = state.reasoningEffort ?? "";
systemPrompt.value = state.systemPrompt;
historyEnabled.checked = state.historyEnabled;

for (const message of state.conversation) {
  if (message.role !== "system") {
    appendMessage(message.role, message.content, message.thinking);
  }
}

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required chat element: ${id}`);
  }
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
    generating: "Generating...",
    error: "Ollama error",
  };
  connectionStatus.textContent = message
    ? `${labels[nextStatus]}: ${message}`
    : labels[nextStatus];
  updateControls();
}

function updateControls(): void {
  const hasModel = models.some((model) => model.name === modelSelect.value);
  const generating = status === "generating" && activeRequestId !== null;
  modelSelect.disabled = generating;
  refreshButton.disabled = generating;
  stopButton.hidden = !generating;
  sendButton.disabled =
    generating ||
    status !== "ready" ||
    !hasModel ||
    messageInput.value.trim().length === 0;
  sendButton.textContent = generating ? "Generating..." : "Send";
  messageCount.textContent = `${state.conversation.length} messages`;
}

function appendMessage(
  role: "user" | "assistant",
  text: string,
  thinking = "",
): HTMLLIElement {
  const item = document.createElement("li");
  item.className = `message message--${role}`;
  if (role === "assistant" && thinking) {
    appendThinking(item, thinking);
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
  if (pre) {
    pre.textContent = thinking;
  }
}

function scrollToLatest(): void {
  const nearBottom =
    messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight <
    100;
  if (nearBottom || status === "generating") {
    messageList.scrollTop = messageList.scrollHeight;
  }
}

function isExtensionResponse(value: unknown): value is ExtensionResponse {
  if (!value || typeof value !== "object" || !("type" in value)) {
    return false;
  }
  return typeof value.type === "string";
}

window.addEventListener("message", (event) => {
  const data: unknown = event.data;
  if (!isExtensionResponse(data)) {
    return;
  }

  if (data.type === "status") {
    setStatus(data.status, data.message);
  } else if (data.type === "models") {
    models = data.models.filter(
      (model): model is ModelInfo =>
        typeof model.name === "string" && model.name.length > 0,
    );
    modelSelect.replaceChildren();
    if (models.length === 0) {
      modelSelect.add(new Option("No models installed", ""));
    } else {
      for (const model of models) {
        modelSelect.add(new Option(model.name, model.name));
      }
      if (
        state.selectedModel &&
        models.some((model) => model.name === state.selectedModel)
      ) {
        modelSelect.value = state.selectedModel;
      } else {
        modelSelect.value = models[0].name;
        state.selectedModel = models[0].name;
        saveState();
      }
    }
    updateControls();
  } else if (data.type === "chatChunk") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    streamedContent += data.content;
    streamedThinking += data.thinking;
    if (!activeAssistantItem) {
      activeAssistantItem = appendMessage("assistant", streamedContent, streamedThinking);
    } else {
      if (streamedThinking) {
        appendThinking(activeAssistantItem, streamedThinking);
      }
      const content =
        activeAssistantItem.querySelector<HTMLSpanElement>(".message__content");
      if (content) {
        content.textContent = streamedContent;
      }
    }
  } else if (data.type === "chatDone") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    if (streamedContent || streamedThinking) {
      state.conversation.push({
        role: "assistant",
        content: streamedContent,
        thinking: streamedThinking || undefined,
      });
      saveState();
    }
    activeRequestId = null;
    activeAssistantItem = null;
    streamedContent = "";
    streamedThinking = "";
    messageInput.focus();
  } else if (data.type === "chatError") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    appendMessage("assistant", `Error: ${data.message}`);
    activeRequestId = null;
    activeAssistantItem = null;
    streamedContent = "";
    streamedThinking = "";
  } else if (data.type === "chatCancelled") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    appendMessage("assistant", "Generation cancelled.");
    activeRequestId = null;
    activeAssistantItem = null;
    streamedContent = "";
    streamedThinking = "";
  } else if (data.type === "requestInspector") {
    if (data.requestId === activeRequestId) {
      const payload = data.payload as ChatPayload;
      inspectorContent.textContent = JSON.stringify(
        {
          ...payload,
          messageCount: payload.messages.length,
        },
        null,
        2,
      );
    }
  }
  updateControls();
});

function createRequestId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readNumber(
  input: HTMLInputElement,
  minimum: number,
  maximum: number,
): number | undefined {
  if (!input.value.trim()) {
    return undefined;
  }
  const value = Number(input.value);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    return undefined;
  }
  return value;
}

messageInput.addEventListener("input", () => {
  updateControls();
});

messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (!sendButton.disabled) {
      chatForm.requestSubmit();
    }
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

refreshButton.addEventListener("click", () => {
  const request: WebviewRequest = { type: "getModels" };
  vscode.postMessage(request);
});

stopButton.addEventListener("click", () => {
  if (activeRequestId) {
    const request: WebviewRequest = {
      type: "cancel",
      requestId: activeRequestId,
    };
    vscode.postMessage(request);
  }
});

newConversationButton.addEventListener("click", () => {
  if (activeRequestId) {
    vscode.postMessage({
      type: "cancel",
      requestId: activeRequestId,
    } satisfies WebviewRequest);
  }
  state.conversation = [];
  saveState();
  messageList.replaceChildren();
  activeRequestId = null;
  activeAssistantItem = null;
  streamedContent = "";
  streamedThinking = "";
  vscode.postMessage({ type: "newConversation" } satisfies WebviewRequest);
  setStatus(status === "generating" ? "ready" : status);
  messageInput.focus();
});

contextLength.addEventListener("change", () => {
  const value = readNumber(contextLength, 256, 131072);
  if (value !== undefined) {
    state.numCtx = value;
    saveState();
  }
});

temperatureInput.addEventListener("change", () => {
  const value = readNumber(temperatureInput, 0, 2);
  state.temperature = value;
  saveState();
});

maxOutput.addEventListener("change", () => {
  const value = readNumber(maxOutput, 1, 131072);
  state.numPredict = value;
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
  if (!text) {
    return;
  }

  state.conversation.push({ role: "user", content: text });
  appendMessage("user", text);
  saveState();
  messageInput.value = "";

  const messages: ConversationMessage[] = [];
  if (state.systemPrompt.trim()) {
    messages.push({ role: "system", content: state.systemPrompt.trim() });
  }
  if (state.historyEnabled) {
    for (const message of state.conversation) {
      messages.push({
        role: message.role,
        content: message.content,
      });
    }
  } else {
    messages.push({ role: "user", content: text });
  }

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

  activeRequestId = createRequestId();
  streamedContent = "";
  streamedThinking = "";
  activeAssistantItem = null;
  vscode.postMessage({
    type: "chat",
    requestId: activeRequestId,
    payload,
  } satisfies WebviewRequest);
  setStatus("generating");
});

vscode.postMessage({ type: "getModels" } satisfies WebviewRequest);
