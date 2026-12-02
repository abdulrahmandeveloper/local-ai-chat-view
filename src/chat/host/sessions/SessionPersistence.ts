import type { SessionLease, SessionStore } from "../../SessionStore";
import type { ChatSession } from "../types/execution.types";

interface SessionPersistenceDependencies {
  getCurrent(): ChatSession;
  getStore(): SessionStore;
  onSaved(session: ChatSession): void;
  onScheduledError(error: unknown): void;
}

const saveDelayMs = 500;

export class SessionPersistence {
  lease?: SessionLease;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private writeQueue = Promise.resolve();
  private acquisition?: {
    session: ChatSession;
    store: SessionStore;
    result: Promise<SessionLease | undefined>;
  };

  constructor(private readonly dependencies: SessionPersistenceDependencies) {}

  hasContent(session = this.dependencies.getCurrent()): boolean {
    return (
      session.chatConversation.length > 0 ||
      session.agentConversation.length > 0 ||
      (session.pendingAttachments?.length ?? 0) > 0
    );
  }

  acquireCurrentLease(): Promise<SessionLease | undefined> {
    return this.acquireLease(this.dependencies.getCurrent(), this.dependencies.getStore());
  }

  private acquireLease(session: ChatSession, store: SessionStore): Promise<SessionLease | undefined> {
    if (this.lease?.id === session.id) {
      return Promise.resolve(this.lease);
    }
    if (this.acquisition?.session === session && this.acquisition.store === store) {
      return this.acquisition.result;
    }

    const result = store.acquireSessionLock(session.id).then(async (lease) => {
      if (!this.isCurrent(session, store)) {
        await store.releaseSessionLock(lease);
        return undefined;
      }
      this.lease = lease;
      if (!lease) {
        session.readOnly = true;
      }
      return lease;
    }).finally(() => {
      if (this.acquisition?.result === result) {
        this.acquisition = undefined;
      }
    });
    this.acquisition = { session, store, result };
    return result;
  }

  save(): Promise<void> {
    return this.enqueue(this.dependencies.getCurrent(), this.dependencies.getStore());
  }

  schedule(): void {
    const session = this.dependencies.getCurrent();
    const store = this.dependencies.getStore();
    this.cancelScheduledSave();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.enqueue(session, store).catch((error: unknown) => {
        if (this.isCurrent(session, store)) {
          this.dependencies.onScheduledError(error);
        }
      });
    }, saveDelayMs);
  }

  cancelScheduledSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
  }

  flush(): Promise<void> {
    this.cancelScheduledSave();
    return this.save();
  }

  private enqueue(session: ChatSession, store: SessionStore): Promise<void> {
    const write = this.writeQueue.then(() => this.write(session, store));
    this.writeQueue = write.catch(() => undefined);
    return write;
  }

  private isCurrent(session: ChatSession, store: SessionStore): boolean {
    return session === this.dependencies.getCurrent() && store === this.dependencies.getStore();
  }

  private async write(session: ChatSession, store: SessionStore): Promise<void> {
    if (!this.isCurrent(session, store) || session.readOnly || !this.hasContent(session)) {
      return;
    }
    const lease = await this.acquireLease(session, store);
    if (!this.isCurrent(session, store)) {
      return;
    }
    if (!lease) {
      throw new Error("Another VS Code window is editing this session; saving was stopped.");
    }
    const isNewSession = session.revision === 0;
    let revision: number;
    try {
      revision = await store.saveSession(
        {
          schemaVersion: 1,
          revision: session.revision,
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          titleIsCustom: session.titleIsCustom,
          preferences: { ...session.preferences },
          chatConversation: session.chatConversation,
          agentConversation: session.agentConversation,
          executionStatus: session.executionStatus,
          ...(session.partialExecution
            ? { partialExecution: session.partialExecution }
            : {}),
          ...(session.contextMemory
            ? { contextMemory: session.contextMemory }
            : {}),
          ...(session.lastInspector
            ? { lastInspector: session.lastInspector }
            : {}),
          ...(session.workspaceUri
            ? { workspaceUri: session.workspaceUri }
            : {}),
        },
        lease,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes("editing lock was lost") ||
          error.message.includes("changed in another VS Code window"))
      ) {
        session.readOnly = true;
      }
      throw error;
    }
    session.revision = revision;
    if (store === this.dependencies.getStore()) {
      this.dependencies.onSaved(session);
    }
    if (isNewSession && this.isCurrent(session, store)) {
      await store.setLastSession(session.id);
    }
  }
}
