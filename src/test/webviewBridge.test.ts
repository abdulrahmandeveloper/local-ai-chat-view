import * as assert from "node:assert/strict";
import type { WebviewRequest } from "../chat/shared/protocol/types/request.types";
import type { ExtensionResponse } from "../chat/shared/protocol/types/response.types";
import { createWebviewBridge } from "../chat/webview/bridge";

suite("Webview bridge", () => {
  test("sends the ready request and delivers only validated host responses", () => {
    const requests: WebviewRequest[] = [];
    const responses: ExtensionResponse[] = [];
    const events = new EventTarget();
    const bridge = createWebviewBridge(
      { postMessage: (request) => requests.push(request) },
      events,
    );
    const dispose = bridge.subscribe((response) => responses.push(response));

    bridge.postMessage({ type: "webviewReady" });
    events.dispatchEvent(new MessageEvent("message", { data: { type: "chatChunk" } }));
    const status = { type: "status", status: "ready" };
    events.dispatchEvent(new MessageEvent("message", { data: status }));

    assert.deepEqual(requests, [{ type: "webviewReady" }]);
    assert.deepEqual(responses, [status]);

    dispose();
    events.dispatchEvent(new MessageEvent("message", { data: status }));
    assert.deepEqual(responses, [status]);
  });

  test("keeps listening through cached page hides and cleans up on teardown", () => {
    const events = new EventTarget();
    const bridge = createWebviewBridge({ postMessage: () => {} }, events);
    const responses: ExtensionResponse[] = [];
    bridge.subscribe((response) => responses.push(response));

    const cachedHide = Object.assign(new Event("pagehide"), { persisted: true });
    const status = { type: "status", status: "ready" };

    events.dispatchEvent(cachedHide);
    events.dispatchEvent(new MessageEvent("message", { data: status }));
    events.dispatchEvent(new Event("pagehide"));
    events.dispatchEvent(new MessageEvent("message", { data: status }));

    assert.deepEqual(responses, [status]);
  });
});
