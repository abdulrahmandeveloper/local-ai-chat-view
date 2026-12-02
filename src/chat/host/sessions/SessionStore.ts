import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { AgentMessage } from "../../../agent/types/agent.types";
import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import type {
  ContextAllocation,
  ContextMemory,
  ContextSummary,
} from "../../shared/types/context.types";
import type {
  InferenceMetrics,
  InspectorEvent,
  InspectorSnapshot,
} from "../../shared/types/inspector.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import type { ChatPreferences } from "../../shared/types/preferences.types";
import type { ChatSessionSummary, PersistedSession } from "../../shared/types/session.types";
import { AttachmentStore } from "../../../attachments/AttachmentStore";

interface SessionIndex {
  schemaVersion: 1;
  sessions: ChatSessionSummary[];
  lastSessionId?: string;
}

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  createdAt: number;
}

export interface SessionLease {
  id: string;
  token: string;
}

export interface StorageMigrationLease {
  token: string;
}

export interface SessionMigrationResult {
  copied: number;
  originalCleanupErrors: string[];
}

const sessionIdPattern = /^[a-f0-9]{32}$/;

export class SessionStore {
  private readonly sessionsDirectory: string;
  private readonly locksDirectory: string;
  private readonly indexPath: string;
  private readonly coordinationLockPath: string;
  private readonly migrationLockPath: string;
  private readonly saveQueues = new Map<string, Promise<unknown>>();
  private readonly leaseRevisions = new Map<string, number>();
  private storageRootDevice?: number;
  readonly attachmentStore: AttachmentStore;

  constructor(private readonly storageRoot: string) {
    this.attachmentStore = new AttachmentStore(storageRoot);
    this.sessionsDirectory = join(storageRoot, "sessions");
    this.locksDirectory = join(storageRoot, ".session-locks");
    this.indexPath = join(storageRoot, "sessions-index.json");
    this.coordinationLockPath = join(this.locksDirectory, "coordination.lock");
    this.migrationLockPath = join(storageRoot, ".migration.lock");
  }

  async initialize(): Promise<{
    sessions: ChatSessionSummary[];
    lastSessionId?: string;
  }> {
    await mkdir(this.storageRoot, { recursive: true, mode: 0o700 });
    this.storageRootDevice = (await stat(this.storageRoot)).dev;
    await mkdir(this.sessionsDirectory, { recursive: true, mode: 0o700 });
    await mkdir(this.locksDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.sessionsDirectory, 0o700);
    await chmod(this.locksDirectory, 0o700);
    await this.assertContainedDirectory(this.sessionsDirectory);
    await this.assertContainedDirectory(this.locksDirectory);
    const index = await this.readIndex();
    return {
      sessions: index.sessions,
      ...(index.lastSessionId ? { lastSessionId: index.lastSessionId } : {}),
    };
  }

  async listSessions(): Promise<{
    sessions: ChatSessionSummary[];
    lastSessionId?: string;
  }> {
    const index = await this.readIndex();
    return {
      sessions: index.sessions,
      ...(index.lastSessionId ? { lastSessionId: index.lastSessionId } : {}),
    };
  }

  async loadSession(id: string): Promise<PersistedSession | undefined> {
    this.assertId(id);
    try {
      await this.assertRegularFile(this.sessionPath(id));
      const contents = await readFile(this.sessionPath(id), "utf8");
      const value: unknown = JSON.parse(contents);
      if (!this.isPersistedSession(value) || value.id !== id) {
        throw new Error("The session file has an invalid format.");
      }
      return value;
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {
        return undefined;
      }
      await this.quarantineSessionFile(id);
      await this.removeFromIndex(id);
      console.error(
        `Session ${id} could not be restored; its file was quarantined.`,
        error,
      );
      throw new Error(
        "This session is damaged and was moved aside. Other sessions are still available.",
      );
    }
  }

  async acquireSessionLock(
    id: string,
    migrationLease?: StorageMigrationLease,
  ): Promise<SessionLease | undefined> {
    this.assertId(id);
    await this.acquireIndexLock(this.coordinationLockPath);
    try {
      const migrationOwner = await this.readLockOwner(this.migrationLockPath);
      if (migrationOwner) {
        if (migrationOwner.token !== migrationLease?.token) {
          return undefined;
        }
      } else if (await this.removeStaleLock(this.migrationLockPath)) {
        // A dead migration can no longer prevent session access.
      } else {
        try {
          await stat(this.migrationLockPath);
          return undefined;
        } catch (error) {
          if (!this.isErrorCode(error, "ENOENT")) {
            throw error;
          }
        }
      }

      const lockPath = this.sessionLockPath(id);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await mkdir(lockPath, { mode: 0o700 });
          await this.assertContainedDirectory(lockPath);
          const lease: SessionLease = {
            id,
            token: randomBytes(16).toString("hex"),
          };
          await writeFile(
            join(lockPath, "owner.json"),
            JSON.stringify({
              pid: process.pid,
              host: hostname(),
              token: lease.token,
              createdAt: Date.now(),
            } satisfies LockOwner),
            { flag: "wx", mode: 0o600 },
          );
          return lease;
        } catch (error) {
          if (!this.isErrorCode(error, "EEXIST")) {
            await this.removeLockDirectory(lockPath);
            throw error;
          }
          if (!(await this.removeStaleLock(lockPath))) {
            return undefined;
          }
        }
      }
      return undefined;
    } finally {
      await rm(this.coordinationLockPath, { recursive: true, force: true });
    }
  }

  async listSessionFileIds(): Promise<string[]> {
    await this.assertContainedDirectory(this.sessionsDirectory);
    let names: string[];
    try {
      names = await readdir(this.sessionsDirectory);
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {
        return [];
      }
      throw error;
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter((id) => sessionIdPattern.test(id));
  }

  async migrateSessionsTo(
    destination: SessionStore,
    commitStoragePath: () => Promise<void>,
    moveOriginals: boolean,
  ): Promise<SessionMigrationResult> {
    const sourceBarrier = await this.acquireMigrationBarrier();
    if (!sourceBarrier) {
      throw new Error(
        "Session storage is already being migrated in another VS Code window.",
      );
    }
    let destinationBarrier: StorageMigrationLease | undefined;
    const sourceLeases = new Map<string, SessionLease>();
    const destinationLeases = new Map<string, SessionLease>();
    const copiedIds: string[] = [];
    let previousDestinationLastSession: string | undefined;
    let committed = false;
    let destinationMutated = false;
    const cleanupErrors: string[] = [];
    try {
      destinationBarrier = await destination.acquireMigrationBarrier();
      if (!destinationBarrier) {
        throw new Error(
          "The destination is being changed in another VS Code window.",
        );
      }
      previousDestinationLastSession = (await destination.listSessions())
        .lastSessionId;
      const sourceIds = await this.listSessionFileIds();
      const destinationIds = await destination.listSessionFileIds();
      const destinationIdSet = new Set(destinationIds);
      const conflicts = sourceIds.filter((id) => destinationIdSet.has(id));
      if (conflicts.length > 0) {
        throw new Error(
          `The destination already contains ${conflicts.length} matching session file(s). No sessions were overwritten.`,
        );
      }

      for (const id of sourceIds) {
        const lease = await this.acquireSessionLock(id, sourceBarrier);
        if (!lease) {
          throw new Error(
            "A session is being edited in another VS Code window. Close it or retry migration.",
          );
        }
        sourceLeases.set(id, lease);
      }

      const sourceIndex = await this.listSessions();
      for (const id of sourceIds) {
        const source = await this.loadSession(id);
        if (!source) {
          throw new Error(`Session ${id} disappeared during migration.`);
        }
        const lease = await destination.acquireSessionLock(
          id,
          destinationBarrier,
        );
        if (!lease) {
          throw new Error(
            "The destination changed during migration. No existing session was overwritten.",
          );
        }
        destinationLeases.set(id, lease);
        const attachmentReferences = [
          ...(source.pendingAttachments ?? []),
          ...source.chatConversation.flatMap(
            (message) => message.attachments ?? [],
          ),
          ...source.agentConversation.flatMap(
            (message) => message.attachments ?? [],
          ),
        ];
        await this.attachmentStore.copySessionTo(
          destination.attachmentStore,
          id,
          attachmentReferences,
        );
        copiedIds.push(id);
        destinationMutated = true;
        await destination.saveSession({ ...source, revision: 0 }, lease);
        const restored = await destination.loadSession(id);
        if (!restored || !this.sessionsMatch(source, restored)) {
          throw new Error(
            `Session ${id} failed verification at the destination.`,
          );
        }
      }
      if (
        sourceIndex.lastSessionId &&
        sourceIds.includes(sourceIndex.lastSessionId)
      ) {
        destinationMutated = true;
        await destination.setLastSession(sourceIndex.lastSessionId);
      }
      await commitStoragePath();
      committed = true;

      if (moveOriginals) {
        for (const id of sourceIds) {
          const lease = sourceLeases.get(id);
          if (!lease) {
            continue;
          }
          try {
            await this.deleteSession(id, lease);
          } catch (error) {
            cleanupErrors.push(`${id}: ${this.errorText(error)}`);
          }
        }
      }
      return { copied: copiedIds.length, originalCleanupErrors: cleanupErrors };
    } catch (error) {
      if (!committed && destinationBarrier && destinationMutated) {
        for (const id of copiedIds) {
          const lease = destinationLeases.get(id);
          if (!lease) {
            continue;
          }
          try {
            await destination.deleteSession(id, lease);
          } catch (rollbackError) {
            cleanupErrors.push(`${id}: ${this.errorText(rollbackError)}`);
          }
        }
        await destination.setLastSession(previousDestinationLastSession);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors.map((message) => new Error(message))],
          "Session migration failed and rollback was incomplete. Original sessions were retained.",
        );
      }
      throw error;
    } finally {
      for (const lease of sourceLeases.values()) {
        await this.releaseSessionLock(lease);
      }
      for (const lease of destinationLeases.values()) {
        await destination.releaseSessionLock(lease);
      }
      if (destinationBarrier) {
        await destination.releaseMigrationBarrier(destinationBarrier);
      }
      await this.releaseMigrationBarrier(sourceBarrier);
    }
  }

  async commitStorageSwitchWithoutMigration(
    commitStoragePath: () => Promise<void>,
  ): Promise<void> {
    const barrier = await this.acquireMigrationBarrier();
    if (!barrier) {
      throw new Error(
        "Session storage is already being changed in another VS Code window.",
      );
    }
    const leases: SessionLease[] = [];
    try {
      for (const id of await this.listSessionFileIds()) {
        const lease = await this.acquireSessionLock(id, barrier);
        if (!lease) {
          throw new Error(
            "A session is being edited in another VS Code window. Close it or retry.",
          );
        }
        leases.push(lease);
      }
      await commitStoragePath();
    } finally {
      for (const lease of leases) {
        await this.releaseSessionLock(lease);
      }
      await this.releaseMigrationBarrier(barrier);
    }
  }

  async isMigrationInProgress(): Promise<boolean> {
    if (this.storageRootDevice === undefined) {
      return false;
    }
    const owner = await this.readLockOwner(this.migrationLockPath);
    if (owner) {
      return true;
    }
    if (await this.removeStaleLock(this.migrationLockPath)) {
      return false;
    }
    try {
      await stat(this.migrationLockPath);
      return true;
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
  }

  async acquireMigrationBarrier(): Promise<StorageMigrationLease | undefined> {
    await this.acquireIndexLock(this.coordinationLockPath);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await mkdir(this.migrationLockPath, { mode: 0o700 });
          const lease = { token: randomBytes(16).toString("hex") };
          await writeFile(
            join(this.migrationLockPath, "owner.json"),
            JSON.stringify({
              pid: process.pid,
              host: hostname(),
              token: lease.token,
              createdAt: Date.now(),
            } satisfies LockOwner),
            { flag: "wx", mode: 0o600 },
          );
          return lease;
        } catch (error) {
          if (!this.isErrorCode(error, "EEXIST")) {
            await this.removeLockDirectory(this.migrationLockPath);
            throw error;
          }
          if (!(await this.removeStaleLock(this.migrationLockPath))) {
            return undefined;
          }
        }
      }
      return undefined;
    } finally {
      await rm(this.coordinationLockPath, { recursive: true, force: true });
    }
  }

  async releaseMigrationBarrier(lease: StorageMigrationLease): Promise<void> {
    const owner = await this.readLockOwner(this.migrationLockPath);
    if (owner?.token === lease.token) {
      await rm(this.migrationLockPath, { recursive: true, force: true });
    }
  }

  async releaseSessionLock(lease: SessionLease | undefined): Promise<void> {
    if (!lease) {
      return;
    }
    const lockPath = this.sessionLockPath(lease.id);
    const owner = await this.readLockOwner(lockPath);
    this.leaseRevisions.delete(lease.token);
    if (owner?.token !== lease.token) {
      return;
    }
    await rm(lockPath, { recursive: true, force: true });
  }

  async isSessionLocked(id: string, lease?: SessionLease): Promise<boolean> {
    this.assertId(id);
    const lockPath = this.sessionLockPath(id);
    const owner = await this.readLockOwner(lockPath);
    if (!owner) {
      if (await this.removeStaleLock(lockPath)) {
        return false;
      }
      try {
        await stat(lockPath);
        return true;
      } catch (error) {
        if (this.isErrorCode(error, "ENOENT")) {
          return false;
        }
        throw error;
      }
    }
    if (lease?.id === id && owner.token === lease.token) {
      return false;
    }
    if (await this.removeStaleLock(lockPath)) {
      return false;
    }
    return true;
  }

  async saveSession(
    session: Omit<PersistedSession, "revision"> & { revision: number },
    lease: SessionLease,
  ): Promise<number> {
    this.assertId(session.id);
    return this.enqueueSave(session.id, async () => {
      await this.assertLease(lease);
      const existing = await this.readSessionFile(session.id);
      const revision = existing?.revision ?? 0;
      const expectedRevision =
        this.leaseRevisions.get(lease.token) ?? session.revision;
      if (revision !== expectedRevision) {
        throw new Error(
          "This session changed in another VS Code window. Reopen it before saving.",
        );
      }
      const nextRevision = revision + 1;
      const persisted: PersistedSession = {
        ...session,
        schemaVersion: 1,
        revision: nextRevision,
      };
      if (!this.isPersistedSession(persisted)) {
        throw new Error("The session contains invalid data and was not saved.");
      }
      await mkdir(this.sessionsDirectory, { recursive: true });
      await this.atomicWrite(
        this.sessionPath(session.id),
        JSON.stringify(persisted),
      );
      this.leaseRevisions.set(lease.token, nextRevision);
      await this.updateIndex((index) => {
        const summary = this.toSummary(persisted);
        return {
          ...index,
          sessions: [
            summary,
            ...index.sessions.filter((item) => item.id !== summary.id),
          ].sort((left, right) => right.updatedAt - left.updatedAt),
        };
      });
      return nextRevision;
    });
  }

  async setLastSession(id: string | undefined): Promise<void> {
    if (id !== undefined) {
      this.assertId(id);
    }
    await this.updateIndex((index) => ({
      ...index,
      ...(id ? { lastSessionId: id } : { lastSessionId: undefined }),
    }));
  }

  async deleteSession(id: string, lease: SessionLease): Promise<void> {
    this.assertId(id);
    await this.enqueueSave(id, async () => {
      try {
        await this.assertLease(lease);
        try {
          await rm(this.sessionPath(id));
        } catch (error) {
          if (!this.isErrorCode(error, "ENOENT")) {
            throw error;
          }
        }
        await this.updateIndex((index) => ({
          ...index,
          sessions: index.sessions.filter((item) => item.id !== id),
          ...(index.lastSessionId === id ? { lastSessionId: undefined } : {}),
        }));
        await this.attachmentStore.removeSession(id);
      } finally {
        await this.releaseSessionLock(lease);
      }
    });
  }

  async refreshIndex(): Promise<ChatSessionSummary[]> {
    return (await this.readIndex()).sessions;
  }

  private async readIndex(): Promise<SessionIndex> {
    try {
      await this.assertRegularFile(this.indexPath);
      const parsed: unknown = JSON.parse(
        await readFile(this.indexPath, "utf8"),
      );
      if (this.isSessionIndex(parsed)) {
        const existing: ChatSessionSummary[] = [];
        for (const summary of parsed.sessions) {
          try {
            await stat(this.sessionPath(summary.id));
            existing.push(summary);
          } catch (error) {
            if (!this.isErrorCode(error, "ENOENT")) {
              throw error;
            }
          }
        }
        if (existing.length !== parsed.sessions.length) {
          const repaired = await this.updateIndex((index) => ({
            ...index,
            sessions: index.sessions.filter((item) =>
              existing.some((present) => present.id === item.id),
            ),
          }));
          return repaired;
        }
        return parsed;
      }
    } catch (error) {
      if (
        !this.isErrorCode(error, "ENOENT") &&
        !(error instanceof SyntaxError)
      ) {
        throw error;
      }
      if (error instanceof SyntaxError) {
        console.error(
          "The session index is damaged; rebuilding it from session files.",
          error,
        );
      }
    }
    const rebuilt = await this.rebuildIndex();
    await this.atomicWrite(this.indexPath, JSON.stringify(rebuilt));
    return rebuilt;
  }

  private async rebuildIndex(): Promise<SessionIndex> {
    await this.assertContainedDirectory(this.sessionsDirectory);
    let names: string[];
    try {
      names = await readdir(this.sessionsDirectory);
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {
        return { schemaVersion: 1, sessions: [] };
      }
      throw error;
    }
    const sessions: ChatSessionSummary[] = [];
    for (const name of names) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (!sessionIdPattern.test(id)) {
        continue;
      }
      try {
        const session = await this.readSessionFile(id);
        if (session) {
          sessions.push(this.toSummary(session));
        }
      } catch (error) {
        if (this.isErrorCode(error, "ENOENT")) {
          continue;
        }
        console.error(
          `Session ${id} could not be indexed and was quarantined.`,
          error,
        );
        await this.quarantineSessionFile(id);
      }
    }
    return {
      schemaVersion: 1,
      sessions: sessions.sort(
        (left, right) => right.updatedAt - left.updatedAt,
      ),
    };
  }

  private async readSessionFile(
    id: string,
  ): Promise<PersistedSession | undefined> {
    try {
      await this.assertRegularFile(this.sessionPath(id));
      const value: unknown = JSON.parse(
        await readFile(this.sessionPath(id), "utf8"),
      );
      if (!this.isPersistedSession(value) || value.id !== id) {
        throw new Error("The session file has an invalid format.");
      }
      return value;
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }
  }

  private async updateIndex(
    transform: (index: SessionIndex) => SessionIndex,
  ): Promise<SessionIndex> {
    const lockPath = join(this.locksDirectory, "index.lock");
    await this.acquireIndexLock(lockPath);
    try {
      let index: SessionIndex;
      try {
        await this.assertRegularFile(this.indexPath);
        const parsed: unknown = JSON.parse(
          await readFile(this.indexPath, "utf8"),
        );
        index = this.isSessionIndex(parsed)
          ? parsed
          : await this.rebuildIndex();
      } catch (error) {
        if (this.isErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
          index = await this.rebuildIndex();
        } else {
          throw error;
        }
      }
      const updated = transform(index);
      await this.atomicWrite(this.indexPath, JSON.stringify(updated));
      return updated;
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
  }

  private async acquireIndexLock(lockPath: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await mkdir(lockPath, { mode: 0o700 });
        await this.assertContainedDirectory(lockPath);
        await writeFile(
          join(lockPath, "owner.json"),
          JSON.stringify({
            pid: process.pid,
            host: hostname(),
            token: randomBytes(8).toString("hex"),
            createdAt: Date.now(),
          } satisfies LockOwner),
          { flag: "wx", mode: 0o600 },
        );
        return;
      } catch (error) {
        if (!this.isErrorCode(error, "EEXIST")) {
          await this.removeLockDirectory(lockPath);
          throw error;
        }
        if (await this.removeStaleLock(lockPath)) {
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    throw new Error(
      "Session metadata is busy in another VS Code window. Try again shortly.",
    );
  }

  private async assertLease(lease: SessionLease): Promise<void> {
    if (!sessionIdPattern.test(lease.id)) {
      throw new Error("Invalid session lock.");
    }
    const owner = await this.readLockOwner(this.sessionLockPath(lease.id));
    if (!owner || owner.token !== lease.token) {
      throw new Error(
        "This session is read-only because its editing lock was lost.",
      );
    }
  }

  private async readLockOwner(
    lockPath: string,
  ): Promise<LockOwner | undefined> {
    try {
      const lockDirectory = await lstat(lockPath);
      if (lockDirectory.isSymbolicLink() || !lockDirectory.isDirectory()) {
        throw new Error("Session lock path is not a local directory.");
      }
      await this.assertContainedDirectory(lockPath);
      const ownerPath = join(lockPath, "owner.json");
      await this.assertRegularFile(ownerPath);
      const value: unknown = JSON.parse(await readFile(ownerPath, "utf8"));
      if (
        typeof value === "object" &&
        value !== null &&
        "token" in value &&
        typeof value.token === "string" &&
        "pid" in value &&
        typeof value.pid === "number" &&
        "host" in value &&
        typeof value.host === "string" &&
        "createdAt" in value &&
        typeof value.createdAt === "number"
      ) {
        return value as LockOwner;
      }
      return undefined;
    } catch (error) {
      if (this.isErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
        return undefined;
      }
      throw error;
    }
  }

  private async removeStaleLock(lockPath: string): Promise<boolean> {
    const owner = await this.readLockOwner(lockPath);
    if (!owner) {
      try {
        const createdAt = (await stat(lockPath)).mtimeMs;
        if (Date.now() - createdAt > 30_000) {
          await rm(lockPath, { recursive: true, force: true });
          return true;
        }
      } catch (error) {
        if (this.isErrorCode(error, "ENOENT")) {
          return true;
        }
        throw error;
      }
      return false;
    }
    if (owner.host !== hostname()) {
      return false;
    }
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (!this.isErrorCode(error, "ESRCH")) {
        return false;
      }
      await rm(lockPath, { recursive: true, force: true });
      return true;
    }
  }

  private async removeLockDirectory(lockPath: string): Promise<void> {
    await rm(lockPath, { recursive: true, force: true });
  }

  private async removeFromIndex(id: string): Promise<void> {
    await this.updateIndex((index) => ({
      ...index,
      sessions: index.sessions.filter((item) => item.id !== id),
      ...(index.lastSessionId === id ? { lastSessionId: undefined } : {}),
    }));
  }

  private async quarantineSessionFile(id: string): Promise<void> {
    try {
      await rename(
        this.sessionPath(id),
        `${this.sessionPath(id)}.corrupt-${Date.now()}`,
      );
    } catch (error) {
      if (!this.isErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
  }

  private async enqueueSave<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.saveQueues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.saveQueues.set(id, next);
    try {
      return await next;
    } finally {
      if (this.saveQueues.get(id) === next) {
        this.saveQueues.delete(id);
      }
    }
  }

  private async atomicWrite(filePath: string, contents: string): Promise<void> {
    await this.assertContainedDirectory(dirname(filePath));
    const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    await writeFile(temporaryPath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    try {
      await rename(temporaryPath, filePath);
    } catch (error) {
      try {
        await rm(temporaryPath);
      } catch (cleanupError) {
        if (!this.isErrorCode(cleanupError, "ENOENT")) {
          throw cleanupError;
        }
      }
      throw error;
    }
  }

  private toSummary(session: PersistedSession): ChatSessionSummary {
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  private sessionsMatch(
    left: PersistedSession,
    right: PersistedSession,
  ): boolean {
    return (
      JSON.stringify({ ...left, revision: 0 }) ===
      JSON.stringify({ ...right, revision: 0 })
    );
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private sessionPath(id: string): string {
    this.assertId(id);
    return join(this.sessionsDirectory, `${id}.json`);
  }

  private sessionLockPath(id: string): string {
    this.assertId(id);
    return join(this.locksDirectory, `session-${id}.lock`);
  }

  private assertId(id: string): void {
    if (!sessionIdPattern.test(id) || basename(id) !== id) {
      throw new Error("Invalid session identifier.");
    }
  }

  private async assertRegularFile(filePath: string): Promise<void> {
    const details = await lstat(filePath);
    if (details.isSymbolicLink() || !details.isFile()) {
      throw new Error(
        "Session storage contains a non-regular file; access was denied.",
      );
    }
    await this.assertContainedDirectory(dirname(filePath));
  }

  private async assertContainedDirectory(directoryPath: string): Promise<void> {
    const root = await realpath(this.storageRoot);
    if ((await stat(root)).dev !== this.storageRootDevice) {
      throw new Error(
        "The session storage volume is unavailable or has changed.",
      );
    }
    const target = await realpath(directoryPath);
    const pathFromRoot = relative(root, target);
    if (
      pathFromRoot === ".." ||
      pathFromRoot.startsWith(`..${sep}`) ||
      isAbsolute(pathFromRoot)
    ) {
      throw new Error(
        "Session storage path escaped the extension global storage directory.",
      );
    }
  }

  private isSessionIndex(value: unknown): value is SessionIndex {
    return (
      typeof value === "object" &&
      value !== null &&
      "schemaVersion" in value &&
      value.schemaVersion === 1 &&
      "sessions" in value &&
      Array.isArray(value.sessions) &&
      value.sessions.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          "id" in item &&
          typeof item.id === "string" &&
          sessionIdPattern.test(item.id) &&
          "title" in item &&
          typeof item.title === "string" &&
          "createdAt" in item &&
          typeof item.createdAt === "number" &&
          "updatedAt" in item &&
          typeof item.updatedAt === "number",
      ) &&
      (!("lastSessionId" in value) ||
        (typeof value.lastSessionId === "string" &&
          sessionIdPattern.test(value.lastSessionId)))
    );
  }

  private isPersistedSession(value: unknown): value is PersistedSession {
    if (
      typeof value !== "object" ||
      value === null ||
      !("schemaVersion" in value) ||
      value.schemaVersion !== 1 ||
      !("revision" in value) ||
      typeof value.revision !== "number" ||
      !Number.isInteger(value.revision) ||
      value.revision < 1 ||
      !("id" in value) ||
      typeof value.id !== "string" ||
      !sessionIdPattern.test(value.id) ||
      !("title" in value) ||
      typeof value.title !== "string" ||
      !("createdAt" in value) ||
      typeof value.createdAt !== "number" ||
      !("updatedAt" in value) ||
      typeof value.updatedAt !== "number" ||
      !("titleIsCustom" in value) ||
      typeof value.titleIsCustom !== "boolean" ||
      !("preferences" in value) ||
      !this.isPreferences(value.preferences) ||
      !("chatConversation" in value) ||
      !Array.isArray(value.chatConversation) ||
      !value.chatConversation.every((message) =>
        this.isConversationMessage(
          message,
          typeof value.id === "string" ? value.id : "",
        ),
      ) ||
      !("agentConversation" in value) ||
      !Array.isArray(value.agentConversation) ||
      !value.agentConversation.every((message) =>
        this.isAgentMessage(
          message,
          typeof value.id === "string" ? value.id : "",
        ),
      ) ||
      ("pendingAttachments" in value &&
        (!Array.isArray(value.pendingAttachments) ||
          !value.pendingAttachments.every((item) =>
            this.isAttachmentReference(
              item,
              typeof value.id === "string" ? value.id : "",
            ),
          ))) ||
      !("executionStatus" in value) ||
      !(
        value.executionStatus === "idle" ||
        value.executionStatus === "running" ||
        value.executionStatus === "awaiting-approval" ||
        value.executionStatus === "completed" ||
        value.executionStatus === "cancelled" ||
        value.executionStatus === "failed" ||
        value.executionStatus === "interrupted"
      ) ||
      ("workspaceUri" in value && typeof value.workspaceUri !== "string") ||
      ("contextMemory" in value &&
        (!this.isContextMemory(value.contextMemory) ||
          (value.contextMemory.chat !== undefined &&
            value.contextMemory.chat.summarizedMessageCount >
              value.chatConversation.length) ||
          value.contextMemory.agent.some(
            (summary) =>
              !Array.isArray(value.agentConversation) ||
              summary.summarizedMessageCount > value.agentConversation.length,
          )))
    ) {
      return false;
    }
    if ("partialExecution" in value) {
      const partial = value.partialExecution;
      if (
        typeof partial !== "object" ||
        partial === null ||
        !("mode" in partial) ||
        (partial.mode !== "chat" && partial.mode !== "agent") ||
        !("content" in partial) ||
        typeof partial.content !== "string" ||
        !("thinking" in partial) ||
        typeof partial.thinking !== "string"
      ) {
        return false;
      }
    }
    return (
      !("lastInspector" in value) ||
      this.isInspectorSnapshot(value.lastInspector)
    );
  }

  private isPreferences(value: unknown): value is ChatPreferences {
    return (
      typeof value === "object" &&
      value !== null &&
      "mode" in value &&
      (value.mode === "chat" || value.mode === "agent") &&
      "systemPrompt" in value &&
      typeof value.systemPrompt === "string" &&
      "numCtx" in value &&
      typeof value.numCtx === "number" &&
      Number.isInteger(value.numCtx) &&
      "historyEnabled" in value &&
      typeof value.historyEnabled === "boolean" &&
      "maxIterations" in value &&
      typeof value.maxIterations === "number" &&
      Number.isInteger(value.maxIterations) &&
      (!("selectedModel" in value) ||
        typeof value.selectedModel === "string") &&
      (!("temperature" in value) || typeof value.temperature === "number") &&
      (!("numPredict" in value) || typeof value.numPredict === "number") &&
      (!("reasoningEffort" in value) ||
        value.reasoningEffort === "low" ||
        value.reasoningEffort === "medium" ||
        value.reasoningEffort === "high") &&
      (!("autoCompactContext" in value) ||
        typeof value.autoCompactContext === "boolean") &&
      (!("contextCompactionThreshold" in value) ||
        (typeof value.contextCompactionThreshold === "number" &&
          Number.isFinite(value.contextCompactionThreshold) &&
          value.contextCompactionThreshold >= 70 &&
          value.contextCompactionThreshold <= 95)) &&
      (!("reservedOutputTokens" in value) ||
        (typeof value.reservedOutputTokens === "number" &&
          Number.isInteger(value.reservedOutputTokens) &&
          value.reservedOutputTokens >= 64 &&
          value.reservedOutputTokens <= 32768)) &&
      (!("summaryTokenBudget" in value) ||
        (typeof value.summaryTokenBudget === "number" &&
          Number.isInteger(value.summaryTokenBudget) &&
          value.summaryTokenBudget >= 64 &&
          value.summaryTokenBudget <= 2048))
    );
  }

  private isContextMemory(value: unknown): value is ContextMemory {
    return (
      typeof value === "object" &&
      value !== null &&
      "schemaVersion" in value &&
      value.schemaVersion === 1 &&
      (!("chat" in value) ||
        value.chat === undefined ||
        this.isContextSummary(value.chat, false)) &&
      "agent" in value &&
      Array.isArray(value.agent) &&
      value.agent.length <= 20 &&
      value.agent.every((summary) => this.isContextSummary(summary, true))
    );
  }

  private isContextSummary(
    value: unknown,
    requireWorkspace: boolean,
  ): value is ContextSummary {
    return (
      typeof value === "object" &&
      value !== null &&
      "text" in value &&
      typeof value.text === "string" &&
      value.text.length > 0 &&
      value.text.length <= 20000 &&
      "summarizedMessageCount" in value &&
      typeof value.summarizedMessageCount === "number" &&
      Number.isInteger(value.summarizedMessageCount) &&
      value.summarizedMessageCount >= 0 &&
      "updatedAt" in value &&
      typeof value.updatedAt === "number" &&
      Number.isFinite(value.updatedAt) &&
      (!requireWorkspace ||
        ("workspaceUri" in value &&
          typeof value.workspaceUri === "string" &&
          value.workspaceUri.length <= 4096)) &&
      (!("workspaceUri" in value) ||
        (typeof value.workspaceUri === "string" &&
          value.workspaceUri.length <= 4096))
    );
  }

  private isConversationMessage(
    value: unknown,
    sessionId: string,
  ): value is ConversationMessage {
    return (
      typeof value === "object" &&
      value !== null &&
      "role" in value &&
      (value.role === "system" ||
        value.role === "user" ||
        value.role === "assistant") &&
      "content" in value &&
      typeof value.content === "string" &&
      (!("thinking" in value) || typeof value.thinking === "string") &&
      this.isMessageMetadata(value) &&
      (!("attachments" in value) ||
        (Array.isArray(value.attachments) &&
          value.attachments.length <= 12 &&
          value.attachments.every((item) =>
            this.isAttachmentReference(item, sessionId),
          )))
    );
  }

  private isAgentMessage(
    value: unknown,
    sessionId: string,
  ): value is AgentMessage {
    if (
      typeof value !== "object" ||
      value === null ||
      !("role" in value) ||
      (value.role !== "system" &&
        value.role !== "user" &&
        value.role !== "assistant" &&
        value.role !== "tool") ||
      !("content" in value) ||
      typeof value.content !== "string" ||
      ("thinking" in value && typeof value.thinking !== "string") ||
      ("name" in value && typeof value.name !== "string") ||
      ("workspaceUri" in value &&
        (typeof value.workspaceUri !== "string" ||
          value.workspaceUri.length > 4096)) ||
      !this.isMessageMetadata(value) ||
      ("attachments" in value &&
        (!Array.isArray(value.attachments) ||
          value.attachments.length > 12 ||
          !value.attachments.every((item) =>
            this.isAttachmentReference(item, sessionId),
          )))
    ) {
      return false;
    }

    if (!("tool_calls" in value)) {
      return true;
    }
    return (
      value.role === "assistant" &&
      Array.isArray(value.tool_calls) &&
      value.tool_calls.every(
        (call) =>
          typeof call === "object" &&
          call !== null &&
          "function" in call &&
          typeof call.function === "object" &&
          call.function !== null &&
          "name" in call.function &&
          typeof call.function.name === "string" &&
          "arguments" in call.function &&
          typeof call.function.arguments === "object" &&
          call.function.arguments !== null &&
          !Array.isArray(call.function.arguments),
      )
    );
  }

  private isAttachmentReference(
    value: unknown,
    sessionId: string,
  ): value is AttachmentReference {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const item = value as Record<string, unknown>;
    return (
      typeof item.id === "string" &&
      /^[a-f0-9]{32}$/.test(item.id) &&
      (item.kind === "file" ||
        item.kind === "folder" ||
        item.kind === "editor" ||
        item.kind === "selection" ||
        item.kind === "image" ||
        item.kind === "text") &&
      typeof item.name === "string" &&
      item.name.length > 0 &&
      item.name.length <= 256 &&
      typeof item.mediaType === "string" &&
      item.mediaType.length <= 100 &&
      typeof item.sizeBytes === "number" &&
      Number.isInteger(item.sizeBytes) &&
      item.sizeBytes > 0 &&
      item.sizeBytes <= 4 * 1024 * 1024 &&
      typeof item.contentHash === "string" &&
      /^[a-f0-9]{64}$/.test(item.contentHash) &&
      item.storageRef === `attachments/${sessionId}/${item.id}.bin` &&
      typeof item.createdAt === "number" &&
      Number.isFinite(item.createdAt) &&
      typeof item.estimatedContextCostTokens === "number" &&
      Number.isInteger(item.estimatedContextCostTokens) &&
      item.estimatedContextCostTokens >= 0 &&
      (!("workspaceRelativePath" in item) ||
        (typeof item.workspaceRelativePath === "string" &&
          item.workspaceRelativePath.length <= 2048 &&
          !item.workspaceRelativePath.includes("\0"))) &&
      (!("startLine" in item) ||
        (typeof item.startLine === "number" &&
          Number.isInteger(item.startLine) &&
          item.startLine > 0)) &&
      (!("endLine" in item) ||
        (typeof item.endLine === "number" &&
          Number.isInteger(item.endLine) &&
          item.endLine > 0)) &&
      (!("wasDirty" in item) || typeof item.wasDirty === "boolean")
    );
  }

  private isMessageMetadata(value: object): boolean {
    return (
      (!("id" in value) || typeof value.id === "string") &&
      (!("timestamp" in value) || typeof value.timestamp === "number") &&
      (!("model" in value) || typeof value.model === "string") &&
      (!("executionStatus" in value) ||
        value.executionStatus === "idle" ||
        value.executionStatus === "loading-model" ||
        value.executionStatus === "processing-request" ||
        value.executionStatus === "receiving-reasoning" ||
        value.executionStatus === "generating-response" ||
        value.executionStatus === "requesting-tool" ||
        value.executionStatus === "executing-tool" ||
        value.executionStatus === "awaiting-approval" ||
        value.executionStatus === "completed" ||
        value.executionStatus === "cancelled" ||
        value.executionStatus === "failed" ||
        value.executionStatus === "interrupted")
    );
  }

  private isInspectorSnapshot(value: unknown): value is InspectorSnapshot {
    return (
      typeof value === "object" &&
      value !== null &&
      "phase" in value &&
      typeof value.phase === "string" &&
      "events" in value &&
      Array.isArray(value.events) &&
      value.events.every((event) => this.isInspectorEvent(event)) &&
      (!("metrics" in value) || this.isMetrics(value.metrics)) &&
      (!("contextAllocation" in value) ||
        this.isContextAllocation(value.contextAllocation))
    );
  }

  private isContextAllocation(value: unknown): value is ContextAllocation {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const item = value as Record<string, unknown>;
    const numericFields = [
      "contextLength",
      "availableInputTokens",
      "estimatedInputTokens",
      "reservedOutputTokens",
      "remainingTokens",
      "utilization",
      "systemTokens",
      "toolDefinitionTokens",
      "summaryTokens",
      "recentMessageTokens",
      "attachmentTokens",
      "toolCallTokens",
      "toolResultTokens",
      "excludedMessageCount",
    ];
    return (
      item.estimated === true &&
      numericFields.every(
        (field) =>
          typeof item[field] === "number" &&
          Number.isFinite(item[field]) &&
          item[field] >= 0,
      ) &&
      (item.warning === undefined ||
        item.warning === "near-limit" ||
        item.warning === "over-limit")
    );
  }

  private isInspectorEvent(value: unknown): value is InspectorEvent {
    return (
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      typeof value.id === "number" &&
      "timestamp" in value &&
      typeof value.timestamp === "string" &&
      "type" in value &&
      typeof value.type === "string" &&
      "summary" in value &&
      typeof value.summary === "string" &&
      (!("iteration" in value) || typeof value.iteration === "number")
    );
  }

  private isMetrics(value: unknown): value is InferenceMetrics {
    return (
      typeof value === "object" &&
      value !== null &&
      "model" in value &&
      typeof value.model === "string" &&
      "contextLength" in value &&
      typeof value.contextLength === "number" &&
      "elapsedMs" in value &&
      typeof value.elapsedMs === "number" &&
      "generatedTokensEstimated" in value &&
      typeof value.generatedTokensEstimated === "boolean" &&
      "iterations" in value &&
      typeof value.iterations === "number" &&
      "executedTools" in value &&
      typeof value.executedTools === "number"
    );
  }

  private isErrorCode(error: unknown, code: string): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === code
    );
  }
}
