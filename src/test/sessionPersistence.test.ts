import * as assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../chat/host/sessions/SessionStore";
import { SessionPersistence } from "../chat/host/sessions/SessionPersistence";
import type { ChatSession } from "../chat/host/types/execution.types";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";

function createSession(id: string): ChatSession {
  return {
    schemaVersion: 1,
    id,
    revision: 0,
    title: "Conversation",
    createdAt: 1,
    updatedAt: 1,
    titleIsCustom: false,
    preferences: { ...DEFAULT_CHAT_PREFERENCES },
    chatConversation: [{ role: "user", content: "Hello" }],
    agentConversation: [],
    executionStatus: "idle",
    readOnly: false,
  };
}

suite("Session persistence", () => {
  test("shares lease acquisition and flushes writes in revision order", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-ai-persistence-"));
    try {
      const store = new SessionStore(root);
      await store.initialize();
      const session = createSession("a".repeat(32));
      const saved: number[] = [];
      const persistence = new SessionPersistence({
        getCurrent: () => session,
        getStore: () => store,
        onSaved: (entry) => saved.push(entry.revision),
        onScheduledError: (error) => assert.fail(String(error)),
      });

      const firstLease = persistence.acquireCurrentLease();
      assert.equal(persistence.acquireCurrentLease(), firstLease);
      const firstWrite = persistence.save();
      persistence.schedule();
      await persistence.flush();
      await firstWrite;
      assert.ok(await firstLease);
      assert.deepEqual(saved, [1, 2]);
      assert.equal((await store.loadSession(session.id))?.revision, 2);
      assert.equal((await store.listSessions()).lastSessionId, session.id);
      await store.releaseSessionLock(persistence.lease);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("skips a queued write when its session has already switched", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-ai-persistence-switch-"));
    try {
      const store = new SessionStore(root);
      await store.initialize();
      const first = createSession("a".repeat(32));
      const second = createSession("b".repeat(32));
      let current = first;
      const persistence = new SessionPersistence({
        getCurrent: () => current,
        getStore: () => store,
        onSaved: (session) => assert.equal(session.id, second.id),
        onScheduledError: (error) => assert.fail(String(error)),
      });
      const staleWrite = persistence.save();
      current = second;
      await persistence.flush();
      await staleWrite;

      assert.equal(await store.loadSession(first.id), undefined);
      assert.equal((await store.loadSession(second.id))?.revision, 1);
      await store.releaseSessionLock(persistence.lease);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
