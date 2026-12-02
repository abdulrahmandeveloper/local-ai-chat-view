import { mountTranscript } from "./components/Transcript";
import { mountComposer } from "./components/Composer";
import { mountAttachmentPicker } from "./components/AttachmentPicker";
import { mountSettingsPanel } from "./components/SettingsPanel";
import { mountSessionPanel } from "./components/SessionPanel";
import { mountInspectorPanel } from "./components/InspectorPanel";
import { formatBytes } from "./utilities/formatMetrics";
import {
  mountChatHeader,
  type HeaderPanel,
} from "./components/ChatHeader";
import { mountApprovalPanel } from "./components/ApprovalPanel";
import type { AgentMessage } from "../../agent/types/agent.types";
import type {
  AttachmentReference,
  ModelCapabilities,
} from "../../attachments/types/attachment.types";
import type { ChatPayload } from "../../integrations/ollama/types/payload.types";
import type {
  AgentPayload,
  ChatRequestPayload,
} from "../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../shared/protocol/types/response.types";
import type { WebviewController } from "./controllers/WebviewController";
import { isRecord } from "../shared/utilities/isRecord";
import type {
  ChatStatus,
  WebviewStateSnapshot,
} from "../shared/protocol/types/snapshot.types";
import type { ConversationMessage } from "../shared/types/message.types";
import type { ChatPreferences } from "../shared/types/preferences.types";
import { DEFAULT_CHAT_PREFERENCES } from "../shared/constants/preferences.constants";
import type {
  ChatMode,
  ChatViewState,
  ModelInfo,
} from "./types/webviewState.types";

export function mountChatView(controller: WebviewController) {
  let attachmentPreviews = new Map<string, string>();
  const header = mountChatHeader(document, {
    onModelChange: changeModel,
    onModeChange: changeMode,
    onRefresh: () => controller.send({ type: "getModels" }),
    onNewConversation: requestNewSession,
    onTogglePanel: toggleAuxiliaryPanel,
  });

  const chatForm = requiredElement<HTMLFormElement>("chat-form");
  const messageInput = requiredElement<HTMLTextAreaElement>("message-input");
  const transcript = mountTranscript(requiredElement<HTMLOListElement>("messages"), {
    getModelLabel: () => controller.state.selectedModel || header.selectedModel,
    renderAttachments: (attachments) => createAttachmentChips(attachments, false),
  });
  const sessions = mountSessionPanel(
    requiredElement<HTMLDetailsElement>("sessions-panel"),
    requiredElement<HTMLDialogElement>("session-rename-dialog"),
    requiredElement<HTMLElement>("session-read-only"),
    {
      onClose: () => setAuxiliaryPanel("sessions", false),
      onNewConversation: requestNewSession,
      onSearch: (query) => controller.send({ type: "searchSessions", query }),
      onSelect: (sessionId) => controller.send({ type: "switchSession", sessionId }),
      onRename: (sessionId, title) => controller.send({ type: "renameSession", sessionId, title }),
      onDelete: (sessionId) => controller.send({ type: "deleteSession", sessionId }),
    },
  );
  const settings = mountSettingsPanel(
    requiredElement<HTMLDetailsElement>("settings-panel"),
    controller.state.sessionStorage,
    {
      onClose: () => setAuxiliaryPanel("settings", false),
      onPreferencesChange: (patch) => {
        Object.assign(controller.state, patch);
        saveState();
        updateControls();
      },
      onBrowseStorage: () => controller.send({ type: "browseSessionStorage" }),
      onApplyStorage: (isDefault, path) => controller.send({ type: "changeSessionStorage", isDefault, path }),
      onOpenStorage: () => controller.send({ type: "openSessionStorage" }),
    },
  );
  const inspector = mountInspectorPanel(requiredElement<HTMLDetailsElement>("inspector"), {
    onClose: () => setAuxiliaryPanel("inspector", false),
    onCompact: () => controller.send({ type: "compactContext" }),
    onClearSummary: () => controller.send({ type: "clearContextSummary" }),
  });
  const approvalPanel = mountApprovalPanel(
    requiredElement<HTMLElement>("approval-panel"),
    submitApproval,
  );
  const pendingAttachmentsElement = requiredElement<HTMLDivElement>(
    "pending-attachments",
  );
  const attachmentPicker = mountAttachmentPicker(chatForm, messageInput, {
    onRequest: (request) => controller.send(request),
    onDraftChange: () => {
      composer.resize();
      updateControls();
    },
  });
  const composer = mountComposer(chatForm, messageInput, {
    onDraftChange: () => {
      attachmentPicker.updateMentionSearch();
      updateControls();
    },
    onShortcut: (event) => attachmentPicker.handleKeydown(event),
    onSubmit: submitDraft,
    onStop: () => {
      const requestId = controller.state.activeRequestId;
      if (requestId) {
        controller.send({ type: "cancel", requestId });
      }
    },
  });

  settings.setPreferences(controller.state);
  header.setMode(controller.state.mode);

  function requiredElement<T extends HTMLElement>(id: string): T {
    const element = document.getElementById(id);
    if (!element) {
      throw new Error(`Missing required chat element: ${id}`);
    }
    return element as T;
  }

  function saveState(): void {
    if (controller.state.sessionReadOnly) {
      return;
    }
    const preferences: ChatPreferences = {
      ...(controller.state.selectedModel
        ? { selectedModel: controller.state.selectedModel }
        : {}),
      mode: controller.state.mode,
      systemPrompt: controller.state.systemPrompt,
      numCtx: controller.state.numCtx,
      ...(controller.state.temperature === undefined
        ? {}
        : { temperature: controller.state.temperature }),
      ...(controller.state.numPredict === undefined
        ? {}
        : { numPredict: controller.state.numPredict }),
      ...(controller.state.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: controller.state.reasoningEffort }),
      autoCompactContext: controller.state.autoCompactContext !== false,
      contextCompactionThreshold:
        controller.state.contextCompactionThreshold ??
        DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold,
      reservedOutputTokens:
        controller.state.reservedOutputTokens ??
        DEFAULT_CHAT_PREFERENCES.reservedOutputTokens,
      summaryTokenBudget:
        controller.state.summaryTokenBudget ??
        DEFAULT_CHAT_PREFERENCES.summaryTokenBudget,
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
    header.setStatus(nextStatus, controller.state.activeMode, message);
    updateControls();
  }

  function showSessionError(message: string): void {
    header.showSessionError(message);
    updateControls();
  }

  function updateControls(): void {
    const generating = controller.state.activeRequestId !== null;
    const requestBusy = generating || controller.state.status === "generating";
    const readOnly =
      controller.state.sessionReadOnly ||
      !controller.state.sessionStorage.available;
    const hasModel = controller.state.models.some(
      (model) => model.name === header.selectedModel,
    );
    const imageCapabilityMissing =
      controller.state.pendingAttachments.some(
        (item) => item.kind === "image",
      ) && controller.state.modelCapabilities.vision !== true;
    const agentToolsUnsupported =
      header.selectedMode === "agent" &&
      controller.state.modelCapabilities.status === "known" &&
      controller.state.modelCapabilities.toolCalling === false;
    header.setDisabled(requestBusy, readOnly);
    settings.setControls(requestBusy || readOnly, generating, header.selectedMode);
    sessions.update(controller.state.sessions, controller.state.currentSessionId, requestBusy, readOnly);
    const { contextMemory, mode, workspaceUri } = controller.state;
    const summary = mode === "chat"
      ? contextMemory?.chat
      : contextMemory?.agent.find((item) => item.workspaceUri === workspaceUri);
    inspector.setContext(summary, requestBusy || readOnly);
    composer.update({
      ready: controller.state.status === "ready" && hasModel,
      readOnly,
      generating,
      mode: generating ? controller.state.activeMode : header.selectedMode,
      systemPrompt: controller.state.systemPrompt,
      numCtx: controller.state.numCtx,
      numPredict: controller.state.numPredict,
      attachments: controller.state.pendingAttachments,
      imageCapabilityMissing,
      agentToolsUnsupported,
    });
    attachmentPicker.setDisabled(requestBusy || readOnly);
  }

  function requestNewSession(): void {
    setAuxiliaryPanel("sessions", false);
    controller.send({ type: "newConversation" });
  }

  const auxiliaryPanels = {
    sessions,
    settings,
    inspector,
  };

  function setAuxiliaryPanel(panel: HeaderPanel, open: boolean): void {
    auxiliaryPanels[panel].setOpen(open);
    header.setPanelExpanded(panel, open);
  }

  function toggleAuxiliaryPanel(panel: HeaderPanel): void {
    const open = !auxiliaryPanels[panel].open;
    setAuxiliaryPanel(panel, open);
    if (!open) {
      return;
    }

    for (const other of ["sessions", "settings", "inspector"] as const) {
      if (other !== panel) {
        setAuxiliaryPanel(other, false);
      }
    }
    if (panel === "sessions") {
      controller.send({ type: "listSessions" });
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
        remove.setAttribute(
          "aria-label",
          `Remove attachment ${reference.name}`,
        );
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
    pendingAttachmentsElement.hidden =
      controller.state.pendingAttachments.length === 0;
    if (controller.state.pendingAttachments.length > 0) {
      pendingAttachmentsElement.append(
        createAttachmentChips(controller.state.pendingAttachments, true),
      );
    }
    updateControls();
  }

  function renderStateSnapshot(
    snapshot: WebviewStateSnapshot,
    previousSessionId: string,
  ): void {
    if (previousSessionId !== snapshot.currentSessionId) {
      attachmentPreviews.clear();
      inspector.resetCompaction();
    }
    header.setCapabilities(controller.state.modelCapabilities);
    settings.setStorage(controller.state.sessionStorage);
    settings.setPreferences(controller.state);
    header.setMode(controller.state.mode);
    header.setModels(controller.state.models, controller.state.selectedModel);

    const execution = snapshot.activeExecution;
    transcript.restore(
      controller.state.chatConversation,
      controller.state.agentConversation,
      execution,
      previousSessionId !== snapshot.currentSessionId,
    );
    renderPendingAttachments();

    if (controller.state.activeInspector) {
      if (!execution) {
        inspector.showRestoredRequest();
      }
      inspector.update(controller.state.activeInspector);
      transcript.setExecutionPhase(controller.state.activeInspector.phase);
    } else if (
      snapshot.executionStatus === "running" ||
      snapshot.executionStatus === "awaiting-approval"
    ) {
      inspector.showEmpty(true);
      transcript.setExecutionPhase(
        snapshot.executionStatus === "awaiting-approval"
          ? "awaiting-approval"
          : "processing-request",
      );
    } else {
      inspector.showEmpty(false);
      transcript.setExecutionPhase(
        snapshot.executionStatus === "interrupted"
          ? "interrupted"
          : snapshot.executionStatus === "completed" ||
              snapshot.executionStatus === "cancelled" ||
              snapshot.executionStatus === "failed"
            ? snapshot.executionStatus
            : "idle",
      );
    }
    transcript.setAgentVisible(
      Boolean(controller.state.activeRequestId) && controller.state.activeMode === "agent",
    );
    approvalPanel.update(controller.state.activeApproval);
    if (snapshot.sessionStorage.available) {
      setStatus(snapshot.status);
    } else {
      setStatus(
        "error",
        snapshot.sessionStorage.error ?? "Session storage is unavailable.",
      );
    }
  }

  function handleResponse(
    data: ExtensionResponse,
    previousState: ChatViewState,
  ): void {
    if (data.type === "stateSync" || data.type === "sessionLoaded") {
      renderStateSnapshot(data.state, previousState.currentSessionId);
    } else if (data.type === "sessionStorageInfo") {
      controller.state.sessionStorage = data.info;
      settings.setStorage(data.info);
    } else if (data.type === "sessionStoragePathSelected") {
      settings.setSelectedStoragePath(data.path);
    } else if (data.type === "sessionStorageOperation") {
      if (data.state === "succeeded" && data.info) {
        controller.state.sessionStorage = data.info;
      }
      settings.setStorageOperation(data.state, data.message, data.info);
    } else if (data.type === "sessions" || data.type === "sessionsUpdated") {
      if (data.type === "sessions" || data.query === "") {
        controller.state.sessions = data.sessions;
      }
      controller.state.currentSessionId = data.currentSessionId;
    } else if (data.type === "sessionError") {
      showSessionError(data.message);
    } else if (data.type === "attachmentsUpdated") {
      if (data.sessionId === controller.state.currentSessionId) {
        controller.state.pendingAttachments = data.attachments;
        attachmentPicker.clearError();
        renderPendingAttachments();
      }
    } else if (data.type === "attachmentError") {
      attachmentPicker.showError(data.message);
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
      attachmentPicker.setSuggestions(data.query, data.candidates);
    } else if (data.type === "modelCapabilities") {
      if (data.model === header.selectedModel) {
        controller.state.modelCapabilities = data.capabilities;
        header.setCapabilities(controller.state.modelCapabilities);
        updateControls();
      }
    } else if (data.type === "inspectorUpdate") {
      if (
        data.requestId === controller.state.activeInspectorRequestId &&
        controller.state.activeInspector
      ) {
        inspector.update(controller.state.activeInspector);
        transcript.setExecutionPhase(controller.state.activeInspector.phase);
      }
    } else if (data.type === "contextCompaction") {
      inspector.setCompaction(data.state, data.message);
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
      const selected = header.setModels(
        controller.state.models,
        controller.state.selectedModel,
      );
      if (selected) {
        if (selected !== controller.state.selectedModel) {
          controller.state.selectedModel = selected;
          saveState();
        }
        controller.send({ type: "getModelCapabilities", model: selected });
      }
      updateControls();
    } else if (data.type === "chatChunk") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      transcript.scheduleStream(
        data.requestId,
        controller.state.streamedContent,
        controller.state.streamedThinking,
      );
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
      transcript.flushStream();
      if (!transcript.hasStream && finalMessage) {
        transcript.appendMessage("assistant", finalMessage.content, finalMessage.thinking);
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
      transcript.flushStream();
      transcript.appendMessage("error", `Error: ${data.message}`);
      finishActiveRequest();
    } else if (data.type === "chatCancelled") {
      if (data.requestId !== controller.state.activeRequestId) {
        return;
      }
      transcript.flushStream();
      transcript.appendMessage("assistant", "Generation cancelled.");
      finishActiveRequest();
    } else if (data.type === "agentStatus") {
      if (data.status.requestId !== controller.state.activeRequestId) {
        return;
      }
      transcript.setAgentStatus(
        `${data.status.operation}: ${data.status.toolName} · ${data.status.targetPath} · iteration ${data.status.iteration}`,
      );
    } else if (data.type === "toolApproval") {
      if (data.approval.requestId !== controller.state.activeRequestId) {
        return;
      }
      controller.state.activeApproval = data.approval;
      approvalPanel.update(controller.state.activeApproval);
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
      transcript.appendMessage(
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
      inspector.showRequest(data.request);
    }
    updateControls();
  }

  function finishActiveRequest(): void {
    transcript.finishStream();
    controller.finishRequest();
    approvalPanel.update(null);
    transcript.setAgentVisible(false);
    composer.focus();
  }

  function createRequestId(): string {
    return crypto.randomUUID();
  }

  function submitApproval(approvalId: string, approved: boolean): void {
    if (controller.state.activeApproval?.approvalId !== approvalId) {
      return;
    }
    controller.send({
      type: "approveTool",
      approvalId,
      approved,
    });
    transcript.setAgentStatus(approved ? "Approval granted; applying change..." : "Change rejected.");
    controller.state.activeApproval = null;
  }

  function changeModel(model: string): void {
    controller.state.selectedModel =
      model && controller.state.models.some((item) => item.name === model)
        ? model
        : undefined;
    saveState();
    if (model) {
      controller.state.modelCapabilities = { status: "unknown" };
      header.setCapabilities(controller.state.modelCapabilities, false);
      controller.send({ type: "getModelCapabilities", model });
    }
    updateControls();
  }

  function changeMode(mode: ChatMode): void {
    controller.state.mode = mode;
    controller.state.activeMode = mode;
    saveState();
    updateControls();
  }

  function submitDraft(text: string): void {
    if (controller.state.activeRequestId) {
      return;
    }
    if (
      controller.state.status !== "ready" ||
      controller.state.activeRequestId ||
      !header.selectedModel ||
      !controller.state.models.some(
        (model) => model.name === header.selectedModel,
      )
    ) {
      return;
    }
    if (!text && controller.state.pendingAttachments.length === 0) {
      return;
    }
    const attachmentIds = controller.state.pendingAttachments.map(
      (item) => item.id,
    );
    const submittedAttachments = [...controller.state.pendingAttachments];

    const requestId = createRequestId();
    controller.beginRequest(requestId, header.selectedMode);
    composer.clear();
    attachmentPicker.dismissSuggestions();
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
      transcript.appendMessage(
        "user",
        text,
        "",
        undefined,
        undefined,
        submittedAttachments,
      );
      const messages: ConversationMessage[] = [];
      if (controller.state.systemPrompt.trim()) {
        messages.push({
          role: "system",
          content: controller.state.systemPrompt.trim(),
        });
      }
      messages.push({ role: "user", content: text });
      const payload: ChatRequestPayload = {
        model: header.selectedModel,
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
      transcript.appendMessage(
        "user",
        text,
        "",
        undefined,
        undefined,
        submittedAttachments,
      );
      const messages: AgentMessage[] = [];
      if (controller.state.systemPrompt.trim()) {
        messages.push({
          role: "system",
          content: controller.state.systemPrompt.trim(),
        });
      }
      messages.push({ role: "user", content: text });
      const payload: AgentPayload = {
        model: header.selectedModel,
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
  }

  return {
    handleResponse,
    dispose(): void {
      header.dispose();
      inspector.dispose();
      sessions.dispose();
      settings.dispose();
      attachmentPicker.dispose();
      composer.dispose();
      transcript.dispose();
      approvalPanel.dispose();
    },
  };
}
