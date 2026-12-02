import { mountChatView } from "./mountChatView";
import { createWebviewBridge } from "./bridge";
import { WebviewController } from "./controllers/WebviewController";

const controller = new WebviewController(createWebviewBridge());
const view = mountChatView(controller);
controller.start(view.handleResponse);

function disposeView(event: PageTransitionEvent): void {
  if (event.persisted) {
    return;
  }
  window.removeEventListener("pagehide", disposeView);
  view.dispose();
  controller.dispose();
}

window.addEventListener("pagehide", disposeView);
