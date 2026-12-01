import type { ModelCapabilities } from "../../../attachments/types/attachment.types";
import type { ChatStatus } from "../../shared/protocol/types/snapshot.types";
import type { ChatMode, ModelInfo } from "../types/webviewState.types";

export type HeaderPanel = "sessions" | "settings" | "inspector";

interface HeaderActions {
  onModelChange(model: string): void;
  onModeChange(mode: ChatMode): void;
  onRefresh(): void;
  onNewConversation(): void;
  onTogglePanel(panel: HeaderPanel): void;
}

export function mountChatHeader(root: ParentNode, actions: HeaderActions) {
  function required<T extends HTMLElement>(id: string): T {
    const element = root.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing chat header element: ${id}`);
    }
    return element;
  }

  // These controls span the toolbar, composer and status bar.
  const model = required<HTMLSelectElement>("model-select");
  const mode = required<HTMLSelectElement>("mode-select");
  const modelMenu = required<HTMLDetailsElement>("model-menu");
  const refresh = required<HTMLButtonElement>("refresh-button");
  const newConversation = required<HTMLButtonElement>(
    "new-conversation-button",
  );
  const statusElement = required<HTMLElement>("connection-status");
  const capabilitiesElement = required<HTMLElement>("model-capabilities");
  const toggles = {
    sessions: required<HTMLButtonElement>("sessions-toggle"),
    settings: required<HTMLButtonElement>("settings-toggle"),
    inspector: required<HTMLButtonElement>("inspector-toggle"),
  };

  function addModelOption(label: string, value: string): void {
    const option = model.ownerDocument.createElement("option");
    option.textContent = label;
    option.value = value;
    model.add(option);
  }

  const selectedMode = (): ChatMode =>
    mode.value === "agent" ? "agent" : "chat";
  const listeners: Array<[EventTarget, string, EventListener]> = [
    [model, "change", () => actions.onModelChange(model.value)],
    [mode, "change", () => actions.onModeChange(selectedMode())],
    [
      refresh,
      "click",
      () => {
        modelMenu.open = false;
        actions.onRefresh();
      },
    ],
    [newConversation, "click", () => actions.onNewConversation()],
    [toggles.sessions, "click", () => actions.onTogglePanel("sessions")],
    [toggles.settings, "click", () => actions.onTogglePanel("settings")],
    [toggles.inspector, "click", () => actions.onTogglePanel("inspector")],
  ];
  for (const [element, event, listener] of listeners) {
    element.addEventListener(event, listener);
  }

  return {
    get selectedModel(): string {
      return model.value;
    },
    get selectedMode(): ChatMode {
      return selectedMode();
    },
    setMode(value: ChatMode): void {
      mode.value = value;
    },
    setModels(models: readonly ModelInfo[], preferred?: string): string {
      model.replaceChildren();
      if (models.length === 0) {
        addModelOption("No models installed", "");
      } else {
        for (const item of models) {
          addModelOption(item.name, item.name);
        }
        model.value =
          models.find((item) => item.name === preferred)?.name ??
          models[0].name;
      }
      return model.value;
    },
    setDisabled(requestBusy: boolean, readOnly: boolean): void {
      model.disabled = requestBusy || readOnly;
      mode.disabled = requestBusy || readOnly;
      refresh.disabled = requestBusy || readOnly;
      newConversation.disabled = requestBusy;
    },
    setPanelExpanded(panel: HeaderPanel, expanded: boolean): void {
      toggles[panel].setAttribute("aria-expanded", String(expanded));
    },
    setStatus(
      status: ChatStatus,
      activeMode: ChatMode,
      message?: string,
    ): void {
      const labels: Record<ChatStatus, string> = {
        connecting: "Connecting to Ollama...",
        disconnected: "Ollama is not available",
        ready: "Connected",
        generating:
          activeMode === "agent" ? "Agent working..." : "Generating...",
        error: "Ollama error",
      };
      statusElement.className = `status status--${status}`;
      if (message) {
        statusElement.title = message;
      } else {
        statusElement.removeAttribute("title");
      }
      statusElement.textContent = message
        ? `${labels[status]}: ${message}`
        : labels[status];
    },
    showSessionError(message: string): void {
      statusElement.className = "status status--error";
      statusElement.textContent = message;
      statusElement.title = message;
    },
    setCapabilities(capabilities: ModelCapabilities, updateTitle = true): void {
      const label = (name: string, value: boolean | undefined): string =>
        `${name} ${value === true ? "yes" : value === false ? "no" : "?"}`;
      capabilitiesElement.textContent =
        capabilities.status === "unknown"
          ? "Capabilities: unknown"
          : [
              "Capabilities:",
              label("completion", capabilities.completion),
              label("vision", capabilities.vision),
              label("tools", capabilities.toolCalling),
              label("thinking", capabilities.thinking),
              label("embeddings", capabilities.embeddings),
            ].join(" · ");
      if (updateTitle) {
        capabilitiesElement.title = capabilitiesElement.textContent;
      }
    },
    dispose(): void {
      for (const [element, event, listener] of listeners) {
        element.removeEventListener(event, listener);
      }
    },
  };
}
