import type { SessionPersistence } from "./SessionPersistence";
import { randomBytes } from "node:crypto";
import type { SessionStore } from "./SessionStore";
import { DEFAULT_CHAT_PREFERENCES } from "../../shared/constants/preferences.constants";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { WebviewStateSnapshot } from "../../shared/protocol/types/snapshot.types";
import type { InspectorEvent } from "../../shared/types/inspector.types";
import type { ChatPreferences } from "../../shared/types/preferences.types";
import type { ChatSessionSummary, PersistedSession } from "../../shared/types/session.types";
import type { ChatSession } from "../types/execution.types";
import { withMessageMetadata } from "../utilities/withMessageMetadata";

interface SessionLifecycleDependencies<View> {
  getSessionStore(): SessionStore;
  hasActiveRequests(): boolean;
  resetAgentWorkspace(): void;
  persistence: Pick<SessionPersistence, "lease" | "save" | "flush" | "acquireCurrentLease">;
  post(view: View, response: ExtensionResponse): Promise<boolean>;
  postState(view: View): Promise<void>;
  getStateSnapshot(): WebviewStateSnapshot;
  loadModelCapabilities(view: View, model: string): Promise<void>;
  confirmDelete(title: string): Promise<boolean>;
  errorMessage(error: unknown): string;
}

export class SessionLifecycle<View> {
  private readonly sessions = new Map<string, ChatSessionSummary>();
  private currentSession = this.createSession();

  constructor(private readonly dependencies: SessionLifecycleDependencies<View>) {}

  get current(): ChatSession {
    return this.currentSession;
  }

  private get sessionStore(): SessionStore {
    return this.dependencies.getSessionStore();
  }

  reset(preferences?: ChatPreferences): void {
    this.currentSession = this.createSession(preferences);
  }

  recordSavedSession(session: ChatSession): void {
    this.sessions.set(session.id, {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    });
  }

  async restoreSessionFromIndex(
    index: Awaited<ReturnType<SessionStore["initialize"]>>,
    fallbackPreferences?: ChatPreferences,
  ): Promise<void> {
    this.dependencies.persistence.lease = undefined;
    this.replaceSessionSummaries(index.sessions);
    if (!index.lastSessionId) {
      this.currentSession = this.createSession(fallbackPreferences);
      return;
    }
    const lease = await this.sessionStore.acquireSessionLock(
      index.lastSessionId,
    );
    let stored: PersistedSession | undefined;
    try {
      stored = await this.sessionStore.loadSession(index.lastSessionId);
    } catch (error) {
      await this.sessionStore.releaseSessionLock(lease);
      throw error;
    }
    if (!stored) {
      await this.sessionStore.releaseSessionLock(lease);
      await this.sessionStore.setLastSession(undefined);
      this.currentSession = this.createSession(fallbackPreferences);
      return;
    }
    this.currentSession = this.hydrateSession(stored, !lease);
    this.dependencies.persistence.lease = lease;
    if (
      lease &&
      (stored.executionStatus === "running" ||
        stored.executionStatus === "awaiting-approval")
    ) {
      this.recoverInterruptedSession();
      await this.dependencies.persistence.save();
    }
    await this.sessionStore.setLastSession(stored.id);
  }

  private createSession(
    preferences: ChatPreferences = DEFAULT_CHAT_PREFERENCES,
  ): ChatSession {
    const now = Date.now();
    return {
      schemaVersion: 1,
      revision: 0,
      id: randomBytes(16).toString("hex"),
      title: "New conversation",
      createdAt: now,
      updatedAt: now,
      titleIsCustom: false,
      preferences: { ...preferences },
      chatConversation: [],
      agentConversation: [],
      pendingAttachments: [],
      executionStatus: "idle",
      readOnly: false,
    };
  }

  async startNewSession(): Promise<void> {
    const preferences = { ...this.currentSession.preferences };
    await this.sessionStore.releaseSessionLock(this.dependencies.persistence.lease);
    this.dependencies.persistence.lease = undefined;
    this.currentSession = this.createSession(preferences);
    this.dependencies.resetAgentWorkspace();
  }

  touchCurrentSession(userText?: string): void {
    const session = this.currentSession;
    const title = userText?.trim().replace(/\s+/g, " ").slice(0, 64);
    if (
      !session.titleIsCustom &&
      session.title === "New conversation" &&
      title
    ) {
      session.title = title;
    }
    session.updatedAt = Date.now();
  }

  sessionSummaries(): ChatSessionSummary[] {
    return [...this.sessions.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((summary) => ({
        ...summary,
        ...(summary.id === this.currentSession.id &&
        this.currentSession.readOnly
          ? { readOnly: true }
          : {}),
      }));
  }

  async postSessions(
    view: View,
    query = "",
  ): Promise<void> {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    await this.dependencies.post(view, {
      type: "sessionsUpdated",
      sessions: this.sessionSummaries().filter((session) =>
        session.title.toLocaleLowerCase().includes(normalizedQuery),
      ),
      currentSessionId: this.currentSession.id,
      query,
    });
  }

  async refreshSessionSummaries(): Promise<void> {
    if (this.currentSession.readOnly && !this.dependencies.hasActiveRequests()) {
      const lease = await this.sessionStore.acquireSessionLock(
        this.currentSession.id,
      );
      if (lease) {
        let stored: PersistedSession | undefined;
        try {
          stored = await this.sessionStore.loadSession(this.currentSession.id);
        } catch (error) {
          await this.sessionStore.releaseSessionLock(lease);
          throw error;
        }
        if (stored) {
          this.currentSession = this.hydrateSession(stored, false);
          this.dependencies.persistence.lease = lease;
          if (
            stored.executionStatus === "running" ||
            stored.executionStatus === "awaiting-approval"
          ) {
            this.recoverInterruptedSession();
            await this.dependencies.persistence.save();
          }
        } else {
          await this.sessionStore.releaseSessionLock(lease);
          this.currentSession = this.createSession(this.currentSession.preferences);
          this.dependencies.persistence.lease = undefined;
        }
      }
    }
    const index = await this.sessionStore.listSessions();
    this.replaceSessionSummaries(index.sessions);
    for (const summary of index.sessions) {
      const readOnly =
        summary.id === this.currentSession.id
          ? this.currentSession.readOnly
          : await this.sessionStore.isSessionLocked(summary.id);
      this.sessions.set(summary.id, {
        ...summary,
        ...(readOnly ? { readOnly: true } : {}),
      });
    }
  }

  private replaceSessionSummaries(summaries: ChatSessionSummary[]): void {
    this.sessions.clear();
    for (const summary of summaries) {
      this.sessions.set(summary.id, { ...summary });
    }
  }

  async ensureWritableSession(
    view: View,
    requestId?: string,
  ): Promise<boolean> {
    const session = this.currentSession;
    if (session.readOnly) {
      const message =
        "This session is open read-only in another VS Code window.";
      if (requestId) {
        await this.dependencies.post(view, { type: "chatError", requestId, message });
      } else {
        await this.postSessionError(view, message);
      }
      return false;
    }
    if (!(await this.dependencies.persistence.acquireCurrentLease())) {
      if (session === this.currentSession) {
        const message =
          "Another VS Code window is editing this session. It is now read-only.";
        if (requestId) {
          await this.dependencies.post(view, { type: "chatError", requestId, message });
        } else {
          await this.postSessionError(view, message);
        }
        await this.dependencies.postState(view);
      }
      return false;
    }
    return true;
  }

  async switchSession(
    sessionId: string,
    view: View,
  ): Promise<void> {
    if (sessionId === this.currentSession.id) {
      await this.dependencies.postState(view);
      return;
    }
    await this.refreshSessionSummaries();
    if (!this.sessions.has(sessionId)) {
      await this.postSessionError(view, "That conversation no longer exists.");
      await this.postSessions(view);
      return;
    }
    await this.dependencies.persistence.flush();
    let loaded: PersistedSession | undefined;
    try {
      loaded = await this.sessionStore.loadSession(sessionId);
    } catch (error) {
      await this.postSessionError(view, this.dependencies.errorMessage(error));
      await this.postSessions(view);
      return;
    }
    if (!loaded) {
      await this.postSessionError(
        view,
        "That conversation could not be found.",
      );
      await this.refreshSessionSummaries();
      await this.postSessions(view);
      return;
    }
    const nextLease = await this.sessionStore.acquireSessionLock(sessionId);
    try {
      loaded = await this.sessionStore.loadSession(sessionId);
    } catch (error) {
      await this.sessionStore.releaseSessionLock(nextLease);
      await this.postSessionError(view, this.dependencies.errorMessage(error));
      await this.refreshSessionSummaries();
      await this.postSessions(view);
      return;
    }
    if (!loaded) {
      await this.sessionStore.releaseSessionLock(nextLease);
      await this.postSessionError(
        view,
        "That conversation was deleted before it could be opened.",
      );
      await this.refreshSessionSummaries();
      await this.postSessions(view);
      return;
    }
    const previousLease = this.dependencies.persistence.lease;
    this.currentSession = this.hydrateSession(loaded, !nextLease);
    this.dependencies.persistence.lease = nextLease;
    this.dependencies.resetAgentWorkspace();
    if (
      nextLease &&
      (loaded.executionStatus === "running" ||
        loaded.executionStatus === "awaiting-approval")
    ) {
      this.recoverInterruptedSession();
      await this.dependencies.persistence.save();
    }
    await this.sessionStore.setLastSession(sessionId);
    await this.sessionStore.releaseSessionLock(previousLease);
    await this.refreshSessionSummaries();
    await this.dependencies.post(view, {
      type: "sessionLoaded",
      state: this.dependencies.getStateSnapshot(),
    });
    if (this.currentSession.preferences.selectedModel) {
      void this.dependencies.loadModelCapabilities(view, this.currentSession.preferences.selectedModel);
    }
  }

  async renameSession(
    sessionId: string,
    titleValue: string,
    view: View,
  ): Promise<void> {
    if (!this.sessions.has(sessionId)) {
      await this.postSessionError(view, "That conversation no longer exists.");
      return;
    }
    const title = titleValue.trim();
    if (!title || title.length > 80) {
      await this.postSessionError(
        view,
        "Session titles must contain 1 to 80 characters.",
      );
      return;
    }
    if (sessionId === this.currentSession.id) {
      if (!(await this.ensureWritableSession(view))) {
        return;
      }
      this.currentSession.title = title;
      this.currentSession.titleIsCustom = true;
      this.currentSession.updatedAt = Date.now();
      await this.dependencies.persistence.save();
    } else {
      const lease = await this.sessionStore.acquireSessionLock(sessionId);
      if (!lease) {
        await this.postSessionError(
          view,
          "This conversation is being edited in another VS Code window.",
        );
        await this.refreshSessionSummaries();
        await this.postSessions(view);
        return;
      }
      try {
        const stored = await this.sessionStore.loadSession(sessionId);
        if (!stored) {
          throw new Error("That conversation no longer exists.");
        }
        await this.sessionStore.saveSession(
          {
            ...stored,
            title,
            titleIsCustom: true,
            updatedAt: Date.now(),
          },
          lease,
        );
      } catch (error) {
        await this.postSessionError(view, this.dependencies.errorMessage(error));
      } finally {
        await this.sessionStore.releaseSessionLock(lease);
      }
    }
    await this.refreshSessionSummaries();
    await this.postSessions(view);
  }

  async deleteSession(
    sessionId: string,
    view: View,
  ): Promise<void> {
    const summary = this.sessions.get(sessionId);
    if (!summary) {
      await this.postSessionError(view, "That conversation no longer exists.");
      return;
    }
    if (sessionId === this.currentSession.id && this.dependencies.hasActiveRequests()) {
      await this.postSessionError(
        view,
        "Stop or finish the active request before deleting this conversation.",
      );
      return;
    }
    if (sessionId === this.currentSession.id) {
      await this.dependencies.persistence.flush();
    }
    if (!(await this.dependencies.confirmDelete(summary.title))) {
      return;
    }
    const lease =
      sessionId === this.currentSession.id
        ? this.dependencies.persistence.lease
        : await this.sessionStore.acquireSessionLock(sessionId);
    if (!lease) {
      await this.postSessionError(
        view,
        "This conversation is being edited in another VS Code window.",
      );
      await this.refreshSessionSummaries();
      await this.postSessions(view);
      return;
    }
    const deletingCurrent = sessionId === this.currentSession.id;
    try {
      await this.sessionStore.deleteSession(sessionId, lease);
    } catch (error) {
      await this.postSessionError(view, this.dependencies.errorMessage(error));
      if (!deletingCurrent) {
        await this.sessionStore.releaseSessionLock(lease);
      }
      return;
    }
    if (deletingCurrent) {
      const preferences = { ...this.currentSession.preferences };
      this.dependencies.persistence.lease = undefined;
      this.currentSession = this.createSession(preferences);
      this.dependencies.resetAgentWorkspace();
      await this.sessionStore.setLastSession(undefined);
    }
    await this.refreshSessionSummaries();
    if (deletingCurrent) {
      const next = this.sessionSummaries()[0];
      if (next) {
        await this.switchSession(next.id, view);
        return;
      }
    }
    await this.dependencies.postState(view);
  }

  async postSessionError(
    view: View,
    message: string,
  ): Promise<void> {
    await this.dependencies.post(view, { type: "sessionError", message });
  }

  private hydrateSession(
    stored: PersistedSession,
    readOnly: boolean,
  ): ChatSession {
    return {
      ...stored,
      pendingAttachments: stored.pendingAttachments ?? [],
      readOnly,
    };
  }

  private recoverInterruptedSession(): void {
    const session = this.currentSession;
    const partial = session.partialExecution;
    if (partial && (partial.content || partial.thinking)) {
      const message = withMessageMetadata({
        role: "assistant",
        content: partial.content,
        ...(partial.thinking ? { thinking: partial.thinking } : {}),
        executionStatus: "interrupted",
      });
      if (partial.mode === "agent") {
        session.agentConversation.push(message);
      } else {
        session.chatConversation.push(message);
      }
    }
    session.partialExecution = undefined;
    session.executionStatus = "interrupted";
    if (session.lastInspector) {
      const event: InspectorEvent = {
        id: (session.lastInspector.events.at(-1)?.id ?? 0) + 1,
        timestamp: new Date().toISOString(),
        type: "interrupted",
        summary: "Execution was interrupted when VS Code closed.",
      };
      session.lastInspector = {
        ...session.lastInspector,
        phase: "interrupted",
        events: [...session.lastInspector.events, event].slice(-100),
      };
    }
  }
}
