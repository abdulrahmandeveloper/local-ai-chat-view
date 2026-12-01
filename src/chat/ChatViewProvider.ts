import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { AgentService } from "../agent/AgentService";
import { ApprovalHandler, ToolApprovalRequest, ToolRegistry } from "../agent/ToolRegistry";
import { WorkspaceService } from "../services/WorkspaceService";
import { OllamaService } from "../service/ollama-service";
import {
  AgentMessage,
  AgentPayload,
  ChatPayload,
  ConversationMessage,
  ExtensionResponse,
  PendingToolApproval,
  WebviewRequest,
} from "./types";

interface ActiveRequest {
  view: vscode.WebviewView;
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
  kind: "chat" | "agent";
  timedOut: boolean;
}

interface PendingApproval {
  requestId: string;
  view: vscode.WebviewView;
  resolve: (approved: boolean) => void;
  abortHandler: () => void;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "local-ai-chat-view.chatView";
  private readonly ollamaService = new OllamaService();
  private readonly activeRequests = new Map<string, ActiveRequest>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly agentWorkspaces = new WeakMap<
    vscode.WebviewView,
    vscode.WorkspaceFolder
  >();

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    const mediaUri = vscode.Uri.joinPath(this.extensionUri, "media");
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");
    const listener = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(webviewView, message);
    });

    webviewView.onDidDispose(() => {
      listener.dispose();
      this.cancelRequestsForView(webviewView);
    });
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaUri, distUri],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    void this.post(webviewView, { type: "status", status: "connecting" });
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
    } else if (request.type === "cancel") {
      this.cancelRequest(request.requestId, webviewView);
    } else if (request.type === "approveTool") {
      this.resolveApproval(request.approvalId, request.approved, webviewView);
    } else if (request.type === "newConversation") {
      this.cancelRequestsForView(webviewView);
    } else if (request.type === "chat") {
      await this.generateChat(webviewView, request.requestId, request.payload);
    } else {
      await this.generateAgent(webviewView, request.requestId, request.payload);
    }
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
      await this.post(webviewView, { type: "models", models: [] });
      await this.post(webviewView, {
        type: "status",
        status: "disconnected",
        message: this.errorMessage(error),
      });
    }
  }

  private async generateChat(
    view: vscode.WebviewView,
    requestId: string,
    payload: ChatPayload,
  ): Promise<void> {
    const active = this.beginRequest(view, requestId, "chat", 120000);
    if (!active) {return;}
    await this.post(view, { type: "status", status: "generating" });
    await this.post(view, {
      type: "requestInspector",
      requestId,
      request: { mode: "chat", payload },
    });
    try {
      await this.ollamaService.chat(payload, active.controller.signal, (content, thinking) => {
        void this.post(view, { type: "chatChunk", requestId, content, thinking });
      });
      if (!active.controller.signal.aborted) {
        await this.post(view, { type: "chatDone", requestId });
      } else {
        await this.postChatTermination(view, requestId, active);
      }
    } catch (error) {
      await this.postChatFailure(view, requestId, active, error);
    } finally {
      this.endRequest(requestId);
      await this.post(view, { type: "status", status: "ready" });
    }
  }

  private async generateAgent(
    view: vscode.WebviewView,
    requestId: string,
    payload: AgentPayload,
  ): Promise<void> {
    const active = this.beginRequest(view, requestId, "agent", 600000);
    if (!active) {return;}
    await this.post(view, { type: "status", status: "generating" });
    try {
      const folder = await this.selectTrustedWorkspace(view);
      if (active.controller.signal.aborted) {
        await this.postChatTermination(view, requestId, active);
        return;
      }
      const registry = new ToolRegistry(new WorkspaceService(folder));
      const service = new AgentService(this.ollamaService, registry);
      const approval: ApprovalHandler = (details) =>
        this.requestApproval(view, requestId, active.controller.signal, details);

      const result = await service.run(payload, active.controller.signal, {
        onChunk: (content, thinking) => {
          void this.post(view, {
            type: "chatChunk",
            requestId,
            content,
            thinking,
          });
        },
        onStatus: (status) => {
          void this.post(view, {
            type: "agentStatus",
            status: { ...status, requestId },
          });
        },
        onApproval: approval,
        onToolResult: (toolResult) => {
          void this.post(view, {
            type: "toolResult",
            requestId,
            ...toolResult,
          });
        },
        onRequest: (request) => {
          void this.post(view, {
            type: "requestInspector",
            requestId,
            request: { mode: "agent", payload: request },
          });
        },
        onHistory: (messages) => {
          void this.post(view, {
            type: "agentHistory",
            requestId,
            messages,
          });
        },
      });
      if (!active.controller.signal.aborted) {
        await this.post(view, {
          type: "agentDone",
          requestId,
          messages: result.messages,
        });
      } else {
        await this.postChatTermination(view, requestId, active);
      }
    } catch (error) {
      await this.postChatFailure(view, requestId, active, error);
    } finally {
      this.endRequest(requestId);
      await this.post(view, { type: "status", status: "ready" });
    }
  }

  private async selectTrustedWorkspace(
    view: vscode.WebviewView,
  ): Promise<vscode.WorkspaceFolder> {
    if (!vscode.workspace.isTrusted) {
      throw new Error(
        "Agent mode requires a trusted workspace. Trust it using VS Code's Workspace Trust controls, then retry.",
      );
    }
    const existing = this.agentWorkspaces.get(view);
    if (
      existing &&
      vscode.workspace.workspaceFolders?.some((folder) => folder.uri.toString() === existing.uri.toString())
    ) {
      return existing;
    }
    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    if (workspaceFolders.length === 0) {
      throw new Error(
        "No workspace folder is open in this VS Code window. Use File > Open Folder, then retry Agent mode.",
      );
    }
    const folder =
      workspaceFolders.length === 1
        ? workspaceFolders[0]
        : await vscode.window.showWorkspaceFolderPick({
            placeHolder: "Choose the workspace folder Agent mode may access",
          });
    if (!folder) {
      throw new Error("Choose a workspace folder in the picker to use Agent mode.");
    }
    if (folder.uri.scheme !== "file") {
      throw new Error("Agent mode only supports local file-system workspaces.");
    }
    this.agentWorkspaces.set(view, folder);
    return folder;
  }

  private beginRequest(
    view: vscode.WebviewView,
    requestId: string,
    kind: "chat" | "agent",
    timeoutMs: number,
  ): ActiveRequest | undefined {
    if (this.activeRequests.has(requestId)) {return undefined;}
    if ([...this.activeRequests.values()].some((request) => request.view === view)) {
      void this.post(view, {
        type: "status",
        status: "error",
        message: "A request is already active in this chat view.",
      });
      return undefined;
    }
    const controller = new AbortController();
    const active: ActiveRequest = {
      view,
      controller,
      kind,
      timedOut: false,
      timeout: setTimeout(() => {
        active.timedOut = true;
        controller.abort();
      }, timeoutMs),
    };
    this.activeRequests.set(requestId, active);
    return active;
  }

  private endRequest(requestId: string): void {
    const active = this.activeRequests.get(requestId);
    if (active) {clearTimeout(active.timeout);}
    this.activeRequests.delete(requestId);
    for (const [approvalId, approval] of this.pendingApprovals) {
      if (approval.requestId === requestId) {
        approval.resolve(false);
        this.removeApproval(approvalId, approval);
      }
    }
  }

  private cancelRequest(requestId: string, view: vscode.WebviewView): void {
    const active = this.activeRequests.get(requestId);
    if (active?.view === view) {active.controller.abort();}
  }

  private cancelRequestsForView(view: vscode.WebviewView): void {
    for (const [requestId, active] of this.activeRequests) {
      if (active.view === view) {
        active.controller.abort();
        this.endRequest(requestId);
      }
    }
  }

  private requestApproval(
    view: vscode.WebviewView,
    requestId: string,
    signal: AbortSignal,
    details: ToolApprovalRequest,
  ): Promise<boolean> {
    if (signal.aborted) {return Promise.resolve(false);}
    const approval: PendingToolApproval = {
      ...details,
      requestId,
    };
    return new Promise<boolean>((resolve) => {
      const abortHandler = () => {
        this.removeApproval(details.approvalId);
        resolve(false);
      };
      const pending: PendingApproval = {
        requestId,
        view,
        resolve,
        abortHandler,
      };
      this.pendingApprovals.set(details.approvalId, pending);
      signal.addEventListener("abort", abortHandler, { once: true });
      void this.post(view, { type: "toolApproval", approval }).then((sent) => {
        if (!sent) {
          this.activeRequests.get(requestId)?.controller.abort();
          this.removeApproval(details.approvalId, pending);
          resolve(false);
        }
      });
    });
  }

  private resolveApproval(
    approvalId: string,
    approved: boolean,
    view: vscode.WebviewView,
  ): void {
    const pending = this.pendingApprovals.get(approvalId);
    if (pending?.view !== view) {return;}
    pending.resolve(approved);
    this.removeApproval(approvalId, pending);
  }

  private removeApproval(
    approvalId: string,
    pending = this.pendingApprovals.get(approvalId),
  ): void {
    if (!pending) {return;}
    const active = this.activeRequests.get(pending.requestId);
    active?.controller.signal.removeEventListener("abort", pending.abortHandler);
    this.pendingApprovals.delete(approvalId);
  }

  private async postChatTermination(
    view: vscode.WebviewView,
    requestId: string,
    active: ActiveRequest,
  ): Promise<void> {
    if (active.timedOut) {
      await this.post(view, {
        type: "chatError",
        requestId,
        message: `Request timed out after ${active.kind === "chat" ? "120 seconds" : "10 minutes"}.`,
      });
    } else {
      await this.post(view, { type: "chatCancelled", requestId });
    }
  }

  private async postChatFailure(
    view: vscode.WebviewView,
    requestId: string,
    active: ActiveRequest,
    error: unknown,
  ): Promise<void> {
    if (active.controller.signal.aborted) {
      await this.postChatTermination(view, requestId, active);
    } else {
      await this.post(view, {
        type: "chatError",
        requestId,
        message: this.errorMessage(error),
      });
    }
  }

  private validateRequest(message: Record<string, unknown>): WebviewRequest {
    if (message.type === "getModels" || message.type === "newConversation") {
      return { type: message.type };
    }
    if (message.type === "cancel" && this.validId(message.requestId)) {
      return { type: "cancel", requestId: message.requestId };
    }
    if (
      message.type === "approveTool" &&
      this.validId(message.approvalId) &&
      typeof message.approved === "boolean"
    ) {
      return {
        type: "approveTool",
        approvalId: message.approvalId,
        approved: message.approved,
      };
    }
    if (
      message.type === "chat" &&
      this.validId(message.requestId) &&
      this.isRecord(message.payload)
    ) {
      return {
        type: "chat",
        requestId: message.requestId,
        payload: this.validatePayload(message.payload, false),
      };
    }
    if (
      message.type === "agent" &&
      this.validId(message.requestId) &&
      this.isRecord(message.payload)
    ) {
      return {
        type: "agent",
        requestId: message.requestId,
        payload: this.validatePayload(message.payload, true),
      };
    }
    throw new Error("Invalid message from the chat view.");
  }

  private validatePayload(value: Record<string, unknown>, agent: false): ChatPayload;
  private validatePayload(value: Record<string, unknown>, agent: true): AgentPayload;
  private validatePayload(
    value: Record<string, unknown>,
    agent: boolean,
  ): ChatPayload | AgentPayload {
    if (
      typeof value.model !== "string" ||
      value.model.trim().length === 0 ||
      value.model.length > 200 ||
      !Array.isArray(value.messages) ||
      value.stream !== true ||
      !this.isRecord(value.options)
    ) {
      throw new Error("Invalid chat request.");
    }
    if (value.messages.length > 200) {
      throw new Error("Conversation exceeds the 200-message limit.");
    }
    const options = value.options;
    if (
      typeof options.num_ctx !== "number" ||
      !Number.isInteger(options.num_ctx) ||
      options.num_ctx < 256 ||
      options.num_ctx > 131072
    ) {
      throw new Error("Invalid context length.");
    }
    const validatedOptions: ChatPayload["options"] = {
      num_ctx: options.num_ctx,
    };
    if (options.temperature !== undefined) {
      if (
        typeof options.temperature !== "number" ||
        !Number.isFinite(options.temperature) ||
        options.temperature < 0 ||
        options.temperature > 2
      ) {
        throw new Error("Invalid temperature.");
      }
      validatedOptions.temperature = options.temperature;
    }
    if (options.num_predict !== undefined) {
      if (!Number.isInteger(options.num_predict) || Number(options.num_predict) < 1) {
        throw new Error("Invalid maximum output token count.");
      }
      validatedOptions.num_predict = Number(options.num_predict);
    }
    if (options.think !== undefined) {
      if (options.think !== "low" && options.think !== "medium" && options.think !== "high") {
        throw new Error("Invalid reasoning effort.");
      }
      validatedOptions.think = options.think;
    }
    if (agent) {
      if (
        typeof value.maxIterations !== "number" ||
        !Number.isInteger(value.maxIterations) ||
        value.maxIterations < 1 ||
        value.maxIterations > 16
      ) {
        throw new Error("Agent iteration limit must be from 1 to 16.");
      }
      const messages = value.messages.map((item) => this.validateAgentMessage(item));
      this.validateConversationSize(messages);
      return {
        model: value.model,
        messages,
        stream: true,
        options: validatedOptions,
        maxIterations: value.maxIterations,
      };
    }
    const messages = value.messages.map((item) => this.validateChatMessage(item));
    this.validateConversationSize(messages);
    return {
      model: value.model,
      messages,
      stream: true,
      options: validatedOptions,
    };
  }

  private validateChatMessage(value: unknown): ConversationMessage {
    if (
      !this.isRecord(value) ||
      (value.role !== "system" && value.role !== "user" && value.role !== "assistant") ||
      typeof value.content !== "string" ||
      value.content.length > 256 * 1024 ||
      (value.thinking !== undefined && typeof value.thinking !== "string") ||
      (typeof value.thinking === "string" && value.thinking.length > 256 * 1024)
    ) {
      throw new Error("Invalid conversation message.");
    }
    return {
      role: value.role,
      content: value.content,
      ...(typeof value.thinking === "string" ? { thinking: value.thinking } : {}),
    };
  }

  private validateAgentMessage(value: unknown): AgentMessage {
    if (
      !this.isRecord(value) ||
      (value.role !== "system" &&
        value.role !== "user" &&
        value.role !== "assistant" &&
        value.role !== "tool") ||
      typeof value.content !== "string" ||
      value.content.length > 256 * 1024 ||
      (value.thinking !== undefined && typeof value.thinking !== "string") ||
      (typeof value.thinking === "string" && value.thinking.length > 256 * 1024)
    ) {
      throw new Error("Invalid agent conversation message.");
    }
    const message: AgentMessage = { role: value.role, content: value.content };
    if (typeof value.thinking === "string") {message.thinking = value.thinking;}
    if (typeof value.name === "string" && value.name.length <= 100) {
      message.name = value.name;
    } else if (value.name !== undefined) {
      throw new Error("Invalid tool message name.");
    }
    if (value.tool_calls !== undefined) {
      if (value.role !== "assistant") {
        throw new Error("Only assistant messages may contain tool calls.");
      }
      if (!Array.isArray(value.tool_calls)) {throw new Error("Invalid tool calls.");}
      message.tool_calls = value.tool_calls.map((call) => {
        if (
          !this.isRecord(call) ||
          !this.isRecord(call.function) ||
          typeof call.function.name !== "string" ||
          !this.isRecord(call.function.arguments)
        ) {
          throw new Error("Invalid agent tool call.");
        }
        if (
          (call.id !== undefined && typeof call.id !== "string") ||
          (call.type !== undefined && call.type !== "function") ||
          JSON.stringify(call.function.arguments).length > 65536
        ) {
          throw new Error("Agent tool call metadata exceeds the allowed size.");
        }
        return {
          ...(typeof call.id === "string" ? { id: call.id } : {}),
          ...(call.type === "function" ? { type: call.type } : {}),
          function: {
            name: call.function.name,
            arguments: call.function.arguments,
          },
        };
      });
    }
    return message;
  }

  private validateConversationSize(messages: AgentMessage[] | ConversationMessage[]): void {
    if (Buffer.byteLength(JSON.stringify(messages), "utf8") > 1024 * 1024) {
      throw new Error("Conversation text exceeds the 1 MiB request limit.");
    }
  }

  private validId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 128;
  }

  private async post(
    webviewView: vscode.WebviewView,
    message: ExtensionResponse,
  ): Promise<boolean> {
    try {
      return await webviewView.webview.postMessage(message);
    } catch (error) {
      console.error(`Unable to post ${message.type} to the chat webview.`, error);
      return false;
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "An unexpected error occurred.";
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
