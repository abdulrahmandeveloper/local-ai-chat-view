import type { WebviewRequest } from "../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../shared/protocol/types/response.types";
import { isExtensionResponse } from "../shared/protocol/validation/validateResponse";

type WebviewHostApi = {
  postMessage(message: WebviewRequest): void;
};

declare function acquireVsCodeApi(): WebviewHostApi;

export function createWebviewBridge(
  api = acquireVsCodeApi(),
  events: EventTarget = window,
) {
  return {
    postMessage(request: WebviewRequest): void {
      api.postMessage(request);
    },

    subscribe(onResponse: (response: ExtensionResponse) => void): () => void {
      const receive = (event: Event): void => {
        const { data } = event as MessageEvent<unknown>;
        if (isExtensionResponse(data)) {
          onResponse(data);
        }
      };

      const onPageHide = (event: Event): void => {
        if (!(event as PageTransitionEvent).persisted) {
          dispose();
        }
      };

      const dispose = (): void => {
        events.removeEventListener("message", receive);
        events.removeEventListener("pagehide", onPageHide);
      };

      events.addEventListener("message", receive);
      events.addEventListener("pagehide", onPageHide);
      return dispose;
    },
  };
}
