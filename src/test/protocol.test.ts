import * as assert from "node:assert/strict";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { WebviewStateSnapshot } from "../chat/shared/protocol/types/snapshot.types";
import { validateRequest } from "../chat/shared/protocol/validation/validateRequest";
import { isExtensionResponse } from "../chat/shared/protocol/validation/validateResponse";

suite("Webview protocol validation", () => {
  test("ignores untyped requests and rejects malformed typed requests", () => {
    assert.equal(validateRequest(null), undefined);
    assert.equal(validateRequest({ type: 1 }), undefined);
    assert.throws(() => validateRequest({ type: "switchSession", sessionId: "" }));
    assert.throws(() => validateRequest({ type: "unrecognized" }));
  });

  test("normalizes chat requests and rejects duplicate attachment IDs", () => {
    const request = {
      type: "chat",
      requestId: "request-1",
      payload: {
        model: "local-model",
        messages: [{ role: "user", content: "Hello" }],
        stream: true,
        options: { num_ctx: 4096 },
      },
    };
    assert.deepEqual(validateRequest(request), { ...request, attachmentIds: [] });

    const attachmentId = "a".repeat(32);
    assert.throws(
      () => validateRequest({ ...request, attachmentIds: [attachmentId, attachmentId] }),
      /Invalid attachment identifiers/,
    );
  });

  test("checks streamed response fields", () => {
    const chunk = {
      type: "chatChunk",
      requestId: "request-1",
      content: "Hello",
      thinking: "",
    };
    assert.equal(isExtensionResponse(chunk), true);
    assert.equal(isExtensionResponse({ ...chunk, thinking: null }), false);
    assert.equal(isExtensionResponse({ type: "unrecognized" }), false);
  });

  test("checks snapshots for initial sync and session switches", () => {
    const state = {
      preferences: DEFAULT_CHAT_PREFERENCES,
      models: [],
      sessions: [],
      currentSessionId: "",
      sessionStorage: { path: "/sessions", isDefault: true, available: true },
      status: "ready",
      chatConversation: [],
      agentConversation: [],
      pendingAttachments: [],
      sessionReadOnly: false,
      executionStatus: "idle",
    } satisfies WebviewStateSnapshot;

    assert.equal(isExtensionResponse({ type: "stateSync", state }), true);
    assert.equal(isExtensionResponse({ type: "sessionLoaded", state }), true);
    assert.equal(isExtensionResponse({
      type: "stateSync",
      state: { ...state, pendingAttachments: [{ id: "invalid" }] },
    }), false);
  });
});
