import type { AgentMessage } from "../../../agent/types/agent.types";
import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import type { ActiveExecutionSnapshot } from "../../shared/protocol/types/snapshot.types";
import type { InspectorSnapshot } from "../../shared/types/inspector.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import { createIcon } from "../utilities/icons";
import { renderMarkdown } from "../utilities/markdown";

interface TranscriptActions {
  getModelLabel(): string;
  renderAttachments(attachments: AttachmentReference[]): HTMLElement;
}

export function mountTranscript(messageList: HTMLOListElement, actions: TranscriptActions) {
  const { ownerDocument: document } = messageList;
  function required<T extends HTMLElement>(id: string): T {
    const element = messageList.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing transcript element: ${id}`);
    }
    return element;
  }

  const executionStatus = required<HTMLLIElement>("execution-status");
  const executionState = required<HTMLSpanElement>("execution-state");
  const agentStatus = required<HTMLSpanElement>("agent-status");
  let activeAssistantItem: HTMLLIElement | null = null;
  let latestUserItem: HTMLLIElement | null = null;
  let latestAssistantItem: HTMLLIElement | null = null;
  let latestAssistantCopyButton: HTMLButtonElement | null = null;
  let streamRenderFrame: number | null = null;
  let restoring = false;
  let streamRequestId: string | undefined;
  let pendingStream: { requestId: string; content: string; thinking: string } | undefined;
  const copyTimers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;

  function appendMessage(
    role: "user" | "assistant" | "tool" | "error",
    text: string,
    thinking = "",
    toolName?: string,
    toolPath?: string,
    attachments: AttachmentReference[] = [],
  ): HTMLLIElement {
    const follow = shouldFollow();
    const item = document.createElement("li");
    item.className = `message message--${role}`;
    if (role === "user") {
      latestUserItem = item;
    }
    if (role === "assistant") {
      restoreLatestCopyButton();
      item.dataset.rawMarkdown = text;
      latestAssistantItem = item;
      const modelName = actions.getModelLabel();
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
      messageList.insertBefore(item, restoring ? activeAssistantItem : null);
      placeExecutionStatus();
      if (follow) {
        scrollToBottom();
      }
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
      item.append(actions.renderAttachments(attachments));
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
    messageList.insertBefore(item, restoring ? activeAssistantItem : null);
    placeExecutionStatus();
    if (follow) {
      scrollToBottom();
    }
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
    if (disposed || !button.isConnected) {
      return;
    }
    button.replaceChildren(createIcon(success ? "check" : "copy"));
    button.title = success ? "Copied" : "Clipboard access is unavailable";
    button.setAttribute("aria-label", success ? "Copied" : "Copy failed");
    const timer = setTimeout(() => {
      copyTimers.delete(timer);
      if (!button.isConnected) {
        return;
      }
      button.replaceChildren(createIcon("copy"));
      button.title = previousTitle;
      button.setAttribute("aria-label", previousLabel);
    }, 1600);
    copyTimers.add(timer);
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

  function shouldFollow(): boolean {
    return !restoring &&
      messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 100;
  }

  function scrollToBottom(): void {
    messageList.scrollTop = messageList.scrollHeight;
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
    const isVisible =
      hasAnchor && !(executionState.hidden && agentStatus.hidden);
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


  function renderStream(requestId: string, content: string, thinking: string): void {
    if (!content && !thinking && !activeAssistantItem) {
      return;
    }
    if (!activeAssistantItem || streamRequestId !== requestId) {
      streamRequestId = requestId;
      activeAssistantItem = appendMessage("assistant", content, thinking);
      return;
    }
    const follow = shouldFollow();
    if (thinking) {
      appendThinking(activeAssistantItem, thinking);
    } else {
      activeAssistantItem.querySelector(".message__reasoning")?.remove();
    }
    if (activeAssistantItem.dataset.rawMarkdown !== content) {
      activeAssistantItem.dataset.rawMarkdown = content;
      const body = activeAssistantItem.querySelector<HTMLDivElement>(".message__content");
      if (body) {
        renderMarkdown(body, content, copyText);
      }
      if (latestAssistantCopyButton) {
        latestAssistantCopyButton.disabled = content.length === 0;
      }
    }
    if (follow) {
      scrollToBottom();
    }
  }

  function cancelFrame(): void {
    if (streamRenderFrame !== null) {
      cancelAnimationFrame(streamRenderFrame);
      streamRenderFrame = null;
    }
  }

  function flushStream(): void {
    cancelFrame();
    const stream = pendingStream;
    pendingStream = undefined;
    if (stream) {
      renderStream(stream.requestId, stream.content, stream.thinking);
    }
  }

  return {
    appendMessage,
    get hasStream(): boolean {
      return activeAssistantItem !== null;
    },
    scheduleStream(requestId: string, content: string, thinking: string): void {
      pendingStream = { requestId, content, thinking };
      if (streamRenderFrame === null) {
        streamRenderFrame = requestAnimationFrame(flushStream);
      }
    },
    flushStream,
    finishStream(): void {
      flushStream();
      activeAssistantItem = null;
      streamRequestId = undefined;
    },
    restore(
      chat: readonly ConversationMessage[],
      agent: readonly AgentMessage[],
      execution: ActiveExecutionSnapshot | undefined,
      switchedSession: boolean,
    ): void {
      cancelFrame();
      pendingStream = undefined;
      const scrollTop = messageList.scrollTop;
      const follow = switchedSession || shouldFollow();
      const stream = execution && (execution.active || execution.phase === "cancelled" || execution.phase === "failed")
        ? execution
        : undefined;
      const retained = !switchedSession && stream && stream.requestId === streamRequestId
        ? activeAssistantItem
        : null;
      const previousResponses = switchedSession ? [] : Array.from(messageList.children)
        .filter((child): child is HTMLLIElement =>
          child.className === "message message--assistant" && child !== retained,
        );
      const previousById = new Map(
        previousResponses.flatMap((item) =>
          item.dataset.messageId ? [[item.dataset.messageId, item] as const] : [],
        ),
      );
      restoreLatestCopyButton();
      const retainedCopy = retained ? latestAssistantCopyButton : null;
      for (const child of Array.from(messageList.children)) {
        if (child !== retained) {
          child.remove();
        }
      }
      restoring = true;
      activeAssistantItem = retained;
      streamRequestId = retained ? stream?.requestId : undefined;
      latestUserItem = null;
      latestAssistantItem = null;
      latestAssistantCopyButton = null;
      const messages = [...chat, ...agent].sort(
        (left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0),
      );
      let assistantIndex = 0;
      for (const message of messages) {
        if (message.role === "system") {
          continue;
        }
        const item = appendMessage(
          message.role,
          message.content,
          message.thinking,
          message.role === "tool" ? message.name : undefined,
          undefined,
          message.attachments,
        );
        if (message.role !== "assistant") {
          continue;
        }
        const atPosition = previousResponses[assistantIndex++];
        const previous = (message.id ? previousById.get(message.id) : undefined) ??
          (atPosition?.dataset.rawMarkdown === message.content ? atPosition : undefined);
        const previousReasoning = previous?.querySelector<HTMLDetailsElement>(".message__reasoning");
        const reasoning = item.querySelector<HTMLDetailsElement>(".message__reasoning");
        if (reasoning && previousReasoning?.open &&
            previousReasoning.querySelector("pre")?.textContent === message.thinking) {
          reasoning.open = true;
        }
        if (message.id) {
          item.dataset.messageId = message.id;
        }
      }
      if (retained) {
        restoreLatestCopyButton();
        latestAssistantItem = retained;
        latestAssistantCopyButton = retainedCopy;
      }
      if (stream) {
        renderStream(stream.requestId, stream.streamedContent, stream.streamedThinking);
      }
      restoring = false;
      placeExecutionStatus();
      if (follow) {
        scrollToBottom();
      } else {
        messageList.scrollTop = scrollTop;
      }
    },
    setExecutionPhase: updateExecutionState,
    setAgentVisible(visible: boolean): void {
      agentStatus.hidden = !visible;
      placeExecutionStatus();
    },
    setAgentStatus(text: string): void {
      agentStatus.hidden = false;
      agentStatus.textContent = text;
      placeExecutionStatus();
    },
    dispose(): void {
      disposed = true;
      cancelFrame();
      pendingStream = undefined;
      for (const timer of copyTimers) {
        clearTimeout(timer);
      }
      copyTimers.clear();
      messageList.replaceChildren();
    },
  };
}
