import * as assert from "node:assert/strict";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { WebviewRequest } from "../chat/shared/protocol/types/request.types";
import type { WebviewStateSnapshot } from "../chat/shared/protocol/types/snapshot.types";
import { createWebviewBridge } from "../chat/webview/bridge";
import { WebviewController } from "../chat/webview/controllers/WebviewController";

suite("Webview controller", () => {
  test("subscribes before sending ready and restores state before rendering", () => {
    const snapshot: WebviewStateSnapshot = {
      preferences: DEFAULT_CHAT_PREFERENCES,
      models: [],
      sessions: [],
      currentSessionId: "restored-session",
      sessionStorage: { path: "/sessions", isDefault: true, available: true },
      status: "ready",
      chatConversation: [{ role: "user", content: "Hello" }],
      agentConversation: [],
      pendingAttachments: [],
      sessionReadOnly: false,
      executionStatus: "idle",
    };
    const events = new EventTarget();
    const requests: WebviewRequest[] = [];
    const rendered: string[] = [];
    const controller = new WebviewController(createWebviewBridge({
      postMessage(request) {
        requests.push(request);
        if (request.type === "webviewReady") {
          events.dispatchEvent(new MessageEvent("message", {
            data: { type: "stateSync", state: snapshot },
          }));
        }
      },
    }, events));

    controller.start((response, previousState) => {
      assert.equal(response.type, "stateSync");
      rendered.push(previousState.currentSessionId, controller.state.currentSessionId);
    });
    controller.start(() => assert.fail("registered a second listener"));
    controller.send({ type: "getModels" });

    assert.deepEqual(rendered, ["", "restored-session"]);
    assert.deepEqual(controller.state.chatConversation, snapshot.chatConversation);
    assert.deepEqual(requests, [{ type: "webviewReady" }, { type: "getModels" }]);
  });

  test("applies stream transitions before rendering and stops routing on disposal", () => {
    const events = new EventTarget();
    const controller = new WebviewController(
      createWebviewBridge({ postMessage: () => {} }, events),
    );
    const rendered: string[] = [];
    controller.start(() => rendered.push(controller.state.streamedContent));
    controller.beginRequest("current", "chat");

    function dispatchChunk(content: string): void {
      events.dispatchEvent(new MessageEvent("message", {
        data: { type: "chatChunk", requestId: "current", content, thinking: "" },
      }));
    }

    dispatchChunk("Hello");
    controller.dispose();
    dispatchChunk(" again");
    controller.finishRequest();

    assert.deepEqual(rendered, ["Hello"]);
    assert.equal(controller.state.activeRequestId, null);
    assert.equal(controller.state.streamedContent, "");
  });
});
