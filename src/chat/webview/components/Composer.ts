import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import type { ChatMode } from "../types/webviewState.types";

interface ComposerView {
  ready: boolean;
  readOnly: boolean;
  generating: boolean;
  mode: ChatMode;
  systemPrompt: string;
  numCtx: number;
  numPredict?: number;
  attachments: readonly AttachmentReference[];
  imageCapabilityMissing: boolean;
  agentToolsUnsupported: boolean;
}

interface ComposerActions {
  onDraftChange(): void;
  onShortcut(event: KeyboardEvent): boolean;
  onSubmit(text: string): void;
  onStop(): void;
}

export function mountComposer(
  form: HTMLFormElement,
  input: HTMLTextAreaElement,
  actions: ComposerActions,
) {
  const send = form.querySelector<HTMLButtonElement>("#send-button");
  const icon = form.querySelector<SVGSVGElement>("#send-button-icon");
  const estimate = form.querySelector<HTMLElement>("#context-estimate");
  if (!send || !icon || !estimate) {
    throw new Error("Missing composer controls.");
  }

  let generating = false;
  let lastLabel: string | undefined;
  let lastGenerating: boolean | undefined;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  function resize(): void {
    input.style.height = "auto";
    const maxHeight = 140;
    input.style.height = `${Math.min(input.scrollHeight, maxHeight)}px`;
    input.style.overflowY = input.scrollHeight > maxHeight ? "auto" : "hidden";
  }

  input.addEventListener(
    "input",
    () => {
      resize();
      actions.onDraftChange();
    },
    options,
  );
  input.addEventListener(
    "keydown",
    (event) => {
      if (actions.onShortcut(event)) {
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!send.disabled && !generating) {
          form.requestSubmit();
        }
      }
    },
    options,
  );
  send.addEventListener(
    "click",
    (event) => {
      if (generating) {
        event.preventDefault();
        actions.onStop();
      }
    },
    options,
  );
  form.addEventListener(
    "submit",
    (event) => {
      event.preventDefault();
      if (!generating && !send.disabled) {
        actions.onSubmit(input.value.trim());
      }
    },
    options,
  );

  return {
    resize,
    focus(): void {
      input.focus();
    },
    clear(): void {
      input.value = "";
      resize();
    },
    update(view: ComposerView): void {
      generating = view.generating;
      const prompt = input.value.trim();
      const promptBytes = new TextEncoder().encode(
        `${view.systemPrompt}\n${prompt}`,
      ).byteLength;
      const attachmentTokens = view.attachments.reduce(
        (total, item) => total + item.estimatedContextCostTokens,
        0,
      );
      const estimatedTokens = Math.ceil(promptBytes / 3) + attachmentTokens;
      const outputReserve = Math.max(
        512,
        Math.min(view.numPredict ?? 512, Math.floor(view.numCtx / 2)),
      );
      const availableTokens = Math.max(0, view.numCtx - outputReserve);
      const overBudget = estimatedTokens > availableTokens;
      estimate.textContent = `New turn ~${estimatedTokens.toLocaleString()} / ${availableTokens.toLocaleString()} tokens`;
      estimate.title =
        "Approximate estimate for this message and attached context; image use varies by model and dimensions. Older history may be trimmed.";
      if (view.imageCapabilityMissing) {
        estimate.textContent += " · Vision support unconfirmed";
        estimate.title =
          "Image requests require a model confirmed to support vision by Ollama /api/show.";
      } else if (view.agentToolsUnsupported) {
        estimate.textContent += " · Tool calling unsupported";
        estimate.title =
          "Agent mode requires a model that supports tool calling.";
      }
      estimate.classList.toggle(
        "context-estimate--warning",
        overBudget || view.imageCapabilityMissing || view.agentToolsUnsupported,
      );

      input.disabled = view.readOnly;
      send.disabled =
        !generating &&
        (view.readOnly ||
          !view.ready ||
          (!prompt && view.attachments.length === 0) ||
          overBudget ||
          view.imageCapabilityMissing ||
          view.agentToolsUnsupported);
      const label = generating
        ? view.mode === "agent"
          ? "Stop agent"
          : "Stop generation"
        : view.mode === "agent"
          ? "Run agent"
          : "Send message";
      if (lastLabel !== label) {
        send.title = label;
        send.setAttribute("aria-label", label);
        lastLabel = label;
      }
      if (lastGenerating !== generating) {
        const path = form.ownerDocument.createElementNS(
          "http://www.w3.org/2000/svg",
          "path",
        );
        path.setAttribute(
          "d",
          generating ? "M7 7h10v10H7z" : "M12 19V5M5 12l7-7 7 7",
        );
        icon.replaceChildren(path);
        send.classList.toggle("send-button--stop", generating);
        lastGenerating = generating;
      }
    },
    dispose(): void {
      listeners.abort();
    },
  };
}
