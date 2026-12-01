import * as assert from "node:assert/strict";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { WebviewStateSnapshot } from "../chat/shared/protocol/types/snapshot.types";
import {
  applyExecutionUpdate,
  beginWebviewRequest,
  createWebviewState,
  finishWebviewRequest,
  restoreWebviewState,
} from "../chat/webview/state/webviewState";

const snapshot = {
  preferences: DEFAULT_CHAT_PREFERENCES,
  models: [],
  sessions: [],
  currentSessionId: "session",
  sessionStorage: { path: "/sessions", isDefault: true, available: true },
  status: "generating",
  chatConversation: [{ role: "user", content: "Hi" }],
  agentConversation: [],
  pendingAttachments: [],
  sessionReadOnly: false,
  executionStatus: "running",
  activeExecution: {
    active: true,
    requestId: "current",
    mode: "chat",
    phase: "generating-response",
    streamedContent: "Hello",
    streamedThinking: "First",
    inspector: { phase: "generating-response", events: [] },
  },
} satisfies WebviewStateSnapshot;

suite("Webview presentation state", () => {
  test("restores an accumulated stream and appends only subsequent deltas", () => {
    const restored = restoreWebviewState(snapshot);
    const updated = applyExecutionUpdate(restored, {
      type: "chatChunk",
      requestId: "current",
      content: " there",
      thinking: " step",
    });
    assert.equal(updated.streamedContent, "Hello there");
    assert.equal(updated.streamedThinking, "First step");
    assert.equal(restored.streamedContent, "Hello");
    assert.equal(updated.chatConversation, snapshot.chatConversation);

    assert.deepEqual(restoreWebviewState(snapshot), restored);
    const reconciled = restoreWebviewState({
      ...snapshot,
      activeExecution: {
        ...snapshot.activeExecution,
        streamedContent: updated.streamedContent,
        streamedThinking: updated.streamedThinking,
      },
    });
    assert.equal(reconciled.streamedContent, "Hello there");
    assert.equal(reconciled.chatConversation.length, 1);
  });

  test("ignores stale execution and inspector updates", () => {
    const state = beginWebviewRequest(createWebviewState(), "current", "agent");
    const stale = { requestId: "previous" };
    assert.equal(applyExecutionUpdate(state, {
      type: "chatChunk", ...stale, content: "stale", thinking: "",
    }), state);
    assert.equal(applyExecutionUpdate(state, { type: "chatDone", ...stale }), state);
    assert.equal(applyExecutionUpdate(state, {
      type: "inspectorUpdate", ...stale, inspector: { phase: "completed", events: [] },
    }), state);
  });

  test("records a completed response once and clears the active stream", () => {
    const restored = restoreWebviewState(snapshot);
    const completion = { type: "chatDone", requestId: "current" } as const;
    const finished = finishWebviewRequest(applyExecutionUpdate(restored, completion));
    assert.deepEqual(finished.chatConversation, [
      ...snapshot.chatConversation,
      { role: "assistant", content: "Hello", thinking: "First" },
    ]);
    assert.equal(finished.activeRequestId, null);
    assert.equal(finished.streamedContent, "");
    assert.equal(applyExecutionUpdate(finished, completion), finished);
  });
});
