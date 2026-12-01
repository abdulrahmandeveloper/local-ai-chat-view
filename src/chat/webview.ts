import type { AgentMessage, PendingToolApproval } from "../agent/types/agent.types";
import type { AttachmentReference, ModelCapabilities } from "../attachments/types/attachment.types";
import type { ChatPayload } from "../integrations/ollama/types/payload.types";
import type {
  AgentPayload,
  ChatRequestPayload,
} from "./shared/protocol/types/request.types";
import type { ExtensionResponse } from "./shared/protocol/types/response.types";
import type { WebviewController } from "./webview/controllers/WebviewController";
import { isRecord } from "./shared/utilities/isRecord";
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
import type { ChatViewState, MentionOption, ModelInfo } from "./webview/types/webviewState.types";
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

export function mountChatView(controller: WebviewController) {
  let attachmentPreviews = new Map<string, string>();
  let mentionOptions: MentionOption[] = [];
  let mentionQuery = "";
  let mentionStart = -1;
  let mentionSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let mentionSelectedIndex = 0;
  let currentMentionOptions: MentionOption[] = [];
  let activeAssistantItem: HTMLLIElement | null = null;
  let latestUserItem: HTMLLIElement | null = null;
  let latestAssistantItem: HTMLLIElement | null = null;
  let latestAssistantCopyButton: HTMLButtonElement | null = null;
  let currentContextMemory: ContextMemory | undefined;
  let contextCompactionRunning = false;
  let streamRenderFrame: number | null = null;
  let sessionStorageDraft: SessionStorageDraft =
    createSessionStorageDraft(controller.state.sessionStorage);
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

  contextLength.value = String(controller.state.numCtx);
  temperatureInput.value =
    controller.state.temperature === undefined ? "" : String(controller.state.temperature);
  maxOutput.value =
    controller.state.numPredict === undefined ? "" : String(controller.state.numPredict);
  maxIterations.value = String(controller.state.maxIterations);
  autoCompactContext.checked = controller.state.autoCompactContext !== false;
  compactionThreshold.value = String(
    controller.state.contextCompactionThreshold ?? DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
  );
  reservedOutputTokens.value = String(
    controller.state.reservedOutputTokens ?? DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
  );
  summaryTokenBudget.value = String(
    controller.state.summaryTokenBudget ?? DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
  );
  reasoningEffort.value = controller.state.reasoningEffort ?? "";
  systemPrompt.value = controller.state.systemPrompt;
  historyEnabled.checked = controller.state.historyEnabled;
  modeSelect.value = controller.state.mode;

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
    if (controller.state.sessionReadOnly) {
      return;
    }
    const preferences: ChatPreferences = {
      ...(controller.state.selectedModel ? { selectedModel: controller.state.selectedModel } : {}),
      mode: controller.state.mode,
      systemPrompt: controller.state.systemPrompt,
      numCtx: controller.state.numCtx,
      ...(controller.state.temperature === undefined
        ? {}
        : { temperature: controller.state.temperature }),
      ...(controller.state.numPredict === undefined ? {} : { numPredict: controller.state.numPredict }),
      ...(controller.state.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: controller.state.reasoningEffort }),
      autoCompactContext: controller.state.autoCompactContext !== false,
      contextCompactionThreshold:
        controller.state.contextCompactionThreshold ?? DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
      reservedOutputTokens:
        controller.state.reservedOutputTokens ?? DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
      summaryTokenBudget:
        controller.state.summaryTokenBudget ?? DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
      historyEnabled: controller.state.historyEnabled,
      maxIterations: controller.state.maxIterations,
    };
    controller.send({
      type: "updatePreferences",
      preferences,
    });
  }

  function setStatus(nextStatus: ChatStatus, message?: string): void {
    controller.state.status = nextStatus;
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
      generating: controller.state.activeMode === "agent" ? "Agent working..." : "Generating...",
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

    if (controller.state.mode === "chat") {
      return Boolean(currentContextMemory.chat?.text?.trim());
    }

    return currentContextMemory.agent.some((summary) =>
      Boolean(summary.text?.trim()),
    );
  }

  function updateControls(): void {
    const generating = controller.state.activeRequestId !== null;
    const requestBusy = generating || controller.state.status === "generating";
    const readOnly = controller.state.sessionReadOnly || !controller.state.sessionStorage.available;
    const hasModel = controller.state.models.some((model) => model.name === modelSelect.value);
    const contextOverBudget = updateContextEstimate();
    const imageCapabilityMissing =
      controller.state.pendingAttachments.some((item) => item.kind === "image") &&
      controller.state.modelCapabilities.vision !== true;
    const agentToolsUnsupported =
      modeSelect.value === "agent" &&
      controller.state.modelCapabilities.status === "known" &&
      controller.state.modelCapabilities.toolCalling === false;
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
      !sessionStorageDraftNeedsApply(sessionStorageDraft, controller.state.sessionStorage);
    storageChange.textContent =
      !controller.state.sessionStorage.available &&
      draftMode === (controller.state.sessionStorage.isDefault ? "default" : "custom") &&
      (draftMode === "default" ||
        sessionStorageDraft.customPath.trim() === controller.state.sessionStorage.path)
        ? "Retry Storage"
        : "Apply Storage Changes";
    storageReset.disabled = storageBusy || draftMode === "default";
    storageOpen.disabled = storageBusy || !controller.state.sessionStorage.available;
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
        controller.state.status !== "ready" ||
        !hasModel ||
        (messageInput.value.trim().length === 0 &&
          controller.state.pendingAttachments.length === 0) ||
        contextOverBudget ||
        imageCapabilityMissing ||
        agentToolsUnsupported;
    const sendLabel = generating
      ? controller.state.activeMode === "agent"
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
    controller.state.sessionStorage = info;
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
    operation: SessionStorageOperationState,
    message?: string,
    info?: SessionStorageInfo,
  ): void {
    storageOperationPending = operation === "started" || operation === "progress";
    storageOperationStatus.hidden = !message && operation !== "started";
    storageOperationStatus.textContent =
      message ?? (operation === "started" ? "Applying storage changes…" : "");
    storageOperationStatus.className = "storage-operation-status";
    if (operation === "failed") {
      storageOperationStatus.classList.add("storage-operation-status--error");
    } else if (operation === "succeeded") {
      storageOperationStatus.classList.add("storage-operation-status--success");
    }
    if (operation === "succeeded" && info) {
      sessionStorageDraft = createSessionStorageDraft(info);
      renderSessionStorage(info);
    } else {
      renderSessionStorageDraft();
    }
  }

  function renderSessions(): void {
    sessionList.replaceChildren();
    const query = sessionSearchQuery.trim().toLocaleLowerCase();
    const filtered = controller.state.sessions.filter((session) =>
      session.title.toLocaleLowerCase().includes(query),
    );
    sessionEmpty.hidden = filtered.length > 0;
    sessionEmpty.textContent =
      controller.state.sessions.length === 0 && !query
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
          controller.state.activeRequestId !== null ||
          controller.state.status === "generating" ||
          session.id === controller.state.currentSessionId;
        if (session.id === controller.state.currentSessionId) {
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
          if (controller.state.activeRequestId) {
            return;
          }
          controller.send({
            type: "switchSession",
            sessionId: session.id,
          });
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
      (session.id === controller.state.currentSessionId &&
        (controller.state.activeRequestId !== null || controller.state.status === "generating"));
    remove.addEventListener("click", () => {
      menu.open = false;
      controller.send({
        type: "deleteSession",
        sessionId: session.id,
      });
    });
    actions.append(rename, remove);
    menu.append(summary, actions);
    return menu;
  }

  function requestNewSession(): void {
    setAuxiliaryPanel(sessionsPanel, sessionsToggle, false);
    controller.send({ type: "newConversation" });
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
      const modelName = controller.state.selectedModel || modelSelect.value;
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
    if (nearBottom || controller.state.activeRequestId) {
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
          controller.send({
            type: "loadAttachmentPreview",
            attachmentId: reference.id,
          });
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
          controller.send({
            type: "removePendingAttachment",
            attachmentId: reference.id,
          });
        });
        chip.append(remove);
      }
      container.append(chip);
    }
    return container;
  }

  function renderPendingAttachments(): void {
    pendingAttachmentsElement.replaceChildren();
    pendingAttachmentsElement.hidden = controller.state.pendingAttachments.length === 0;
    if (controller.state.pendingAttachments.length > 0) {
      pendingAttachmentsElement.append(
        createAttachmentChips(controller.state.pendingAttachments, true),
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
      controller.send({
        type: "searchWorkspaceAttachments",
        query,
      });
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
      controller.send({
        type: "attachWorkspacePath",
        candidate: option.action.candidate,
      });
    } else {
      controller.send({
        type:
          option.action.type === "editor"
            ? "attachActiveEditor"
            : "attachSelection",
      });
    }
    resizeMessageInput();
    updateControls();
    messageInput.focus();
  }

  function updateContextEstimate(): boolean {
    const prompt = messageInput.value.trim();
    const promptBytes = new TextEncoder().encode(
      `${controller.state.systemPrompt}\n${prompt}`,
    ).byteLength;
    const attachmentsCost = controller.state.pendingAttachments.reduce(
      (total, item) => total + item.estimatedContextCostTokens,
      0,
    );
    const estimatedTokens = Math.ceil(promptBytes / 3) + attachmentsCost;
    const outputReserve = Math.max(
      512,
      Math.min(controller.state.numPredict ?? 512, Math.floor(controller.state.numCtx / 2)),
    );
    const availableTokens = Math.max(0, controller.state.numCtx - outputReserve);
    const overBudget = estimatedTokens > availableTokens;
    contextEstimate.textContent = `New turn ~${estimatedTokens.toLocaleString()} / ${availableTokens.toLocaleString()} tokens`;
    contextEstimate.title =
      "Approximate estimate for this message and attached context; image use varies by model and dimensions. Older history may be trimmed.";
    contextEstimate.classList.toggle("context-estimate--warning", overBudget);
    return overBudget;
  }

  function modelCapabilitySummary(): string {
    if (controller.state.modelCapabilities.status === "unknown") {
      return "Capabilities: unknown";
    }
    const label = (name: string, value: boolean | undefined): string =>
      `${name} ${value === true ? "yes" : value === false ? "no" : "?"}`;
    return [
      "Capabilities:",
      label("completion", controller.state.modelCapabilities.completion),
      label("vision", controller.state.modelCapabilities.vision),
      label("tools", controller.state.modelCapabilities.toolCalling),
      label("thinking", controller.state.modelCapabilities.thinking),
      label("embeddings", controller.state.modelCapabilities.embeddings),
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
    if (!controller.state.streamedContent && !controller.state.streamedThinking) {
      return;
    }
    if (!activeAssistantItem) {
      activeAssistantItem = appendMessage(
        "assistant",
        controller.state.streamedContent,
        controller.state.streamedThinking,
      );
      return;
    }
    activeAssistantItem.dataset.rawMarkdown = controller.state.streamedContent;
    if (controller.state.streamedThinking) {
      appendThinking(activeAssistantItem, controller.state.streamedThinking);
    }
    const content =
      activeAssistantItem.querySelector<HTMLDivElement>(".message__content");
    if (content) {
      renderMarkdown(content, controller.state.streamedContent, copyText);
    }
    if (latestAssistantCopyButton) {
      latestAssistantCopyButton.disabled = controller.state.streamedContent.length === 0;
    }
  }

  function cancelStreamRender(): void {
    if (streamRenderFrame !== null) {
      cancelAnimationFrame(streamRenderFrame);
      streamRenderFrame = null;
    }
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

  function renderInspector(inspector: InspectorSnapshot): void {
    const { events } = inspector;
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

  function renderApproval(approval: PendingToolApproval | null): void {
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

  function renderStateSnapshot(snapshot: WebviewStateSnapshot, previousSessionId: string): void {
    cancelStreamRender();
    if (previousSessionId !== snapshot.currentSessionId) {
      attachmentPreviews.clear();
    }
    modelCapabilitiesElement.textContent = modelCapabilitySummary();
    modelCapabilitiesElement.title = modelCapabilitiesElement.textContent;
    renderSessionStorage(controller.state.sessionStorage);
    contextLength.value = String(controller.state.numCtx);
    temperatureInput.value =
      controller.state.temperature === undefined ? "" : String(controller.state.temperature);
    maxOutput.value =
      controller.state.numPredict === undefined ? "" : String(controller.state.numPredict);
    maxIterations.value = String(controller.state.maxIterations);
    reasoningEffort.value = controller.state.reasoningEffort ?? "";
    systemPrompt.value = controller.state.systemPrompt;
    historyEnabled.checked = controller.state.historyEnabled;
    modeSelect.value = controller.state.mode;
    modelSelect.replaceChildren();
    if (controller.state.models.length === 0) {
      modelSelect.add(new Option("No models installed", ""));
    } else {
      for (const model of controller.state.models) {
        modelSelect.add(new Option(model.name, model.name));
      }
      if (
        controller.state.selectedModel &&
        controller.state.models.some((model) => model.name === controller.state.selectedModel)
      ) {
        modelSelect.value = controller.state.selectedModel;
      } else {
        modelSelect.value = controller.state.models[0].name;
      }
    }

    restoreLatestCopyButton();
    messageList.replaceChildren();
    latestUserItem = null;
    latestAssistantItem = null;
    latestAssistantCopyButton = null;
    const messages = [
      ...controller.state.chatConversation.map((message) => ({
        ...message,
        mode: "chat" as const,
      })),
      ...controller.state.agentConversation.map((message) => ({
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
    activeAssistantItem = null;
    if (
      execution &&
      (execution.active ||
        execution.phase === "cancelled" ||
        execution.phase === "failed")
    ) {
      if (controller.state.streamedContent || controller.state.streamedThinking) {
        activeAssistantItem = appendMessage(
          "assistant",
          controller.state.streamedContent,
          controller.state.streamedThinking,
        );
      }
    }
    if (controller.state.activeInspector) {
      if (!execution) {
        inspectorContent.textContent = "The exact request payload was not persisted.";
      }
      renderInspector(controller.state.activeInspector);
    } else if (
      snapshot.executionStatus === "running" ||
      snapshot.executionStatus === "awaiting-approval"
    ) {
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
    agentStatus.hidden = !controller.state.activeRequestId || controller.state.activeMode !== "agent";
    placeExecutionStatus();
    renderApproval(controller.state.activeApproval);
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

  function handleResponse(data: ExtensionResponse, previousState: ChatViewState): void {
    if (data.type === "stateSync" || data.type === "sessionLoaded") {
      renderStateSnapshot(data.state, previousState.currentSessionId);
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
      if (data.type === "sessions" || data.query === "") {
        controller.state.sessions = data.sessions;
      }
      controller.state.currentSessionId = data.currentSessionId;
      renderSessions();
    } else if (data.type === "sessionError") {
      showSessionError(data.message);
    } else if (data.type === "attachmentsUpdated") {
      if (data.sessionId === controller.state.currentSessionId) {
        controller.state.pendingAttachments = data.attachments;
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
        controller.state.modelCapabilities = data.capabilities;
        modelCapabilitiesElement.textContent = modelCapabilitySummary();
        modelCapabilitiesElement.title = modelCapabilitiesElement.textContent;
        updateControls();
      }
    } else if (data.type === "inspectorUpdate") {
      if (data.requestId === controller.state.activeInspectorRequestId && controller.state.activeInspector) {
        renderInspector(controller.state.activeInspector);
      }
    } else if (data.type === "status") {
      setStatus(data.status, data.message);
    } else if (data.type === "models") {
      controller.state.models = data.models.filter(
        (model): model is ModelInfo =>
          isRecord(model) &&
          typeof model.name === "string" &&
          model.name.length > 0 &&
          typeof model.size === "number" &&
          typeof model.modifiedAt === "string",
      );
      modelSelect.replaceChildren();
      if (controller.state.models.length === 0) {
        modelSelect.add(new Option("No models installed", ""));
      } else {
        for (const model of controller.state.models) {
          modelSelect.add(new Option(model.name, model.name));
        }
        if (
          controller.state.selectedModel &&
          controller.state.models.some((model) => model.name === controller.state.selectedModel)
        ) {
          modelSelect.value = controller.state.selectedModel;
        } else {
          modelSelect.value = controller.state.models[0].name;
          controller.state.selectedModel = controller.state.models[0].name;
          saveState();
        }
        controller.send({
          type: "getModelCapabilities",
          model: modelSelect.value,
        });
      }
      updateControls();
    } else if (data.type === "chatChunk") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      scheduleStreamRender();
    } else if (data.type === "chatDone") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      saveState();
      finishActiveRequest();
    } else if (data.type === "agentDone") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      const finalMessage = [...data.messages]
        .reverse()
        .find((message) => message.role === "assistant" && message.content);
      if (!activeAssistantItem && finalMessage) {
        appendMessage("assistant", finalMessage.content, finalMessage.thinking);
      }
      saveState();
      finishActiveRequest();
    } else if (data.type === "agentHistory") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      saveState();
    } else if (data.type === "chatError") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      appendMessage("error", `Error: ${data.message}`);
      finishActiveRequest();
    } else if (data.type === "chatCancelled") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      appendMessage("assistant", "Generation cancelled.");
      finishActiveRequest();
    } else if (data.type === "agentStatus") {
      if (data.status.requestId !== controller.state.activeRequestId) {
        return;
      }
      agentStatus.hidden = false;
      agentStatus.textContent =
        `${data.status.operation}: ${data.status.toolName} · ${data.status.targetPath} · ` +
        `iteration ${data.status.iteration}`;
      placeExecutionStatus();
    } else if (data.type === "toolApproval") {
      if (data.approval.requestId !== controller.state.activeRequestId) {
        return;
      }
      controller.state.activeApproval = data.approval;
      renderApproval(controller.state.activeApproval);
    } else if (data.type === "toolResult") {
      if (data.requestId !== controller.state.activeRequestId) {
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
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      controller.state.activeInspectorRequestId = data.requestId;
      inspectorContent.textContent = JSON.stringify(data.request, null, 2);
    }
    updateControls();
  }

  function finishActiveRequest(): void {
    cancelStreamRender();
    renderStreamedAssistant();
    controller.finishRequest();
    activeAssistantItem = null;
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
    if (!controller.state.activeApproval) {
      return;
    }
    controller.send({
      type: "approveTool",
      approvalId: controller.state.activeApproval.approvalId,
      approved,
    });
    approvalPanel.hidden = true;
    approveButton.disabled = true;
    rejectButton.disabled = true;
    agentStatus.textContent = approved
      ? "Approval granted; applying change..."
      : "Change rejected.";
    controller.state.activeApproval = null;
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
    controller.state.selectedModel =
      modelSelect.value &&
      controller.state.models.some((model) => model.name === modelSelect.value)
        ? modelSelect.value
        : undefined;
    saveState();
    if (modelSelect.value) {
      controller.state.modelCapabilities = { status: "unknown" };
      modelCapabilitiesElement.textContent = modelCapabilitySummary();
      controller.send({
        type: "getModelCapabilities",
        model: modelSelect.value,
      });
    }
    updateControls();
  });

  modeSelect.addEventListener("change", () => {
    controller.state.mode = modeSelect.value === "agent" ? "agent" : "chat";
    controller.state.activeMode = controller.state.mode;
    saveState();
    updateControls();
  });

  refreshButton.addEventListener("click", () => {
    modelMenu.open = false;
    controller.send({ type: "getModels" });
  });

  sessionsToggle.addEventListener("click", () => {
    const open = !sessionsPanel.open;
    setAuxiliaryPanel(sessionsPanel, sessionsToggle, open);
    if (open) {
      setAuxiliaryPanel(settingsPanel, settingsToggle, false);
      setAuxiliaryPanel(inspectorPanel, inspectorToggle, false);
      controller.send({ type: "listSessions" });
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
      controller.send({
        type: "searchSessions",
        query: sessionSearchQuery,
      });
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
      controller.send({
        type: "renameSession",
        sessionId,
        title,
      });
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
    if (!controller.state.activeRequestId) {
      return;
    }
    event.preventDefault();
    controller.send({
      type: "cancel",
      requestId: controller.state.activeRequestId,
    });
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
    controller.send({ type: action });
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
      controller.send({
        type: "attachDroppedFiles",
        files: data,
      });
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
      controller.state.numCtx = value;
      saveState();
    } else {
      contextLength.value = String(controller.state.numCtx);
    }
  });

  temperatureInput.addEventListener("change", () => {
    controller.state.temperature = readNumber(temperatureInput, 0, 2);
    saveState();
  });

  maxOutput.addEventListener("change", () => {
    controller.state.numPredict = readNumber(maxOutput, 1, 131072, true);
    saveState();
  });

  maxIterations.addEventListener("change", () => {
    controller.state.maxIterations = readNumber(maxIterations, 1, 16, true) ?? 8;
    maxIterations.value = String(controller.state.maxIterations);
    saveState();
  });

  reasoningEffort.addEventListener("change", () => {
    const value = reasoningEffort.value;
    controller.state.reasoningEffort =
      value === "low" || value === "medium" || value === "high"
        ? value
        : undefined;
    saveState();
  });

  systemPrompt.addEventListener("input", () => {
    controller.state.systemPrompt = systemPrompt.value;
    saveState();
  });

  historyEnabled.addEventListener("change", () => {
    controller.state.historyEnabled = historyEnabled.checked;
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
    controller.send({ type: "browseSessionStorage" });
  });
  storageChange.addEventListener("click", () => {
    controller.send({
      type: "changeSessionStorage",
      isDefault: sessionStorageDraft.mode === "default",
      path: sessionStorageDraft.customPath,
    });
  });
  storageOpen.addEventListener("click", () => {
    controller.send({ type: "openSessionStorage" });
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
    if (controller.state.activeRequestId) {
      return;
    }
    if (
      controller.state.status !== "ready" ||
      controller.state.activeRequestId ||
      !modelSelect.value ||
      !controller.state.models.some((model) => model.name === modelSelect.value)
    ) {
      return;
    }
    const text = messageInput.value.trim();
    if (!text && controller.state.pendingAttachments.length === 0) {
      return;
    }
    const attachmentIds = controller.state.pendingAttachments.map((item) => item.id);
    const submittedAttachments = [...controller.state.pendingAttachments];

    const requestId = createRequestId();
    controller.beginRequest(
      requestId,
      modeSelect.value === "agent" ? "agent" : "chat",
    );
    activeAssistantItem = null;
    messageInput.value = "";
    resizeMessageInput();
    setStatus("generating");
    saveState();

    if (controller.state.activeMode === "chat") {
      controller.state.chatConversation.push({
        role: "user",
        content: text,
        ...(submittedAttachments.length > 0
          ? { attachments: submittedAttachments }
          : {}),
      });
      appendMessage("user", text, "", undefined, undefined, submittedAttachments);
      const messages: ConversationMessage[] = [];
      if (controller.state.systemPrompt.trim()) {
        messages.push({ role: "system", content: controller.state.systemPrompt.trim() });
      }
      messages.push({ role: "user", content: text });
      const payload: ChatRequestPayload = {
        model: modelSelect.value,
        messages,
        stream: true,
        options: {
          num_ctx: controller.state.numCtx,
          ...(controller.state.temperature !== undefined
            ? { temperature: controller.state.temperature }
            : {}),
          ...(controller.state.numPredict !== undefined
            ? { num_predict: controller.state.numPredict }
            : {}),
          ...(controller.state.reasoningEffort !== undefined
            ? { think: controller.state.reasoningEffort }
            : {}),
        },
      };
      saveState();
      controller.send({
        type: "chat",
        requestId,
        payload,
        attachmentIds,
      });
    } else {
      controller.state.agentConversation.push({
        role: "user",
        content: text,
        ...(submittedAttachments.length > 0
          ? { attachments: submittedAttachments }
          : {}),
      });
      appendMessage("user", text, "", undefined, undefined, submittedAttachments);
      const messages: AgentMessage[] = [];
      if (controller.state.systemPrompt.trim()) {
        messages.push({ role: "system", content: controller.state.systemPrompt.trim() });
      }
      messages.push({ role: "user", content: text });
      const payload: AgentPayload = {
        model: modelSelect.value,
        messages,
        stream: true,
        options: {
          num_ctx: controller.state.numCtx,
          ...(controller.state.temperature !== undefined
            ? { temperature: controller.state.temperature }
            : {}),
          ...(controller.state.numPredict !== undefined
            ? { num_predict: controller.state.numPredict }
            : {}),
          ...(controller.state.reasoningEffort !== undefined
            ? { think: controller.state.reasoningEffort }
            : {}),
        },
        maxIterations: controller.state.maxIterations,
      };
      saveState();
      controller.send({
        type: "agent",
        requestId,
        payload,
        attachmentIds,
      });
    }
  });

  return handleResponse;
}
