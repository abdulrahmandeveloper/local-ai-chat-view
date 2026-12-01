import { MAX_ATTACHMENT_BYTES } from "../../../attachments/constants/limits.constants";
import type { WorkspaceAttachmentCandidate } from "../../../attachments/types/attachment.types";
import type { WebviewRequest } from "../../shared/protocol/types/request.types";
import type { MentionOption } from "../types/webviewState.types";

type AttachmentRequest = Extract<
  WebviewRequest,
  { type: "attachFiles" | "attachImages" | "attachFolder" | "attachActiveEditor" |
    "attachSelection" | "attachClipboardText" | "attachWorkspacePath" |
    "attachDroppedFiles" | "searchWorkspaceAttachments" }
>;

interface AttachmentActions {
  onRequest(request: AttachmentRequest): void;
  onDraftChange(): void;
}

const mentionSearchDelayMs = 180;

export function mountAttachmentPicker(
  form: HTMLFormElement,
  messageInput: HTMLTextAreaElement,
  actions: AttachmentActions,
) {
  function required<T extends HTMLElement>(id: string): T {
    const element = form.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing attachment picker element: ${id}`);
    }
    return element;
  }

  const attachmentMenu = required<HTMLDetailsElement>("attachment-menu");
  const attachmentFeedback = required("attachment-feedback");
  const mentionMenu = required("mention-menu");
  const listeners = new AbortController();
  const listenerOptions = { signal: listeners.signal };
  let mentionOptions: MentionOption[] = [];
  let mentionQuery = "";
  let mentionStart = -1;
  let mentionSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let mentionSelectedIndex = 0;
  let currentMentionOptions: MentionOption[] = [];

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
      Math.max(0, currentMentionOptions.length - 1),
    );
    mentionMenu.replaceChildren();
    for (const [index, option] of currentMentionOptions.entries()) {
      const button = form.ownerDocument.createElement("button");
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
      const label = form.ownerDocument.createElement("span");
      label.className = "mention-menu__label";
      label.textContent = option.label;
      const description = form.ownerDocument.createElement("span");
      description.className = "mention-menu__description";
      description.textContent = option.description;
      button.append(label, description);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => selectMention(index));
      mentionMenu.append(button);
    }
    mentionMenu.hidden = currentMentionOptions.length === 0;
  }

  function dismissSuggestions(): void {
    clearTimeout(mentionSearchTimer);
    mentionSearchTimer = undefined;
    mentionStart = -1;
    mentionMenu.hidden = true;
    mentionOptions = [];
  }

  function updateMentionSearch(): void {
    clearTimeout(mentionSearchTimer);
    mentionSearchTimer = undefined;
    const cursor = messageInput.selectionStart;
    const prefix = messageInput.value.slice(0, cursor);
    const match = /(?:^|\s)@([^\s]*)$/.exec(prefix);
    if (!match) {
      dismissSuggestions();
      return;
    }
    mentionStart = cursor - match[1].length - 1;
    if (mentionQuery !== match[1]) {
      mentionOptions = [];
    }
    mentionQuery = match[1];
    mentionSelectedIndex = 0;
    renderMentionSuggestions();
    if (mentionQuery.length < 2) {
      return;
    }
    const query = mentionQuery;
    mentionSearchTimer = setTimeout(() => {
      mentionSearchTimer = undefined;
      actions.onRequest({
        type: "searchWorkspaceAttachments",
        query,
      });
    }, mentionSearchDelayMs);
  }

  function selectMention(index: number): void {
    const option = currentMentionOptions[index];
    const cursor = messageInput.selectionStart;
    if (!option || mentionStart < 0 ||
        messageInput.value.slice(mentionStart, cursor) !== `@${mentionQuery}`) {
      return;
    }
    messageInput.value =
      messageInput.value.slice(0, mentionStart) +
      messageInput.value.slice(cursor);
    messageInput.setSelectionRange(mentionStart, mentionStart);
    dismissSuggestions();
    if (option.action.type === "workspace") {
      actions.onRequest({
        type: "attachWorkspacePath",
        candidate: option.action.candidate,
      });
    } else {
      actions.onRequest({
        type:
          option.action.type === "editor"
            ? "attachActiveEditor"
            : "attachSelection",
      });
    }
    actions.onDraftChange();
    messageInput.focus();
  }

  attachmentMenu.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const button = target.closest<HTMLButtonElement>(
      "[data-attachment-action]",
    );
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
    actions.onRequest({ type: action });
  }, listenerOptions);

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
          if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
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
      if (listeners.signal.aborted) {
        return;
      }
      clearAttachmentError();
      actions.onRequest({
        type: "attachDroppedFiles",
        files: data,
      });
    } catch (error) {
      if (listeners.signal.aborted) {
        return;
      }
      showAttachmentError(
        error instanceof Error
          ? error.message
          : "Unable to read dropped files.",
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
  }, listenerOptions);

  form.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.files.length) {
      event.preventDefault();
    }
  }, listenerOptions);
  form.addEventListener("drop", (event) => {
    const files = event.dataTransfer?.files;
    if (!files?.length) {
      return;
    }
    event.preventDefault();
    void postDroppedFiles(files);
  }, listenerOptions);

  return {
    updateMentionSearch,
    dismissSuggestions,
    showError: showAttachmentError,
    clearError: clearAttachmentError,
    setDisabled(disabled: boolean): void {
      for (const button of attachmentMenu.querySelectorAll<HTMLButtonElement>("[data-attachment-action]")) {
        button.disabled = disabled;
      }
    },
    setSuggestions(query: string, candidates: WorkspaceAttachmentCandidate[]): void {
      if (mentionStart < 0 || query !== mentionQuery ||
          messageInput.value.slice(mentionStart, messageInput.selectionStart) !== `@${query}`) {
        return;
      }
      mentionOptions = candidates.map((candidate) => ({
        label: candidate.path,
        description: candidate.kind === "folder" ? "Attach folder tree" : "Attach file",
        action: { type: "workspace", candidate },
      }));
      renderMentionSuggestions();
    },
    handleKeydown(event: KeyboardEvent): boolean {
      if (mentionMenu.hidden) {
        if (event.key === "Escape") {
          dismissSuggestions();
        }
        return false;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const count = currentMentionOptions.length;
        mentionSelectedIndex = (mentionSelectedIndex + direction + count) % count;
        renderMentionSuggestions();
        return true;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        selectMention(mentionSelectedIndex);
        return true;
      }
      if (event.key === "Escape") {
        dismissSuggestions();
        return true;
      }
      return false;
    },
    dispose(): void {
      listeners.abort();
      dismissSuggestions();
      mentionMenu.replaceChildren();
    },
  };
}
