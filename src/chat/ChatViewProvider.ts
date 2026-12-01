import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { OllamaService } from "../service/ollama-service";
import {
  ChatPayload,
  ConversationMessage,
  ExtensionResponse,
  WebviewRequest,
} from "./types";

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "local-ai-chat-view.chatView";
  private readonly ollamaService = new OllamaService();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly timedOutRequests = new Set<string>();
  private readonly disposables = new Map<string, vscode.Disposable>();

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    const mediaUri = vscode.Uri.joinPath(this.extensionUri, "media");
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");

    const viewKey = `${Date.now()}-${Math.random()}`;
    const listener = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(webviewView, message);
    });
    const disposeListener = webviewView.onDidDispose(() => {
      listener.dispose();
      this.disposables.get(viewKey)?.dispose();
      this.disposables.delete(viewKey);
      for (const [requestId, controller] of this.activeControllers) {
        controller.abort();
        this.activeControllers.delete(requestId);
        this.timedOutRequests.delete(requestId);
      }
    });
    this.disposables.set(viewKey, disposeListener);

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaUri, distUri],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    void webviewView.webview.postMessage({
      type: "status",
      status: "connecting",
    } satisfies ExtensionResponse);
  }

  private async handleMessage(
    webviewView: vscode.WebviewView,
    message: unknown,
  ): Promise<void> {
    if (!this.isRecord(message) || typeof message.type !== "string") {
      return;
    }

    let request: WebviewRequest;
    try {
      request = this.validateRequest(message);
    } catch (error) {
      await this.post(webviewView, {
        type: "status",
        status: "error",
        message: this.errorMessage(error),
      });
      return;
    }

    if (request.type === "getModels") {
      await this.refreshModels(webviewView);
      return;
    }
    if (request.type === "cancel") {
      this.activeControllers.get(request.requestId)?.abort();
      return;
    }
    if (request.type === "newConversation") {
      for (const [requestId, controller] of this.activeControllers) {
        if (controller) {
          controller.abort();
          this.activeControllers.delete(requestId);
        }
      }
      return;
    }
    await this.generate(webviewView, request);
  }

  private async refreshModels(webviewView: vscode.WebviewView): Promise<void> {
    await this.post(webviewView, { type: "status", status: "connecting" });
    try {
      const models = await this.ollamaService.getModels();
      await this.post(webviewView, {
        type: "models",
        models: models.map((model) => ({
          name: model.name,
          size: model.size,
          modifiedAt: model.modified_at,
        })),
      });
      await this.post(webviewView, {
        type: "status",
        status: models.length > 0 ? "ready" : "error",
        message:
          models.length > 0
            ? undefined
            : "Ollama is running, but no models are installed.",
      });
    } catch (error) {
      await this.post(webviewView, {
        type: "models",
        models: [],
      });
      await this.post(webviewView, {
        type: "status",
        status: "disconnected",
        message: this.errorMessage(error),
      });
    }
  }

  private async generate(
    webviewView: vscode.WebviewView,
    request: Extract<WebviewRequest, { type: "chat" }>,
  ): Promise<void> {
    if (this.activeControllers.has(request.requestId)) {
      return;
    }
    const controller = new AbortController();
    this.activeControllers.set(request.requestId, controller);
    const timeout = setTimeout(() => {
      this.timedOutRequests.add(request.requestId);
      controller.abort();
    }, 120000);

    await this.post(webviewView, { type: "status", status: "generating" });
    await this.post(webviewView, {
      type: "requestInspector",
      requestId: request.requestId,
      payload: request.payload,
    });

    try {
      await this.ollamaService.chat(
        request.payload,
        controller.signal,
        (content, thinking) => {
          void this.post(webviewView, {
            type: "chatChunk",
            requestId: request.requestId,
            content,
            thinking,
          });
        },
      );
      await this.post(webviewView, {
        type: "chatDone",
        requestId: request.requestId,
      });
      await this.post(webviewView, { type: "status", status: "ready" });
    } catch (error) {
      if (controller.signal.aborted) {
        if (this.timedOutRequests.has(request.requestId)) {
          await this.post(webviewView, {
            type: "chatError",
            requestId: request.requestId,
            message: "Generation timed out after 120 seconds.",
          });
          await this.post(webviewView, {
            type: "status",
            status: "ready",
            message: "Generation timed out after 120 seconds.",
          });
          return;
        } else {
          await this.post(webviewView, {
            type: "chatCancelled",
            requestId: request.requestId,
          });
        }
      } else {
        await this.post(webviewView, {
          type: "chatError",
          requestId: request.requestId,
          message: this.errorMessage(error),
        });
        await this.post(webviewView, {
          type: "status",
          status: "ready",
          message: `Generation failed: ${this.errorMessage(error)}`,
        });
        clearTimeout(timeout);
        this.activeControllers.delete(request.requestId);
        this.timedOutRequests.delete(request.requestId);
        return;
      }
      await this.post(webviewView, { type: "status", status: "ready" });
    } finally {
      clearTimeout(timeout);
      this.activeControllers.delete(request.requestId);
      this.timedOutRequests.delete(request.requestId);
    }
  }

  private validateRequest(message: Record<string, unknown>): WebviewRequest {
    if (message.type === "getModels" || message.type === "newConversation") {
      return { type: message.type };
    }
    if (message.type === "cancel" && typeof message.requestId === "string") {
      return { type: "cancel", requestId: message.requestId };
    }
    if (
      message.type === "chat" &&
      typeof message.requestId === "string" &&
      this.isRecord(message.payload)
    ) {
      const payload = message.payload;
      if (
        typeof payload.model !== "string" ||
        payload.model.trim().length === 0 ||
        !Array.isArray(payload.messages) ||
        payload.stream !== true ||
        !this.isRecord(payload.options)
      ) {
        throw new Error("Invalid chat request.");
      }
      const messages: ConversationMessage[] = [];
      for (const item of payload.messages) {
        if (
          !this.isRecord(item) ||
          (item.role !== "system" &&
            item.role !== "user" &&
            item.role !== "assistant") ||
          typeof item.content !== "string"
        ) {
          throw new Error("Invalid conversation message.");
        }
        messages.push({ role: item.role, content: item.content });
      }
      const options = payload.options;
      if (
        typeof options.num_ctx !== "number" ||
        !Number.isInteger(options.num_ctx) ||
        options.num_ctx < 256
      ) {
        throw new Error("Invalid context length.");
      }
      const validPayload: ChatPayload = {
        model: payload.model,
        messages,
        stream: true,
        options: { num_ctx: options.num_ctx },
      };
      if (typeof options.temperature === "number") {
        validPayload.options.temperature = options.temperature;
      }
      if (
        typeof options.num_predict === "number" &&
        Number.isInteger(options.num_predict)
      ) {
        validPayload.options.num_predict = options.num_predict;
      }
      if (
        options.think === "low" ||
        options.think === "medium" ||
        options.think === "high"
      ) {
        validPayload.options.think = options.think;
      }
      return {
        type: "chat",
        requestId: message.requestId,
        payload: validPayload,
      };
    }
    throw new Error("Invalid message from the chat view.");
  }

  private async post(
    webviewView: vscode.WebviewView,
    message: ExtensionResponse,
  ): Promise<boolean> {
    return webviewView.webview.postMessage(message);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    return "An unexpected Ollama error occurred.";
  }

  private getHtml(webview: vscode.Webview): string {
    const html = readFileSync(
      join(this.extensionUri.fsPath, "media", "chat.html"),
      "utf8",
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "chat.css"),
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "chat.js"),
    );
    const nonce = randomBytes(16).toString("base64");

    return html
      .replaceAll("{{cspSource}}", webview.cspSource)
      .replaceAll("{{nonce}}", nonce)
      .replace("{{styleUri}}", styleUri.toString())
      .replace("{{scriptUri}}", scriptUri.toString());
  }
}
