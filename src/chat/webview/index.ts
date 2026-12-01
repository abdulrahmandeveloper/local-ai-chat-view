import { mountChatView } from "../webview";
import { createWebviewBridge } from "./bridge";
import { WebviewController } from "./controllers/WebviewController";

const controller = new WebviewController(createWebviewBridge());
controller.start(mountChatView(controller));
