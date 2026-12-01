import type { ChatSessionSummary } from "../../shared/types/session.types";

interface SessionActions {
  onClose(): void;
  onNewConversation(): void;
  onSearch(query: string): void;
  onSelect(sessionId: string): void;
  onRename(sessionId: string, title: string): void;
  onDelete(sessionId: string): void;
}

const searchDelayMs = 180;

export function mountSessionPanel(
  root: HTMLDetailsElement,
  sessionRenameDialog: HTMLDialogElement,
  readOnlyBanner: HTMLElement,
  actions: SessionActions,
) {
  function required<T extends HTMLElement>(container: HTMLElement, id: string): T {
    const element = container.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing session panel element: ${id}`);
    }
    return element;
  }

  const { ownerDocument } = root;
  const sessionList = required<HTMLUListElement>(root, "session-list");
  const sessionSearch = required<HTMLInputElement>(root, "session-search");
  const sessionEmpty = required<HTMLElement>(root, "session-empty");
  const close = required<HTMLButtonElement>(root, "sessions-close");
  const newSession = required<HTMLButtonElement>(root, "session-new-button");
  const sessionRenameInput = required<HTMLInputElement>(sessionRenameDialog, "session-rename-input");
  let sessions: readonly ChatSessionSummary[] = [];
  let currentSessionId = "";
  let busy = false;
  let sessionSearchQuery = sessionSearch.value;
  let renamingSessionId: string | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  function search(): void {
    sessionSearchQuery = sessionSearch.value;
    renderSessions();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      actions.onSearch(sessionSearchQuery);
    }, searchDelayMs);
  }

  function finishRename(): void {
    const sessionId = renamingSessionId;
    renamingSessionId = null;
    const title = sessionRenameInput.value.trim();
    if (sessionRenameDialog.returnValue === "rename" && sessionId && title.length > 0 && title.length <= 80) {
      actions.onRename(sessionId, title);
    }
  }

  sessionSearch.addEventListener("input", search);
  sessionRenameDialog.addEventListener("close", finishRename);
  close.addEventListener("click", actions.onClose);
  newSession.addEventListener("click", actions.onNewConversation);

  function renderSessions(): void {
    sessionList.replaceChildren();
    const query = sessionSearchQuery.trim().toLocaleLowerCase();
    const filtered = sessions.filter((session) =>
      session.title.toLocaleLowerCase().includes(query),
    );
    sessionEmpty.hidden = filtered.length > 0;
    sessionEmpty.textContent =
      sessions.length === 0 && !query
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
      const headingItem = ownerDocument.createElement("li");
      const heading = ownerDocument.createElement("h3");
      heading.className = "session-group-heading";
      heading.textContent = group;
      headingItem.append(heading);
      sessionList.append(headingItem);
      for (const session of entries) {
        const item = ownerDocument.createElement("li");
        item.className = "session-row";
        const button = ownerDocument.createElement("button");
        button.type = "button";
        button.className = "session-entry";
        button.title = `${session.title} · ${new Date(session.updatedAt).toLocaleString()}`;
        button.disabled =
          busy ||
          session.id === currentSessionId;
        if (session.id === currentSessionId) {
          button.classList.add("session-entry--current");
          button.setAttribute("aria-current", "page");
        }

        const icon = ownerDocument.createElementNS(
          "http://www.w3.org/2000/svg",
          "svg",
        );
        icon.setAttribute("viewBox", "0 0 24 24");
        icon.setAttribute("aria-hidden", "true");
        icon.classList.add("session-entry__icon");
        const iconPath = ownerDocument.createElementNS(
          "http://www.w3.org/2000/svg",
          "path",
        );
        iconPath.setAttribute("d", "M4 5h16v14H4zM8 9h8M8 13h5");
        icon.append(iconPath);

        const body = ownerDocument.createElement("span");
        body.className = "session-entry__body";
        const title = ownerDocument.createElement("span");
        title.className = "session-entry__title";
        title.textContent = session.title;
        const meta = ownerDocument.createElement("span");
        meta.className = "session-entry__meta";
        const time = ownerDocument.createElement("time");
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
          const readonly = ownerDocument.createElement("span");
          readonly.className = "session-entry__readonly";
          readonly.textContent = "Read-only";
          meta.append(readonly);
        }
        body.append(title, meta);
        button.append(icon, body);
        button.addEventListener("click", () => {
          if (button.disabled) {
            return;
          }
          actions.onSelect(session.id);
          actions.onClose();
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
    const menu = ownerDocument.createElement("details");
    menu.className = "session-menu";
    const summary = ownerDocument.createElement("summary");
    summary.title = "Session actions";
    summary.setAttribute("aria-label", `Actions for ${session.title}`);
    const icon = ownerDocument.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    for (const x of [5, 12, 19]) {
      const dot = ownerDocument.createElementNS(
        "http://www.w3.org/2000/svg",
        "circle",
      );
      dot.setAttribute("cx", String(x));
      dot.setAttribute("cy", "12");
      dot.setAttribute("r", "1");
      icon.append(dot);
    }
    summary.append(icon);
    const menuItems = ownerDocument.createElement("div");
    menuItems.className = "session-menu__items";
    const rename = ownerDocument.createElement("button");
    rename.type = "button";
    rename.textContent = "Rename";
    rename.disabled = Boolean(session.readOnly);
    rename.addEventListener("click", () => {
      if (rename.disabled || sessionRenameDialog.open) {
        return;
      }
      menu.open = false;
      renamingSessionId = session.id;
      sessionRenameInput.value = session.title;
      sessionRenameDialog.returnValue = "";
      sessionRenameDialog.showModal();
      sessionRenameInput.focus();
      sessionRenameInput.select();
    });
    const remove = ownerDocument.createElement("button");
    remove.type = "button";
    remove.textContent = "Delete";
    remove.disabled =
      Boolean(session.readOnly) ||
      (session.id === currentSessionId && busy);
    remove.addEventListener("click", () => {
      menu.open = false;
      if (!remove.disabled) {
        actions.onDelete(session.id);
      }
    });
    menuItems.append(rename, remove);
    menu.append(summary, menuItems);
    return menu;
  }

  return {
    get open(): boolean {
      return root.open;
    },
    setOpen(open: boolean): void {
      root.open = open;
    },
    update(entries: readonly ChatSessionSummary[], selectedId: string, requestBusy: boolean, readOnly: boolean): void {
      readOnlyBanner.hidden = !readOnly;
      newSession.disabled = requestBusy;
      if (sessions === entries && currentSessionId === selectedId && busy === requestBusy) {
        return;
      }
      sessions = entries;
      currentSessionId = selectedId;
      busy = requestBusy;
      renderSessions();
    },
    dispose(): void {
      clearTimeout(searchTimer);
      sessionSearch.removeEventListener("input", search);
      sessionRenameDialog.removeEventListener("close", finishRename);
      close.removeEventListener("click", actions.onClose);
      newSession.removeEventListener("click", actions.onNewConversation);
      sessionList.replaceChildren();
    },
  };
}
