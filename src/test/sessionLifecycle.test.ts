import * as assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../chat/SessionStore";
import { SessionLifecycle } from "../chat/host/sessions/SessionLifecycle";

suite("Session lifecycle", () => {
  test("renames and deletes the selected stored session without changing the open session", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-ai-session-lifecycle-"));
    try {
      const store = new SessionStore(root);
      await store.initialize();
      const lifecycle = new SessionLifecycle<undefined>({
        getSessionStore: () => store,
        hasActiveRequests: () => false,
        resetAgentWorkspace: () => {},
        flushSessionSave: async () => {},
        persistCurrentSession: async () => {},
        ensureWritableSession: async () => true,
        post: async (_view, response) => {
          if (response.type === "sessionError") {
            assert.fail(response.message);
          }
          return true;
        },
        postState: async () => {},
        getStateSnapshot: () => assert.fail("The open session should stay selected."),
        loadModelCapabilities: async () => {},
        confirmDelete: async (title) => title === "Renamed",
        errorMessage: String,
      });
      const stored = lifecycle.current;
      const lease = await store.acquireSessionLock(stored.id);
      assert.ok(lease);
      await store.saveSession(stored, lease);
      await store.releaseSessionLock(lease);
      lifecycle.reset();
      const openId = lifecycle.current.id;
      await lifecycle.refreshSessionSummaries();

      await lifecycle.renameSession(stored.id, " Renamed ", undefined);
      assert.equal((await store.loadSession(stored.id))?.title, "Renamed");
      await lifecycle.deleteSession(stored.id, undefined);
      assert.equal(await store.loadSession(stored.id), undefined);
      assert.equal(lifecycle.current.id, openId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
