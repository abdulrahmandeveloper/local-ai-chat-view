import type { WebviewRequest } from "../../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { createWebviewBridge } from "../bridge";
import {
  applyExecutionUpdate,
  beginWebviewRequest,
  createWebviewState,
  finishWebviewRequest,
  restoreWebviewState,
} from "../state/webviewState";
import type { ChatMode, ChatViewState } from "../types/webviewState.types";

export class WebviewController {
  private viewState = createWebviewState();
  private unsubscribe?: () => void;

  constructor(
    private readonly bridge: ReturnType<typeof createWebviewBridge>,
  ) {}

  get state(): ChatViewState {
    return this.viewState;
  }

  start(
    onResponse: (
      response: ExtensionResponse,
      previousState: ChatViewState,
    ) => void,
  ): void {
    if (this.unsubscribe) {
      return;
    }

    this.unsubscribe = this.bridge.subscribe((response) => {
      const previousState = this.viewState;
      switch (response.type) {
        case "stateSync":
        case "sessionLoaded":
          this.viewState = restoreWebviewState(response.state);
          break;
        case "chatChunk":
        case "chatDone":
        case "agentDone":
        case "agentHistory":
        case "inspectorUpdate":
          this.viewState = applyExecutionUpdate(previousState, response);
          break;
      }
      onResponse(response, previousState);
    });
    this.send({ type: "webviewReady" });
  }

  send(request: WebviewRequest): void {
    this.bridge.postMessage(request);
  }

  beginRequest(requestId: string, mode: ChatMode): void {
    this.viewState = beginWebviewRequest(this.viewState, requestId, mode);
  }

  finishRequest(): void {
    this.viewState = finishWebviewRequest(this.viewState);
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}
