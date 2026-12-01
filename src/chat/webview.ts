declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

import type { AgentMessage, PendingToolApproval } from "../agent/types/agent.types";
import type { AttachmentReference, ModelCapabilities } from "../attachments/types/attachment.types";
import type { ChatPayload } from "../integrations/ollama/types/payload.types";
import type {
  AgentPayload,
  ChatRequestPayload,
  WebviewRequest,
} from "./shared/protocol/types/request.types";
import type { ExtensionResponse } from "./shared/protocol/types/response.types";
import type {
  ActiveExecutionSnapshot,
  ChatStatus,
  WebviewStateSnapshot,
} from "./shared/protocol/types/snapshot.types";
import type { ContextMemory } from "./shared/types/context.types";
import type { InferenceMetrics, InspectorSnapshot } from "./shared/types/inspector.types";
import type { ConversationMessage } from "./shared/types/message.types";
import type { ChatPreferences } from "./shared/types/preferences.types";
import type {
  ChatSessionSummary,
  SessionStorageInfo,
  SessionStorageOperationState,
} from "./shared/types/session.types";
import { DEFAULT_CHAT_PREFERENCES } from "./shared/constants/preferences.constants";
import type { ChatMode, ChatViewState, MentionOption, ModelInfo } from "./webview/types/webviewState.types";
import { createIcon } from "./icons";
import { renderMarkdown } from "./markdown";
import {
  createSessionStorageDraft,
  sessionStorageDraftNeedsApply,
  SessionStorageDraft,
  SessionStorageMode,
  synchronizeSessionStorageDraft,
  updateSessionStorageMode,
  updateSessionStoragePath,
} from "./sessionStorageDraft";

const vscode = acquireVsCodeApi();
let state: ChatViewState = {
  mode: DEFAULT_CHAT_PREFERENCES.mode,
  chatConversation: [],
  agentConversation: [],
  systemPrompt: DEFAULT_CHAT_PREFERENCES.systemPrompt,
  numCtx: DEFAULT_CHAT_PREFERENCES.numCtx,
  historyEnabled: DEFAULT_CHAT_PREFERENCES.historyEnabled,
  maxIterations: DEFAULT_CHAT_PREFERENCES.maxIterations,
};
let status: ChatStatus = "connecting";
let models: ModelInfo[] = [];
let activeRequestId: string | null = null;
let pendingAttachments: AttachmentReference[] = [];
let modelCapabilities: ModelCapabilities = { status: "unknown" };
let attachmentPreviews = new Map<string, string>();
let mentionOptions: MentionOption[] = [];
let mentionQuery = "";
let mentionStart = -1;
let mentionSearchTimer: ReturnType<typeof setTimeout> | undefined;
let mentionSelectedIndex = 0;
let currentMentionOptions: MentionOption[] = [];
let activeMode: ChatMode = state.mode;
let activeAssistantItem: HTMLLIElement | null = null;
let latestUserItem: HTMLLIElement | null = null;
let latestAssistantItem: HTMLLIElement | null = null;
let latestAssistantCopyButton: HTMLButtonElement | null = null;
let activeApproval: PendingToolApproval | null = null;
let streamedContent = "";
let streamedThinking = "";
let activeInspector: InspectorSnapshot | undefined;
let currentContextMemory: ContextMemory | undefined;
let currentWorkspaceUri: string | undefined;
let contextCompactionRunning = false;
let activeInspectorRequestId: string | null = null;
let streamRenderFrame: number | null = null;
let sessions: ChatSessionSummary[] = [];
let allSessions: ChatSessionSummary[] = [];
let currentSessionId = "";
let sessionReadOnly = false;
let sessionStorageAvailable = false;
let activeSessionStorage: SessionStorageInfo = {
  path: "",
  isDefault: true,
  available: false,
};
let sessionStorageDraft: SessionStorageDraft =
  createSessionStorageDraft(activeSessionStorage);
let storageOperationPending = false;
let sessionSearchQuery = "";
let renamingSessionId: string | null = null;
let sessionSearchTimer: ReturnType<typeof setTimeout> | undefined;

const chatForm = requiredElement<HTMLFormElement>("chat-form");
const messageInput = requiredElement<HTMLTextAreaElement>("message-input");
const messageList = requiredElement<HTMLOListElement>("messages");
const modelSelect = requiredElement<HTMLSelectElement>("model-select");
const modeSelect = requiredElement<HTMLSelectElement>("mode-select");
const sendButton = requiredElement<HTMLButtonElement>("send-button");
const sendButtonIcon = requiredSvgElement("send-button-icon");
const refreshButton = requiredElement<HTMLButtonElement>("refresh-button");
const modelMenu = requiredElement<HTMLDetailsElement>("model-menu");
const newConversationButton = requiredElement<HTMLButtonElement>(
  "new-conversation-button",
);
const sessionsToggle = requiredElement<HTMLButtonElement>("sessions-toggle");
const sessionsPanel = requiredElement<HTMLDetailsElement>("sessions-panel");
const sessionsClose = requiredElement<HTMLButtonElement>("sessions-close");
const sessionNewButton =
  requiredElement<HTMLButtonElement>("session-new-button");
const sessionList = requiredElement<HTMLUListElement>("session-list");
const sessionSearch = requiredElement<HTMLInputElement>("session-search");
const sessionEmpty = requiredElement<HTMLParagraphElement>("session-empty");
const sessionReadOnlyBanner =
  requiredElement<HTMLParagraphElement>("session-read-only");
const sessionRenameDialog = requiredElement<HTMLDialogElement>(
  "session-rename-dialog",
);
const sessionRenameInput = requiredElement<HTMLInputElement>(
  "session-rename-input",
);
const settingsToggle = requiredElement<HTMLButtonElement>("settings-toggle");
const inspectorToggle = requiredElement<HTMLButtonElement>("inspector-toggle");
const settingsPanel = requiredElement<HTMLDetailsElement>("settings-panel");
const inspectorPanel = requiredElement<HTMLDetailsElement>("inspector");
const settingsClose = requiredElement<HTMLButtonElement>("settings-close");
const settingsInferenceTab = requiredElement<HTMLButtonElement>(
  "settings-tab-inference",
);
const settingsStorageTab = requiredElement<HTMLButtonElement>(
  "settings-tab-storage",
);
const settingsInferencePanel =
  requiredElement<HTMLElement>("settings-inference");
const settingsStoragePanel = requiredElement<HTMLElement>("settings-storage");
const inspectorClose = requiredElement<HTMLButtonElement>("inspector-close");
const connectionStatus = requiredElement<HTMLDivElement>("connection-status");
const executionStatus = requiredElement<HTMLLIElement>("execution-status");
const executionState = requiredElement<HTMLSpanElement>("execution-state");
const agentStatus = requiredElement<HTMLSpanElement>("agent-status");
const contextLength = requiredElement<HTMLInputElement>("context-length");
const temperatureInput = requiredElement<HTMLInputElement>("temperature");
const maxOutput = requiredElement<HTMLInputElement>("max-output");
const maxIterations = requiredElement<HTMLInputElement>("max-iterations");
const autoCompactContext = requiredElement<HTMLInputElement>(
  "auto-compact-context",
);
const compactionThreshold = requiredElement<HTMLInputElement>(
  "context-compaction-threshold",
);
const reservedOutputTokens = requiredElement<HTMLInputElement>(
  "reserved-output-tokens",
);
const summaryTokenBudget = requiredElement<HTMLInputElement>(
  "summary-token-budget",
);
const iterationsSetting =
  requiredElement<HTMLLabelElement>("iterations-setting");
const reasoningEffort = requiredElement<HTMLSelectElement>("reasoning-effort");
const systemPrompt = requiredElement<HTMLTextAreaElement>("system-prompt");
const historyEnabled = requiredElement<HTMLInputElement>("history-enabled");
const storageModeDefault = requiredElement<HTMLInputElement>(
  "storage-mode-default",
);
const storageModeCustom = requiredElement<HTMLInputElement>(
  "storage-mode-custom",
);
const storageCustomFields = requiredElement<HTMLDivElement>(
  "storage-custom-fields",
);
const storageCurrent = requiredElement<HTMLElement>("storage-current");
const storageAvailability = requiredElement<HTMLParagraphElement>(
  "storage-availability",
);
const storageStatus = requiredElement<HTMLParagraphElement>("storage-status");
const storagePath = requiredElement<HTMLInputElement>("storage-path");
const storageBrowse = requiredElement<HTMLButtonElement>("storage-browse");
const storageChange = requiredElement<HTMLButtonElement>("storage-change");
const storageOpen = requiredElement<HTMLButtonElement>("storage-open");
const storageReset = requiredElement<HTMLButtonElement>("storage-reset");
const storageOperationStatus = requiredElement<HTMLDivElement>(
  "storage-operation-status",
);
const inspectorContent = requiredElement<HTMLPreElement>("inspector-content");
const inspectorMetrics = requiredElement<HTMLPreElement>("inspector-metrics");
const inspectorTimeline = requiredElement<HTMLPreElement>("inspector-timeline");
const contextAllocation = requiredElement<HTMLPreElement>("context-allocation");
const contextMemoryStatus = requiredElement<HTMLParagraphElement>(
  "context-memory-status",
);
const contextSummaryDetails = requiredElement<HTMLDetailsElement>(
  "context-summary-details",
);
const contextSummaryText = requiredElement<HTMLPreElement>(
  "context-summary-text",
);
const compactContextButton = requiredElement<HTMLButtonElement>(
  "compact-context-button",
);
const clearContextSummaryButton = requiredElement<HTMLButtonElement>(
  "clear-context-summary-button",
);
const approvalPanel = requiredElement<HTMLElement>("approval-panel");
const approvalOperation = requiredElement<HTMLDivElement>("approval-operation");
const approvalPath = requiredElement<HTMLElement>("approval-path");
const approvalDiff = requiredElement<HTMLPreElement>("approval-diff");
const approveButton = requiredElement<HTMLButtonElement>("approve-button");
const rejectButton = requiredElement<HTMLButtonElement>("reject-button");
const attachmentMenu = requiredElement<HTMLDetailsElement>("attachment-menu");
const pendingAttachmentsElement = requiredElement<HTMLDivElement>(
  "pending-attachments",
);
const attachmentFeedback = requiredElement<HTMLDivElement>(
  "attachment-feedback",
);
const contextEstimate = requiredElement<HTMLSpanElement>("context-estimate");
const mentionMenu = requiredElement<HTMLDivElement>("mention-menu");
const modelCapabilitiesElement =
  requiredElement<HTMLDivElement>("model-capabilities");

contextLength.value = String(state.numCtx);
temperatureInput.value =
  state.temperature === undefined ? "" : String(state.temperature);
maxOutput.value =
  state.numPredict === undefined ? "" : String(state.numPredict);
maxIterations.value = String(state.maxIterations);
autoCompactContext.checked = state.autoCompactContext !== false;
compactionThreshold.value = String(
  state.contextCompactionThreshold ?? DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
);
reservedOutputTokens.value = String(
  state.reservedOutputTokens ?? DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
);
summaryTokenBudget.value = String(
  state.summaryTokenBudget ?? DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
);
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

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing required chat element: ${id}`);
  }
  return element as T;
}

function requiredSvgElement(id: string): SVGSVGElement {
  const element = document.getElementById(id);
  if (!(element instanceof SVGSVGElement)) {
    throw new Error(`Missing required chat icon: ${id}`);
  }
  return element;
}

function saveState(): void {
  if (sessionReadOnly) {
    return;
  }
  const preferences: ChatPreferences = {
    ...(state.selectedModel ? { selectedModel: state.selectedModel } : {}),
    mode: state.mode,
    systemPrompt: state.systemPrompt,
    numCtx: state.numCtx,
    ...(state.temperature === undefined
      ? {}
      : { temperature: state.temperature }),
    ...(state.numPredict === undefined ? {} : { numPredict: state.numPredict }),
    ...(state.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: state.reasoningEffort }),
    autoCompactContext: state.autoCompactContext !== false,
    contextCompactionThreshold:
      state.contextCompactionThreshold ?? DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
    reservedOutputTokens:
      state.reservedOutputTokens ?? DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
    summaryTokenBudget:
      state.summaryTokenBudget ?? DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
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
  if (message) {
    connectionStatus.title = message;
  } else {
    connectionStatus.removeAttribute("title");
  }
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

function showSessionError(message: string): void {
  connectionStatus.className = "status status--error";
  connectionStatus.textContent = message;
  connectionStatus.title = message;
  updateControls();
}

function hasCurrentContextSummary(): boolean {
  if (!currentContextMemory) {
    return false;
  }

  if (state.mode === "chat") {
    return Boolean(currentContextMemory.chat?.text?.trim());
  }

  return currentContextMemory.agent.some((summary) =>
    Boolean(summary.text?.trim()),
  );
}

function updateControls(): void {
  const generating = activeRequestId !== null;
  const requestBusy = generating || status === "generating";
  const readOnly = sessionReadOnly || !sessionStorageAvailable;
  const hasModel = models.some((model) => model.name === modelSelect.value);
  const contextOverBudget = updateContextEstimate();
  const imageCapabilityMissing =
    pendingAttachments.some((item) => item.kind === "image") &&
    modelCapabilities.vision !== true;
  const agentToolsUnsupported =
    modeSelect.value === "agent" &&
    modelCapabilities.status === "known" &&
    modelCapabilities.toolCalling === false;
  contextEstimate.classList.toggle(
    "context-estimate--warning",
    contextOverBudget || imageCapabilityMissing || agentToolsUnsupported,
  );
  if (imageCapabilityMissing) {
    contextEstimate.textContent += " · Vision support unconfirmed";
    contextEstimate.title =
      "Image requests require a model confirmed to support vision by Ollama /api/show.";
  } else if (agentToolsUnsupported) {
    contextEstimate.textContent += " · Tool calling unsupported";
    contextEstimate.title =
      "Agent mode requires a model that supports tool calling.";
  }
  messageInput.disabled = readOnly;
  modelSelect.disabled = requestBusy || readOnly;
  modeSelect.disabled = requestBusy || readOnly;
  refreshButton.disabled = requestBusy || readOnly;
  contextLength.disabled = requestBusy || readOnly;
  temperatureInput.disabled = requestBusy || readOnly;
  maxOutput.disabled = requestBusy || readOnly;
  maxIterations.disabled = requestBusy || readOnly;
  autoCompactContext.disabled = requestBusy || readOnly;
  compactionThreshold.disabled = requestBusy || readOnly;
  reservedOutputTokens.disabled = requestBusy || readOnly;
  summaryTokenBudget.disabled = requestBusy || readOnly;
  reasoningEffort.disabled = requestBusy || readOnly;
  systemPrompt.disabled = requestBusy || readOnly;
  historyEnabled.disabled = requestBusy || readOnly;
  compactContextButton.disabled =
    requestBusy || contextCompactionRunning || readOnly;
  clearContextSummaryButton.disabled =
    requestBusy ||
    contextCompactionRunning ||
    readOnly ||
    !hasCurrentContextSummary();
  const storageBusy = generating || storageOperationPending;
  const draftMode = sessionStorageDraft.mode;
  storageChange.disabled =
    storageBusy ||
    !sessionStorageDraftNeedsApply(sessionStorageDraft, activeSessionStorage);
  storageChange.textContent =
    !activeSessionStorage.available &&
    draftMode === (activeSessionStorage.isDefault ? "default" : "custom") &&
    (draftMode === "default" ||
      sessionStorageDraft.customPath.trim() === activeSessionStorage.path)
      ? "Retry Storage"
      : "Apply Storage Changes";
  storageReset.disabled = storageBusy || draftMode === "default";
  storageOpen.disabled = storageBusy || !activeSessionStorage.available;
  storageBrowse.disabled = storageBusy || draftMode !== "custom";
  storagePath.disabled = storageBusy || draftMode !== "custom";
  storageModeDefault.disabled = storageBusy;
  storageModeCustom.disabled = storageBusy;
  storageOperationStatus.setAttribute(
    "aria-busy",
    String(storageOperationPending),
  );
  sessionReadOnlyBanner.hidden = !readOnly;
  iterationsSetting.hidden = modeSelect.value !== "agent";
  sendButton.disabled = generating
    ? false
    : readOnly ||
      status !== "ready" ||
      !hasModel ||
      (messageInput.value.trim().length === 0 &&
        pendingAttachments.length === 0) ||
      contextOverBudget ||
      imageCapabilityMissing ||
      agentToolsUnsupported;
  const sendLabel = generating
    ? activeMode === "agent"
      ? "Stop agent"
      : "Stop generation"
    : modeSelect.value === "agent"
      ? "Run agent"
      : "Send message";
  const iconPath = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "path",
  );
  iconPath.setAttribute(
    "d",
    generating ? "M7 7h10v10H7z" : "M12 19V5M5 12l7-7 7 7",
  );
  sendButtonIcon.replaceChildren(iconPath);
  sendButton.classList.toggle("send-button--stop", generating);
  sendButton.title = sendLabel;
  sendButton.setAttribute("aria-label", sendLabel);
  newConversationButton.disabled = requestBusy;
  sessionNewButton.disabled = requestBusy;
  for (const button of chatForm.querySelectorAll<HTMLButtonElement>(
    "[data-attachment-action]",
  )) {
    button.disabled = requestBusy || readOnly;
  }
  renderSessions();
}

function renderSessionStorageDraft(): void {
  storageModeDefault.checked = sessionStorageDraft.mode === "default";
  storageModeCustom.checked = sessionStorageDraft.mode === "custom";
  if (storagePath.value !== sessionStorageDraft.customPath) {
    storagePath.value = sessionStorageDraft.customPath;
  }
  storageCustomFields.hidden = sessionStorageDraft.mode !== "custom";
  updateControls();
}

function renderSessionStorage(info: SessionStorageInfo): void {
  activeSessionStorage = info;
  sessionStorageAvailable = info.available;
  sessionStorageDraft = synchronizeSessionStorageDraft(
    sessionStorageDraft,
    info,
  );
  storageCurrent.textContent = info.path;
  storageCurrent.title = info.path;
  storageAvailability.textContent = info.available
    ? "Available"
    : "Unavailable";
  storageAvailability.classList.toggle(
    "storage-availability--error",
    !info.available,
  );
  storageStatus.textContent = info.available
    ? info.isDefault
      ? "Using VS Code global storage."
      : "Using a custom local directory."
    : info.error
      ? `Storage unavailable: ${info.error}`
      : "Storage is unavailable. Retry after the directory or partition is available.";
  storageStatus.classList.toggle(
    "session-storage__status--error",
    !info.available,
  );
  renderSessionStorageDraft();
}

function renderStorageOperation(
  state: SessionStorageOperationState,
  message?: string,
  info?: SessionStorageInfo,
): void {
  storageOperationPending = state === "started" || state === "progress";
  storageOperationStatus.hidden = !message && state !== "started";
  storageOperationStatus.textContent =
    message ?? (state === "started" ? "Applying storage changes…" : "");
  storageOperationStatus.className = "storage-operation-status";
  if (state === "failed") {
    storageOperationStatus.classList.add("storage-operation-status--error");
  } else if (state === "succeeded") {
    storageOperationStatus.classList.add("storage-operation-status--success");
  }
  if (state === "succeeded" && info) {
    activeSessionStorage = info;
    sessionStorageAvailable = info.available;
    sessionStorageDraft = createSessionStorageDraft(info);
    renderSessionStorage(info);
  } else {
    renderSessionStorageDraft();
  }
}

function renderSessions(): void {
  sessionList.replaceChildren();
  const query = sessionSearchQuery.trim().toLocaleLowerCase();
  const filtered = allSessions.filter((session) =>
    session.title.toLocaleLowerCase().includes(query),
  );
  sessionEmpty.hidden = filtered.length > 0;
  sessionEmpty.textContent =
    allSessions.length === 0 && !query
      ? "No conversations yet."
      : "No conversations match your search.";
  const groups = new Map<string, ChatSessionSummary[]>();
  const groupOrder = ["Today", "Yesterday", "Previous 7 days", "Older"];
  for (const session of filtered) {
    const group = sessionDateGroup(session.updatedAt);
    const entries = groups.get(group) ?? [];
    entries.push(session);
    groups.set(group, entries);
  }
  for (const group of groupOrder) {
    const entries = groups.get(group);
    if (!entries || entries.length === 0) {
      continue;
    }
    const headingItem = document.createElement("li");
    const heading = document.createElement("h3");
    heading.className = "session-group-heading";
    heading.textContent = group;
    headingItem.append(heading);
    sessionList.append(headingItem);
    for (const session of entries) {
      const item = document.createElement("li");
      item.className = "session-row";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "session-entry";
      button.title = `${session.title} · ${new Date(session.updatedAt).toLocaleString()}`;
      button.disabled =
        activeRequestId !== null ||
        status === "generating" ||
        session.id === currentSessionId;
      if (session.id === currentSessionId) {
        button.classList.add("session-entry--current");
        button.setAttribute("aria-current", "page");
      }

      const icon = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "svg",
      );
      icon.setAttribute("viewBox", "0 0 24 24");
      icon.setAttribute("aria-hidden", "true");
      icon.classList.add("session-entry__icon");
      const iconPath = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      iconPath.setAttribute("d", "M4 5h16v14H4zM8 9h8M8 13h5");
      icon.append(iconPath);

      const body = document.createElement("span");
      body.className = "session-entry__body";
      const title = document.createElement("span");
      title.className = "session-entry__title";
      title.textContent = session.title;
      const meta = document.createElement("span");
      meta.className = "session-entry__meta";
      const time = document.createElement("time");
      time.className = "session-entry__time";
      time.dateTime = new Date(session.updatedAt).toISOString();
      time.textContent = new Date(session.updatedAt).toLocaleDateString(
        undefined,
        {
          month: "short",
          day: "numeric",
        },
      );
      meta.append(time);
      if (session.readOnly) {
        const readonly = document.createElement("span");
        readonly.className = "session-entry__readonly";
        readonly.textContent = "Read-only";
        meta.append(readonly);
      }
      body.append(title, meta);
      button.append(icon, body);
      button.addEventListener("click", () => {
        if (activeRequestId) {
          return;
        }
        vscode.postMessage({
          type: "switchSession",
          sessionId: session.id,
        } satisfies WebviewRequest);
        setAuxiliaryPanel(sessionsPanel, sessionsToggle, false);
      });
      item.append(button, createSessionMenu(session));
      sessionList.append(item);
    }
  }
}

function sessionDateGroup(updatedAt: number): string {
  const date = new Date(updatedAt);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const sessionDay = new Date(date);
  sessionDay.setHours(0, 0, 0, 0);
  const daysAgo = Math.floor(
    (today.getTime() - sessionDay.getTime()) / 86_400_000,
  );
  if (daysAgo <= 0) {
    return "Today";
  }
  if (daysAgo === 1) {
    return "Yesterday";
  }
  if (daysAgo < 7) {
    return "Previous 7 days";
  }
  return "Older";
}

function createSessionMenu(session: ChatSessionSummary): HTMLDetailsElement {
  const menu = document.createElement("details");
  menu.className = "session-menu";
  const summary = document.createElement("summary");
  summary.title = "Session actions";
  summary.setAttribute("aria-label", `Actions for ${session.title}`);
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  for (const x of [5, 12, 19]) {
    const dot = document.createElementNS(
      "http://www.w3.org/2000/svg",
      "circle",
    );
    dot.setAttribute("cx", String(x));
    dot.setAttribute("cy", "12");
    dot.setAttribute("r", "1");
    icon.append(dot);
  }
  summary.append(icon);
  const actions = document.createElement("div");
  actions.className = "session-menu__items";
  const rename = document.createElement("button");
  rename.type = "button";
  rename.textContent = "Rename";
  rename.disabled = Boolean(session.readOnly);
  rename.addEventListener("click", () => {
    menu.open = false;
    renamingSessionId = session.id;
    sessionRenameInput.value = session.title;
    sessionRenameDialog.showModal();
    sessionRenameInput.focus();
    sessionRenameInput.select();
  });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Delete";
  remove.disabled =
    Boolean(session.readOnly) ||
    (session.id === currentSessionId &&
      (activeRequestId !== null || status === "generating"));
  remove.addEventListener("click", () => {
    menu.open = false;
    vscode.postMessage({
      type: "deleteSession",
      sessionId: session.id,
    } satisfies WebviewRequest);
  });
  actions.append(rename, remove);
  menu.append(summary, actions);
  return menu;
}

function requestNewSession(): void {
  setAuxiliaryPanel(sessionsPanel, sessionsToggle, false);
  vscode.postMessage({ type: "newConversation" } satisfies WebviewRequest);
}

function setAuxiliaryPanel(
  panel: HTMLDetailsElement,
  toggle: HTMLButtonElement,
  open: boolean,
): void {
  panel.open = open;
  toggle.setAttribute("aria-expanded", String(open));
}

function selectSettingsTab(tab: "inference" | "storage"): void {
  const inferenceSelected = tab === "inference";
  settingsInferenceTab.setAttribute("aria-selected", String(inferenceSelected));
  settingsInferenceTab.tabIndex = inferenceSelected ? 0 : -1;
  settingsInferencePanel.hidden = !inferenceSelected;
  settingsStorageTab.setAttribute("aria-selected", String(!inferenceSelected));
  settingsStorageTab.tabIndex = inferenceSelected ? -1 : 0;
  settingsStoragePanel.hidden = inferenceSelected;
}

function resizeMessageInput(): void {
  messageInput.style.height = "auto";
  const maxHeight = 140;
  const nextHeight = Math.min(messageInput.scrollHeight, maxHeight);
  messageInput.style.height = `${nextHeight}px`;
  messageInput.style.overflowY =
    messageInput.scrollHeight > maxHeight ? "auto" : "hidden";
}

function appendMessage(
  role: "user" | "assistant" | "tool" | "error",
  text: string,
  thinking = "",
  toolName?: string,
  toolPath?: string,
  attachments: AttachmentReference[] = [],
): HTMLLIElement {
  const item = document.createElement("li");
  item.className = `message message--${role}`;
  if (role === "user") {
    latestUserItem = item;
  }
  if (role === "assistant") {
    restoreLatestCopyButton();
    item.dataset.rawMarkdown = text;
    latestAssistantItem = item;
    const modelName = state.selectedModel || modelSelect.value;
    if (modelName) {
      const modelLabel = document.createElement("div");
      modelLabel.className = "message__model";
      modelLabel.append(createIcon("sparkle"));
      const modelText = document.createElement("span");
      modelText.textContent = modelName;
      modelLabel.append(modelText);
      item.append(modelLabel);
    }
  }
  if (role === "assistant" && thinking) {
    appendThinking(item, thinking);
  }
  if (role === "tool") {
    const details = document.createElement("details");
    details.className = "tool-card";
    const summary = document.createElement("summary");
    const name = document.createElement("span");
    name.className = "tool-card__name";
    name.textContent = toolName || "Tool result";
    const path = document.createElement("span");
    path.className = "tool-card__path";
    path.textContent = toolPath ?? "";
    summary.append(name, path);
    details.append(summary);
    const content = document.createElement("div");
    content.className = "tool-card__result message__content";
    renderMarkdown(content, text, copyText);
    details.append(content);
    item.append(details);
    messageList.append(item);
    placeExecutionStatus();
    scrollToLatest();
    return item;
  }
  const content = document.createElement("div");
  content.className = "message__content";
  if (role === "assistant") {
    renderMarkdown(content, text, copyText);
  } else {
    content.textContent = text;
  }
  item.append(content);
  if (attachments.length > 0) {
    item.append(createAttachmentChips(attachments, false));
  }
  if (role === "assistant") {
    const actions = document.createElement("div");
    actions.className = "message__actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "icon-button";
    copy.append(createIcon("copy"));
    copy.title = "Copy assistant response";
    copy.setAttribute("aria-label", "Copy assistant response");
    copy.disabled = !text;
    copy.addEventListener("click", () =>
      copyText(item.dataset.rawMarkdown ?? "", copy),
    );
    latestAssistantCopyButton = copy;
    actions.append(copy);
    item.append(actions);
  }
  messageList.append(item);
  placeExecutionStatus();
  scrollToLatest();
  return item;
}

async function copyText(
  text: string,
  button: HTMLButtonElement,
): Promise<void> {
  const previousTitle = button.title;
  const previousLabel = button.getAttribute("aria-label") ?? "Copy";
  let success = false;
  try {
    await navigator.clipboard.writeText(text);
    success = true;
  } catch {
    success = false;
  }
  button.replaceChildren(createIcon(success ? "check" : "copy"));
  button.title = success ? "Copied" : "Clipboard access is unavailable";
  button.setAttribute("aria-label", success ? "Copied" : "Copy failed");
  setTimeout(() => {
    if (!button.isConnected) {
      return;
    }
    button.replaceChildren(createIcon("copy"));
    button.title = previousTitle;
    button.setAttribute("aria-label", previousLabel);
  }, 1600);
}

function appendThinking(item: HTMLLIElement, thinking: string): void {
  let details = item.querySelector<HTMLDetailsElement>(".message__reasoning");
  if (!details) {
    details = document.createElement("details");
    details.className = "message__reasoning";
    const summary = document.createElement("summary");
    summary.textContent = "Reasoning";
    const pre = document.createElement("pre");
    pre.className = "message__thinking";
    details.append(summary, pre);
    const modelLabel = item.querySelector(".message__model");
    if (modelLabel) {
      modelLabel.after(details);
    } else {
      item.prepend(details);
    }
  }
  const pre = details.querySelector<HTMLPreElement>("pre");
  if (pre) {
    pre.textContent = thinking;
  }
}

function scrollToLatest(): void {
  const nearBottom =
    messageList.scrollHeight -
      messageList.scrollTop -
      messageList.clientHeight <
    100;
  if (nearBottom || activeRequestId) {
    messageList.scrollTop = messageList.scrollHeight;
  }
}

function createAttachmentChips(
  references: AttachmentReference[],
  removable: boolean,
): HTMLDivElement {
  const container = document.createElement("div");
  container.className = "attachment-chips";
  for (const reference of references) {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";
    chip.title = `${reference.name} · ${reference.kind} · ${formatBytes(reference.sizeBytes)}`;
    if (reference.kind === "image") {
      const previewButton = document.createElement("button");
      previewButton.type = "button";
      previewButton.className =
        "attachment-chip__name attachment-chip__name--image";
      previewButton.textContent = `IMG ${reference.name}`;
      previewButton.title = `Preview ${reference.name}`;
      previewButton.setAttribute(
        "aria-label",
        `Preview image ${reference.name}`,
      );
      previewButton.dataset.attachmentId = reference.id;
      previewButton.addEventListener("click", () => {
        const preview = attachmentPreviews.get(reference.id);
        if (preview) {
          const image = chip.querySelector<HTMLImageElement>("img");
          if (image) {
            image.hidden = !image.hidden;
          }
          return;
        }
        vscode.postMessage({
          type: "loadAttachmentPreview",
          attachmentId: reference.id,
        } satisfies WebviewRequest);
      });
      chip.append(previewButton);
      const preview = document.createElement("img");
      preview.className = "attachment-chip__preview";
      preview.alt = `Preview of ${reference.name}`;
      preview.dataset.attachmentId = reference.id;
      preview.hidden = true;
      const dataUri = attachmentPreviews.get(reference.id);
      if (dataUri) {
        preview.src = dataUri;
        preview.hidden = false;
      }
      chip.append(preview);
    } else {
      const label = document.createElement("span");
      label.className = "attachment-chip__name";
      const kindLabel = reference.kind === "folder" ? "DIR" : "FILE";
      label.textContent = `${kindLabel} ${reference.name}`;
      chip.append(label);
    }
    if (removable) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-chip__remove";
      remove.textContent = "×";
      remove.title = `Remove ${reference.name}`;
      remove.setAttribute("aria-label", `Remove attachment ${reference.name}`);
      remove.addEventListener("click", () => {
        vscode.postMessage({
          type: "removePendingAttachment",
          attachmentId: reference.id,
        } satisfies WebviewRequest);
      });
      chip.append(remove);
    }
    container.append(chip);
  }
  return container;
}

function renderPendingAttachments(): void {
  pendingAttachmentsElement.replaceChildren();
  pendingAttachmentsElement.hidden = pendingAttachments.length === 0;
  if (pendingAttachments.length > 0) {
    pendingAttachmentsElement.append(
      createAttachmentChips(pendingAttachments, true),
    );
  }
  updateControls();
}

function showAttachmentError(message: string): void {
  attachmentFeedback.textContent = message;
  attachmentFeedback.hidden = false;
}

function clearAttachmentError(): void {
  attachmentFeedback.textContent = "";
  attachmentFeedback.hidden = true;
}

function renderMentionSuggestions(): void {
  const normalized = mentionQuery.toLowerCase();
  const options: MentionOption[] = [];
  if (!normalized || "editor".includes(normalized)) {
    options.push({
      label: "@editor",
      description: "Attach active editor contents",
      action: { type: "editor" },
    });
  }
  if (!normalized || "selection".includes(normalized)) {
    options.push({
      label: "@selection",
      description: "Attach selected editor text",
      action: { type: "selection" },
    });
  }
  options.push(
    ...mentionOptions.filter(
      (option) =>
        option.label.toLowerCase().includes(normalized) ||
        option.description.toLowerCase().includes(normalized),
    ),
  );
  currentMentionOptions = options.slice(0, 10);
  mentionSelectedIndex = Math.min(
    mentionSelectedIndex,
    currentMentionOptions.length - 1,
  );
  mentionMenu.replaceChildren();
  for (const [index, option] of currentMentionOptions.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mention-menu__option";
    button.classList.toggle(
      "mention-menu__option--active",
      index === mentionSelectedIndex,
    );
    button.setAttribute("role", "option");
    button.setAttribute(
      "aria-selected",
      String(index === mentionSelectedIndex),
    );
    const label = document.createElement("span");
    label.className = "mention-menu__label";
    label.textContent = option.label;
    const description = document.createElement("span");
    description.className = "mention-menu__description";
    description.textContent = option.description;
    button.append(label, description);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => selectMention(index));
    mentionMenu.append(button);
  }
  mentionMenu.hidden = currentMentionOptions.length === 0;
}

function updateMentionSearch(): void {
  const cursor = messageInput.selectionStart;
  const prefix = messageInput.value.slice(0, cursor);
  const match = /(?:^|\s)@([^\s]*)$/.exec(prefix);
  if (!match) {
    mentionStart = -1;
    mentionMenu.hidden = true;
    return;
  }
  mentionStart = cursor - match[1].length - 1;
  if (mentionQuery !== match[1]) {
    mentionOptions = [];
  }
  mentionQuery = match[1];
  mentionSelectedIndex = 0;
  renderMentionSuggestions();
  if (mentionSearchTimer) {
    clearTimeout(mentionSearchTimer);
  }
  if (mentionQuery.length < 2) {
    return;
  }
  const query = mentionQuery;
  mentionSearchTimer = setTimeout(() => {
    mentionSearchTimer = undefined;
    vscode.postMessage({
      type: "searchWorkspaceAttachments",
      query,
    } satisfies WebviewRequest);
  }, 180);
}

function selectMention(index: number): void {
  const option = currentMentionOptions[index];
  if (!option || mentionStart < 0) {
    return;
  }
  const cursor = messageInput.selectionStart;
  messageInput.value =
    messageInput.value.slice(0, mentionStart) +
    messageInput.value.slice(cursor);
  messageInput.setSelectionRange(mentionStart, mentionStart);
  mentionMenu.hidden = true;
  if (option.action.type === "workspace") {
    vscode.postMessage({
      type: "attachWorkspacePath",
      candidate: option.action.candidate,
    } satisfies WebviewRequest);
  } else {
    vscode.postMessage({
      type:
        option.action.type === "editor"
          ? "attachActiveEditor"
          : "attachSelection",
    } satisfies WebviewRequest);
  }
  resizeMessageInput();
  updateControls();
  messageInput.focus();
}

function updateContextEstimate(): boolean {
  const prompt = messageInput.value.trim();
  const promptBytes = new TextEncoder().encode(
    `${state.systemPrompt}\n${prompt}`,
  ).byteLength;
  const attachmentsCost = pendingAttachments.reduce(
    (total, item) => total + item.estimatedContextCostTokens,
    0,
  );
  const estimatedTokens = Math.ceil(promptBytes / 3) + attachmentsCost;
  const outputReserve = Math.max(
    512,
    Math.min(state.numPredict ?? 512, Math.floor(state.numCtx / 2)),
  );
  const availableTokens = Math.max(0, state.numCtx - outputReserve);
  const overBudget = estimatedTokens > availableTokens;
  contextEstimate.textContent = `New turn ~${estimatedTokens.toLocaleString()} / ${availableTokens.toLocaleString()} tokens`;
  contextEstimate.title =
    "Approximate estimate for this message and attached context; image use varies by model and dimensions. Older history may be trimmed.";
  contextEstimate.classList.toggle("context-estimate--warning", overBudget);
  return overBudget;
}

function modelCapabilitySummary(): string {
  if (modelCapabilities.status === "unknown") {
    return "Capabilities: unknown";
  }
  const label = (name: string, value: boolean | undefined): string =>
    `${name} ${value === true ? "yes" : value === false ? "no" : "?"}`;
  return [
    "Capabilities:",
    label("completion", modelCapabilities.completion),
    label("vision", modelCapabilities.vision),
    label("tools", modelCapabilities.toolCalling),
    label("thinking", modelCapabilities.thinking),
    label("embeddings", modelCapabilities.embeddings),
  ].join(" · ");
}

function scheduleStreamRender(): void {
  if (streamRenderFrame !== null) {
    return;
  }
  streamRenderFrame = requestAnimationFrame(() => {
    streamRenderFrame = null;
    renderStreamedAssistant();
  });
}

function renderStreamedAssistant(): void {
  if (!streamedContent && !streamedThinking) {
    return;
  }
  if (!activeAssistantItem) {
    activeAssistantItem = appendMessage(
      "assistant",
      streamedContent,
      streamedThinking,
    );
    return;
  }
  activeAssistantItem.dataset.rawMarkdown = streamedContent;
  if (streamedThinking) {
    appendThinking(activeAssistantItem, streamedThinking);
  }
  const content =
    activeAssistantItem.querySelector<HTMLDivElement>(".message__content");
  if (content) {
    renderMarkdown(content, streamedContent, copyText);
  }
  if (latestAssistantCopyButton) {
    latestAssistantCopyButton.disabled = streamedContent.length === 0;
  }
}

function cancelStreamRender(): void {
  if (streamRenderFrame !== null) {
    cancelAnimationFrame(streamRenderFrame);
    streamRenderFrame = null;
  }
}

function isExtensionResponse(value: unknown): value is ExtensionResponse {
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

function isWebviewStateSnapshot(value: unknown): value is WebviewStateSnapshot {
  return (
    isRecord(value) &&
    isRecord(value.preferences) &&
    (value.preferences.mode === "chat" || value.preferences.mode === "agent") &&
    Array.isArray(value.sessions) &&
    value.sessions.every(isSessionSummary) &&
    typeof value.currentSessionId === "string" &&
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

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) {
    return "Unavailable";
  }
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
    interrupted: "Interrupted",
  };
  executionState.textContent = labels[phase] ?? "Idle";
  executionState.dataset.phase = phase;
  executionState.hidden = phase === "idle";
  placeExecutionStatus();
}

function placeExecutionStatus(): void {
  const assistantFollowsUser =
    latestAssistantItem !== null &&
    latestUserItem !== null &&
    Boolean(
      latestUserItem.compareDocumentPosition(latestAssistantItem) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  const anchor = assistantFollowsUser ? latestAssistantItem : latestUserItem;
  const hasAnchor = anchor !== null && messageList.contains(anchor);
  const isVisible = hasAnchor && !(executionState.hidden && agentStatus.hidden);
  executionStatus.hidden = !isVisible;
  if (
    anchor &&
    messageList.contains(anchor) &&
    anchor.nextSibling !== executionStatus
  ) {
    messageList.insertBefore(executionStatus, anchor.nextSibling);
  }
  if (
    isVisible &&
    anchor === latestAssistantItem &&
    latestAssistantCopyButton
  ) {
    executionStatus.append(latestAssistantCopyButton);
  } else {
    restoreLatestCopyButton();
  }
}

function restoreLatestCopyButton(): void {
  if (latestAssistantCopyButton?.parentElement !== executionStatus) {
    return;
  }
  const actions =
    latestAssistantItem?.querySelector<HTMLDivElement>(".message__actions");
  actions?.append(latestAssistantCopyButton);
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
      `${speedLabel}: ${
        metrics.generationTokensPerSecond === undefined
          ? "Unavailable"
          : `${metrics.generationTokensPerSecond.toFixed(2)} tokens/s`
      }`,
      `Prompt evaluation duration: ${formatDuration(metrics.promptEvaluationMs)}`,
      `Prompt evaluation speed: ${
        metrics.promptTokensPerSecond === undefined
          ? "Unavailable"
          : `${metrics.promptTokensPerSecond.toFixed(2)} tokens/s`
      }`,
      `Model loading duration: ${formatDuration(metrics.modelLoadMs)}`,
      `Agent iterations: ${metrics.iterations}`,
      `Executed tools: ${metrics.executedTools}`,
      `Context utilization: ${
        metrics.contextUtilization === undefined
          ? "Unavailable"
          : `${(metrics.contextUtilization * 100).toFixed(1)}% (based on prompt token count)`
      }`,
    ];
    inspectorMetrics.textContent = rows.join("\n");
  }
  inspectorTimeline.textContent =
    events.length > 0
      ? events
          .map(
            (item) =>
              `${item.timestamp}${item.iteration === undefined ? "" : ` · iteration ${item.iteration}`} · ${item.type}: ${item.summary}` +
              (item.details === undefined
                ? ""
                : `\n${JSON.stringify(item.details, null, 2)}`),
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
  approvalOperation.textContent = `${approval.operation} requested by ${approval.toolName}`;
  approvalPath.textContent = approval.targetPath;
  approvalDiff.textContent = approval.diff;
  approvalPanel.hidden = false;
  approveButton.disabled = false;
  rejectButton.disabled = false;
}

function applyStateSnapshot(snapshot: WebviewStateSnapshot): void {
  cancelStreamRender();
  if (currentSessionId !== snapshot.currentSessionId) {
    attachmentPreviews.clear();
  }
  sessions = snapshot.sessions;
  allSessions = snapshot.sessions;
  currentSessionId = snapshot.currentSessionId;
  sessionReadOnly = snapshot.sessionReadOnly;
  pendingAttachments = snapshot.pendingAttachments;
  modelCapabilities = snapshot.modelCapabilities ?? { status: "unknown" };
  modelCapabilitiesElement.textContent = modelCapabilitySummary();
  modelCapabilitiesElement.title = modelCapabilitiesElement.textContent;
  renderSessionStorage(snapshot.sessionStorage);
  state = {
    ...snapshot.preferences,
    chatConversation: snapshot.chatConversation,
    agentConversation: snapshot.agentConversation,
  };
  contextLength.value = String(state.numCtx);
  temperatureInput.value =
    state.temperature === undefined ? "" : String(state.temperature);
  maxOutput.value =
    state.numPredict === undefined ? "" : String(state.numPredict);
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
    }
  }

  restoreLatestCopyButton();
  messageList.replaceChildren();
  latestUserItem = null;
  latestAssistantItem = null;
  latestAssistantCopyButton = null;
  const messages = [
    ...state.chatConversation.map((message) => ({
      ...message,
      mode: "chat" as const,
    })),
    ...state.agentConversation.map((message) => ({
      ...message,
      mode: "agent" as const,
    })),
  ].sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0));
  for (const message of messages) {
    if (message.role === "system") {
      continue;
    }
    appendMessage(
      message.role === "tool" ? "tool" : message.role,
      message.content,
      message.thinking,
      message.role === "tool" ? message.name : undefined,
      undefined,
      message.attachments,
    );
  }
  renderPendingAttachments();

  const execution: ActiveExecutionSnapshot | undefined =
    snapshot.activeExecution;
  activeRequestId = execution?.active ? execution.requestId : null;
  activeInspectorRequestId = execution?.requestId ?? null;
  streamedContent = execution?.streamedContent ?? "";
  streamedThinking = execution?.streamedThinking ?? "";
  activeAssistantItem = null;
  if (
    execution &&
    (execution.active ||
      execution.phase === "cancelled" ||
      execution.phase === "failed")
  ) {
    if (streamedContent || streamedThinking) {
      activeAssistantItem = appendMessage(
        "assistant",
        streamedContent,
        streamedThinking,
      );
    }
  }
  if (execution) {
    renderInspector(execution.inspector);
  } else if (snapshot.lastInspector) {
    activeInspector = undefined;
    inspectorContent.textContent =
      "The exact request payload was not persisted.";
    renderInspector(snapshot.lastInspector);
  } else if (
    snapshot.executionStatus === "running" ||
    snapshot.executionStatus === "awaiting-approval"
  ) {
    activeInspector = undefined;
    inspectorContent.textContent =
      "The previous execution was active in another window.";
    inspectorMetrics.textContent =
      "Metrics unavailable until this session becomes writable.";
    inspectorTimeline.textContent =
      "Execution is active in another VS Code window.";
    updateExecutionState(
      snapshot.executionStatus === "awaiting-approval"
        ? "awaiting-approval"
        : "processing-request",
    );
  } else {
    activeInspector = undefined;
    inspectorContent.textContent = "No request submitted yet.";
    inspectorMetrics.textContent = "No request metrics yet.";
    inspectorTimeline.textContent = "No execution events yet.";
    updateExecutionState(
      snapshot.executionStatus === "interrupted"
        ? "interrupted"
        : snapshot.executionStatus === "completed" ||
            snapshot.executionStatus === "cancelled" ||
            snapshot.executionStatus === "failed"
          ? snapshot.executionStatus
          : "idle",
    );
  }
  agentStatus.hidden = !activeRequestId || activeMode !== "agent";
  placeExecutionStatus();
  renderApproval(snapshot.pendingApproval);
  if (snapshot.sessionStorage.available) {
    setStatus(snapshot.status);
  } else {
    setStatus(
      "error",
      snapshot.sessionStorage.error ?? "Session storage is unavailable.",
    );
  }
  renderSessions();
  scrollToLatest();
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (!isExtensionResponse(data)) {
    return;
  }

  if (data.type === "stateSync" || data.type === "sessionLoaded") {
    applyStateSnapshot(data.state);
  } else if (data.type === "sessionStorageInfo") {
    renderSessionStorage(data.info);
  } else if (data.type === "sessionStoragePathSelected") {
    sessionStorageDraft = updateSessionStoragePath(
      sessionStorageDraft,
      data.path,
    );
    renderSessionStorageDraft();
  } else if (data.type === "sessionStorageOperation") {
    renderStorageOperation(data.state, data.message, data.info);
  } else if (data.type === "sessions" || data.type === "sessionsUpdated") {
    if (data.type === "sessions") {
      sessions = data.sessions;
      allSessions = data.sessions;
    } else {
      if (data.query === sessionSearchQuery) {
        sessions = data.sessions;
      }
      if (data.query === "") {
        allSessions = data.sessions;
      }
    }
    currentSessionId = data.currentSessionId;
    renderSessions();
  } else if (data.type === "sessionError") {
    showSessionError(data.message);
  } else if (data.type === "attachmentsUpdated") {
    if (data.sessionId === currentSessionId) {
      pendingAttachments = data.attachments;
      clearAttachmentError();
      renderPendingAttachments();
    }
  } else if (data.type === "attachmentError") {
    showAttachmentError(data.message);
  } else if (data.type === "attachmentPreview") {
    attachmentPreviews.set(data.attachmentId, data.dataUri);
    for (const image of document.querySelectorAll<HTMLImageElement>(
      ".attachment-chip__preview",
    )) {
      if (image.dataset.attachmentId === data.attachmentId) {
        image.src = data.dataUri;
        image.hidden = false;
      }
    }
  } else if (data.type === "workspaceAttachmentSuggestions") {
    if (data.query === mentionQuery && !mentionMenu.hidden) {
      mentionOptions = data.candidates.map((candidate) => ({
        label: candidate.path,
        description:
          candidate.kind === "folder" ? "Attach folder tree" : "Attach file",
        action: { type: "workspace", candidate },
      }));
      renderMentionSuggestions();
    }
  } else if (data.type === "modelCapabilities") {
    if (data.model === modelSelect.value) {
      modelCapabilities = data.capabilities;
      modelCapabilitiesElement.textContent = modelCapabilitySummary();
      modelCapabilitiesElement.title = modelCapabilitiesElement.textContent;
      updateControls();
    }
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
      vscode.postMessage({
        type: "getModelCapabilities",
        model: modelSelect.value,
      } satisfies WebviewRequest);
    }
    updateControls();
  } else if (data.type === "chatChunk") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    streamedContent += data.content;
    streamedThinking += data.thinking;
    scheduleStreamRender();
  } else if (data.type === "chatDone") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    state.chatConversation.push({
      role: "assistant",
      content: streamedContent,
      thinking: streamedThinking || undefined,
    });
    saveState();
    finishActiveRequest();
  } else if (data.type === "agentDone") {
    if (data.requestId !== activeRequestId) {
      return;
    }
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
    if (data.requestId !== activeRequestId) {
      return;
    }
    state.agentConversation = data.messages.filter(
      (message) => message.role !== "system",
    );
    saveState();
  } else if (data.type === "chatError") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    appendMessage("error", `Error: ${data.message}`);
    finishActiveRequest();
  } else if (data.type === "chatCancelled") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    appendMessage("assistant", "Generation cancelled.");
    finishActiveRequest();
  } else if (data.type === "agentStatus") {
    if (data.status.requestId !== activeRequestId) {
      return;
    }
    agentStatus.hidden = false;
    agentStatus.textContent =
      `${data.status.operation}: ${data.status.toolName} · ${data.status.targetPath} · ` +
      `iteration ${data.status.iteration}`;
    placeExecutionStatus();
  } else if (data.type === "toolApproval") {
    if (data.approval.requestId !== activeRequestId) {
      return;
    }
    renderApproval(data.approval);
  } else if (data.type === "toolResult") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    const outcome =
      data.approved === null
        ? "completed"
        : data.approved
          ? "approved"
          : "rejected / no changes";
    appendMessage(
      "tool",
      `${outcome}\n${data.result}`,
      "",
      data.toolName,
      data.targetPath,
    );
  } else if (data.type === "requestInspector") {
    if (data.requestId !== activeRequestId) {
      return;
    }
    activeInspectorRequestId = data.requestId;
    inspectorContent.textContent = JSON.stringify(data.request, null, 2);
  }
  updateControls();
});

function finishActiveRequest(): void {
  cancelStreamRender();
  renderStreamedAssistant();
  activeRequestId = null;
  activeAssistantItem = null;
  activeApproval = null;
  streamedContent = "";
  streamedThinking = "";
  approvalPanel.hidden = true;
  agentStatus.hidden = true;
  placeExecutionStatus();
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
  if (!input.value.trim()) {
    return undefined;
  }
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
  if (!activeApproval) {
    return;
  }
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

messageInput.addEventListener("input", () => {
  resizeMessageInput();
  updateMentionSearch();
  updateControls();
});
messageInput.addEventListener("keydown", (event) => {
  if (!mentionMenu.hidden) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      mentionSelectedIndex =
        (mentionSelectedIndex + direction + currentMentionOptions.length) %
        currentMentionOptions.length;
      renderMentionSuggestions();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      selectMention(mentionSelectedIndex);
      return;
    }
    if (event.key === "Escape") {
      mentionMenu.hidden = true;
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!sendButton.disabled) {
      chatForm.requestSubmit();
    }
  }
});

modelSelect.addEventListener("change", () => {
  state.selectedModel =
    modelSelect.value &&
    models.some((model) => model.name === modelSelect.value)
      ? modelSelect.value
      : undefined;
  saveState();
  if (modelSelect.value) {
    modelCapabilities = { status: "unknown" };
    modelCapabilitiesElement.textContent = modelCapabilitySummary();
    vscode.postMessage({
      type: "getModelCapabilities",
      model: modelSelect.value,
    } satisfies WebviewRequest);
  }
  updateControls();
});

modeSelect.addEventListener("change", () => {
  state.mode = modeSelect.value === "agent" ? "agent" : "chat";
  activeMode = state.mode;
  saveState();
  updateControls();
});

refreshButton.addEventListener("click", () => {
  modelMenu.open = false;
  vscode.postMessage({ type: "getModels" } satisfies WebviewRequest);
});

sessionsToggle.addEventListener("click", () => {
  const open = !sessionsPanel.open;
  setAuxiliaryPanel(sessionsPanel, sessionsToggle, open);
  if (open) {
    setAuxiliaryPanel(settingsPanel, settingsToggle, false);
    setAuxiliaryPanel(inspectorPanel, inspectorToggle, false);
    vscode.postMessage({ type: "listSessions" } satisfies WebviewRequest);
  }
});

sessionSearch.addEventListener("input", () => {
  sessionSearchQuery = sessionSearch.value;
  renderSessions();
  if (sessionSearchTimer) {
    clearTimeout(sessionSearchTimer);
  }
  sessionSearchTimer = setTimeout(() => {
    sessionSearchTimer = undefined;
    vscode.postMessage({
      type: "searchSessions",
      query: sessionSearchQuery,
    } satisfies WebviewRequest);
  }, 180);
});

sessionRenameDialog.addEventListener("close", () => {
  const sessionId = renamingSessionId;
  renamingSessionId = null;
  const title = sessionRenameInput.value.trim();
  if (
    sessionRenameDialog.returnValue === "rename" &&
    sessionId &&
    title.length > 0 &&
    title.length <= 80
  ) {
    vscode.postMessage({
      type: "renameSession",
      sessionId,
      title,
    } satisfies WebviewRequest);
  }
});

settingsInferenceTab.addEventListener("click", () =>
  selectSettingsTab("inference"),
);
settingsStorageTab.addEventListener("click", () =>
  selectSettingsTab("storage"),
);
for (const [tab, name] of [
  [settingsInferenceTab, "inference"],
  [settingsStorageTab, "storage"],
] as const) {
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const next = name === "inference" ? "storage" : "inference";
    selectSettingsTab(next);
    (next === "inference" ? settingsInferenceTab : settingsStorageTab).focus();
  });
}

settingsToggle.addEventListener("click", () => {
  const open = !settingsPanel.open;
  setAuxiliaryPanel(settingsPanel, settingsToggle, open);
  if (open) {
    setAuxiliaryPanel(sessionsPanel, sessionsToggle, false);
    setAuxiliaryPanel(inspectorPanel, inspectorToggle, false);
  }
});

inspectorToggle.addEventListener("click", () => {
  const open = !inspectorPanel.open;
  setAuxiliaryPanel(inspectorPanel, inspectorToggle, open);
  if (open) {
    setAuxiliaryPanel(sessionsPanel, sessionsToggle, false);
    setAuxiliaryPanel(settingsPanel, settingsToggle, false);
  }
});

sessionsClose.addEventListener("click", () =>
  setAuxiliaryPanel(sessionsPanel, sessionsToggle, false),
);
settingsClose.addEventListener("click", () =>
  setAuxiliaryPanel(settingsPanel, settingsToggle, false),
);
inspectorClose.addEventListener("click", () =>
  setAuxiliaryPanel(inspectorPanel, inspectorToggle, false),
);

sendButton.addEventListener("click", (event) => {
  if (!activeRequestId) {
    return;
  }
  event.preventDefault();
  vscode.postMessage({
    type: "cancel",
    requestId: activeRequestId,
  } satisfies WebviewRequest);
});

newConversationButton.addEventListener("click", requestNewSession);
sessionNewButton.addEventListener("click", requestNewSession);

approveButton.addEventListener("click", () => submitApproval(true));
rejectButton.addEventListener("click", () => submitApproval(false));

attachmentMenu.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const button = target.closest<HTMLButtonElement>("[data-attachment-action]");
  const action = button?.dataset.attachmentAction;
  if (
    action !== "attachFiles" &&
    action !== "attachImages" &&
    action !== "attachFolder" &&
    action !== "attachActiveEditor" &&
    action !== "attachSelection" &&
    action !== "attachClipboardText"
  ) {
    return;
  }
  attachmentMenu.open = false;
  clearAttachmentError();
  vscode.postMessage({ type: action } satisfies WebviewRequest);
});

async function postDroppedFiles(files: FileList | File[]): Promise<void> {
  const chosen = Array.from(files);
  if (chosen.length === 0) {
    return;
  }
  if (chosen.length > 4) {
    showAttachmentError("Drop no more than four files at a time.");
    return;
  }
  try {
    const data = await Promise.all(
      chosen.map(async (file) => {
        if (file.size === 0 || file.size > 4 * 1024 * 1024) {
          throw new Error(
            `"${file.name}" is empty or exceeds the 4 MiB attachment limit.`,
          );
        }
        const reader = new FileReader();
        const base64 = await new Promise<string>((resolve, reject) => {
          reader.onerror = () =>
            reject(new Error(`Unable to read "${file.name}".`));
          reader.onload = () => {
            if (typeof reader.result !== "string") {
              reject(new Error(`Unable to read "${file.name}".`));
              return;
            }
            const comma = reader.result.indexOf(",");
            resolve(comma < 0 ? "" : reader.result.slice(comma + 1));
          };
          reader.readAsDataURL(file);
        });
        return {
          name: file.name,
          mediaType: file.type || "application/octet-stream",
          dataBase64: base64,
        };
      }),
    );
    clearAttachmentError();
    vscode.postMessage({
      type: "attachDroppedFiles",
      files: data,
    } satisfies WebviewRequest);
  } catch (error) {
    showAttachmentError(
      error instanceof Error ? error.message : "Unable to read dropped files.",
    );
  }
}

messageInput.addEventListener("paste", (event) => {
  const files = Array.from(event.clipboardData?.files ?? []).filter((file) =>
    file.type.startsWith("image/"),
  );
  if (files.length === 0) {
    return;
  }
  event.preventDefault();
  void postDroppedFiles(files);
});

chatForm.addEventListener("dragover", (event) => {
  if (event.dataTransfer?.files.length) {
    event.preventDefault();
  }
});
chatForm.addEventListener("drop", (event) => {
  const files = event.dataTransfer?.files;
  if (!files?.length) {
    return;
  }
  event.preventDefault();
  void postDroppedFiles(files);
});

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

storageModeDefault.addEventListener("change", () => {
  sessionStorageDraft = updateSessionStorageMode(
    sessionStorageDraft,
    "default",
  );
  renderSessionStorageDraft();
});
storageModeCustom.addEventListener("change", () => {
  sessionStorageDraft = updateSessionStorageMode(sessionStorageDraft, "custom");
  renderSessionStorageDraft();
});
storagePath.addEventListener("input", () => {
  sessionStorageDraft = updateSessionStoragePath(
    sessionStorageDraft,
    storagePath.value,
  );
  renderSessionStorageDraft();
});
storageBrowse.addEventListener("click", () => {
  vscode.postMessage({ type: "browseSessionStorage" } satisfies WebviewRequest);
});
storageChange.addEventListener("click", () => {
  vscode.postMessage({
    type: "changeSessionStorage",
    isDefault: sessionStorageDraft.mode === "default",
    path: sessionStorageDraft.customPath,
  } satisfies WebviewRequest);
});
storageOpen.addEventListener("click", () => {
  vscode.postMessage({ type: "openSessionStorage" } satisfies WebviewRequest);
});
storageReset.addEventListener("click", () => {
  sessionStorageDraft = updateSessionStorageMode(
    sessionStorageDraft,
    "default",
  );
  renderSessionStorageDraft();
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (activeRequestId) {
    return;
  }
  if (
    status !== "ready" ||
    activeRequestId ||
    !modelSelect.value ||
    !models.some((model) => model.name === modelSelect.value)
  ) {
    return;
  }
  const text = messageInput.value.trim();
  if (!text && pendingAttachments.length === 0) {
    return;
  }
  const attachmentIds = pendingAttachments.map((item) => item.id);
  const submittedAttachments = [...pendingAttachments];

  activeMode = modeSelect.value === "agent" ? "agent" : "chat";
  const requestId = createRequestId();
  activeRequestId = requestId;
  activeInspectorRequestId = requestId;
  activeInspector = undefined;
  streamedContent = "";
  streamedThinking = "";
  activeAssistantItem = null;
  messageInput.value = "";
  resizeMessageInput();
  setStatus("generating");
  saveState();

  if (activeMode === "chat") {
    state.chatConversation.push({
      role: "user",
      content: text,
      ...(submittedAttachments.length > 0
        ? { attachments: submittedAttachments }
        : {}),
    });
    appendMessage("user", text, "", undefined, undefined, submittedAttachments);
    const messages: ConversationMessage[] = [];
    if (state.systemPrompt.trim()) {
      messages.push({ role: "system", content: state.systemPrompt.trim() });
    }
    messages.push({ role: "user", content: text });
    const payload: ChatRequestPayload = {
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
      attachmentIds,
    } satisfies WebviewRequest);
  } else {
    state.agentConversation.push({
      role: "user",
      content: text,
      ...(submittedAttachments.length > 0
        ? { attachments: submittedAttachments }
        : {}),
    });
    appendMessage("user", text, "", undefined, undefined, submittedAttachments);
    const messages: AgentMessage[] = [];
    if (state.systemPrompt.trim()) {
      messages.push({ role: "system", content: state.systemPrompt.trim() });
    }
    messages.push({ role: "user", content: text });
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
      attachmentIds,
    } satisfies WebviewRequest);
  }
});

vscode.postMessage({ type: "webviewReady" } satisfies WebviewRequest);
