import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { AgentService } from "../agent/AgentService";
import { ApprovalHandler, ToolApprovalRequest, ToolRegistry } from "../agent/ToolRegistry";
import { WorkspaceService } from "../services/WorkspaceService";
import {
  OllamaInferenceStats,
  OllamaModel,
  OllamaRunningModel,
  OllamaService,
} from "../service/ollama-service";
import {
  ActiveExecutionSnapshot,
  AgentMessage,
  AgentPayload,
  ChatPayload,
  ChatPreferences,
  ChatSessionSummary,
  ChatStatus,
  ConversationMessage,
  ExtensionResponse,
  ExecutionPhase,
  InferenceMetrics,
  InspectorEvent,
  InspectorSnapshot,
  PendingToolApproval,
  WebviewRequest,
  WebviewStateSnapshot,
} from "./types";

interface ActiveRequest {
  requestId: string;
  controller: AbortController;
  timeout: ReturnType<typeof setTimeout>;
  kind: "chat" | "agent";
  timedOut: boolean;
  startedAt: number;
  phase: ExecutionPhase;
  streamedContent: string;
  streamedThinking: string;
  inspector: InspectorSnapshot;
  nextInspectorEventId: number;
  lastInspectorEventId: number;
  iterations: number;
  currentIteration?: number;
  executedTools: number;
  conversationPrefix: AgentMessage[];
  stats?: OllamaInferenceStats;
  lastPromptTokens?: number;
  modelSizeBytes?: number;
  loadedModel?: OllamaRunningModel;
  inspectorPostTimer?: ReturnType<typeof setTimeout>;
  pollErrorReported?: boolean;
}

interface PendingApproval {
  requestId: string;
  approval: PendingToolApproval;
  resolve: (approved: boolean) => void;
  abortHandler: () => void;
}

interface ChatSession extends ChatSessionSummary {
  chatConversation: ConversationMessage[];
  agentConversation: AgentMessage[];
  latestExecution?: ActiveRequest;
}

const maxSessionCount = 10;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "local-ai-chat-view.chatView";
  private readonly ollamaService = new OllamaService();
  private readonly activeRequests = new Map<string, ActiveRequest>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly acceptedRequestIds = new Set<string>();
  private currentView?: vscode.WebviewView;
  private agentWorkspace?: vscode.WorkspaceFolder;
  private preferences: ChatPreferences = {
    mode: "chat",
    systemPrompt: "",
    numCtx: 4096,
    historyEnabled: true,
    maxIterations: AgentService.defaultMaxIterations,
  };
  private models: OllamaModel[] = [];
  private status: ChatStatus = "connecting";
  private readonly sessions = new Map<string, ChatSession>();
  private currentSession: ChatSession;
  private readonly requestsDrainedWaiters = new Set<() => void>();
  private pollingTimer?: ReturnType<typeof setInterval>;
  private pollController?: AbortController;
  private modelRefreshController?: AbortController;
  private disposed = false;

  constructor(private readonly extensionUri: vscode.Uri) {
    this.currentSession = this.createSession();
    this.sessions.set(this.currentSession.id, this.currentSession);
  }

  private get chatConversation(): ConversationMessage[] {
    return this.currentSession.chatConversation;
  }

  private set chatConversation(messages: ConversationMessage[]) {
    this.currentSession.chatConversation = messages;
  }

  private get agentConversation(): AgentMessage[] {
    return this.currentSession.agentConversation;
  }

  private set agentConversation(messages: AgentMessage[]) {
    this.currentSession.agentConversation = messages;
  }

  private get latestExecution(): ActiveRequest | undefined {
    return this.currentSession.latestExecution;
  }

  private set latestExecution(active: ActiveRequest | undefined) {
    this.currentSession.latestExecution = active;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.currentView = webviewView;
    const mediaUri = vscode.Uri.joinPath(this.extensionUri, "media");
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");
    const listener = webviewView.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(webviewView, message);
    });
    const visibilityListener = webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {void this.postState(webviewView);}
    });

    webviewView.onDidDispose(() => {
      listener.dispose();
      visibilityListener.dispose();
      if (this.currentView === webviewView) {
        this.currentView = undefined;
      }
    });
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaUri, distUri],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
  }

  private async handleMessage(
    webviewView: vscode.WebviewView,
    message: unknown,
  ): Promise<void> {
    if (this.currentView !== webviewView) {return;}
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

    if (request.type === "webviewReady") {
      await this.postState(webviewView);
      await this.refreshModels(webviewView);
    } else if (request.type === "updatePreferences") {
      this.preferences = request.preferences;
    } else if (request.type === "getModels") {
      await this.refreshModels(webviewView);
    } else if (request.type === "cancel") {
      this.cancelRequest(request.requestId, webviewView);
    } else if (request.type === "approveTool") {
      this.resolveApproval(request.approvalId, request.approved, webviewView);
    } else if (request.type === "newConversation") {
      if (this.activeRequests.size > 0) {
        this.cancelRequests();
        await this.waitForActiveRequests();
      }
      if (this.currentView !== webviewView) {return;}
      if (this.hasCurrentConversation()) {this.startNewSession();}
      await this.postState(webviewView);
    } else if (request.type === "switchSession") {
      if (this.activeRequests.size > 0) {
        await this.postState(webviewView);
        return;
      }
      const session = this.sessions.get(request.sessionId);
      if (!session) {
        await this.postState(webviewView);
        return;
      }
      this.currentSession = session;
      this.touchCurrentSession();
      await this.postState(webviewView);
    } else if (request.type === "chat") {
      await this.generateChat(webviewView, request.requestId, request.payload);
    } else {
      await this.generateAgent(webviewView, request.requestId, request.payload);
    }
  }

  private async refreshModels(webviewView: vscode.WebviewView): Promise<void> {
    this.modelRefreshController?.abort();
    const controller = new AbortController();
    this.modelRefreshController = controller;
    if (this.activeRequests.size === 0) {
      this.status = "connecting";
      await this.post(webviewView, { type: "status", status: this.status });
    }
    try {
      const models = await this.ollamaService.getModels(controller.signal);
      if (controller.signal.aborted || this.disposed) {return;}
      this.models = models;
      await this.post(webviewView, {
        type: "models",
        models: models.map((model) => ({
          name: model.name,
          size: model.size,
          modifiedAt: model.modified_at,
        })),
      });
      const requestActive = this.activeRequests.size > 0;
      this.status = requestActive
        ? "generating"
        : models.length > 0
          ? "ready"
          : "error";
      await this.post(webviewView, {
        type: "status",
        status: this.status,
        message:
          requestActive || models.length > 0
            ? undefined
            : "Ollama is running, but no models are installed.",
      });
    } catch (error) {
      if (controller.signal.aborted || this.disposed) {return;}
      this.models = [];
      const requestActive = this.activeRequests.size > 0;
      if (!requestActive) {this.status = "disconnected";}
      await this.post(webviewView, { type: "models", models: [] });
      await this.post(webviewView, {
        type: "status",
        status: this.status,
        message: requestActive ? undefined : this.errorMessage(error),
      });
    }
    if (this.modelRefreshController === controller) {
      this.modelRefreshController = undefined;
      await this.postState(webviewView);
    }
  }

  private async generateChat(
    view: vscode.WebviewView,
    requestId: string,
    payload: ChatPayload,
  ): Promise<void> {
    const active = this.beginRequest(view, requestId, "chat", 120000);
    if (!active) {return;}
    this.preferences = { ...this.preferences, mode: "chat", selectedModel: payload.model };
    active.modelSizeBytes = this.models.find((model) => model.name === payload.model)?.size;
    this.addLatestUserMessage(payload.messages);
    await this.postSessions(view);
    this.status = "generating";
    active.phase = "processing-request";
    active.inspector.request = { mode: "chat", payload };
    this.addEvent(active, "api-request", "POST /api/chat", { payload });
    this.startModelPolling();
    await this.publishInspector(requestId, active);
    try {
      await this.ollamaService.chat(
        payload,
        active.controller.signal,
        (content, thinking) => {
          active.streamedContent += content;
          active.streamedThinking += thinking;
          if (thinking) {active.phase = "receiving-reasoning";}
          else if (content) {active.phase = "generating-response";}
          void this.postToCurrent({ type: "chatChunk", requestId, content, thinking });
          this.scheduleInspectorUpdate(requestId, active);
        },
        (rawChunk, stats) => {
          this.addEvent(active, "stream", "Ollama stream chunk", { raw: rawChunk });
          if (stats) {this.mergeStats(active, stats);}
          this.scheduleInspectorUpdate(requestId, active);
        },
      );
      if (!active.controller.signal.aborted) {
        this.chatConversation.push({
          role: "assistant",
          content: active.streamedContent,
          ...(active.streamedThinking ? { thinking: active.streamedThinking } : {}),
        });
        this.trimConversations();
        this.completeExecution(requestId, active, "completed");
        await this.postToCurrent({ type: "chatDone", requestId });
      } else {
        await this.terminateExecution(requestId, active);
      }
    } catch (error) {
      await this.failExecution(requestId, active, error);
    } finally {
      this.endRequest(requestId);
      this.status = this.models.length > 0 ? "ready" : "disconnected";
      await this.postToCurrent({ type: "status", status: this.status });
      await this.postStateToCurrent();
    }
  }

  private async generateAgent(
    view: vscode.WebviewView,
    requestId: string,
    payload: AgentPayload,
  ): Promise<void> {
    const active = this.beginRequest(view, requestId, "agent", 600000);
    if (!active) {return;}
    this.preferences = { ...this.preferences, mode: "agent", selectedModel: payload.model };
    active.modelSizeBytes = this.models.find((model) => model.name === payload.model)?.size;
    this.addLatestUserMessage(payload.messages);
    await this.postSessions(view);
    active.conversationPrefix = this.agentConversation.slice(0, -1);
    this.status = "generating";
    this.startModelPolling();
    await this.postState(view);
    try {
      const folder = await this.selectTrustedWorkspace();
      if (active.controller.signal.aborted) {
        await this.terminateExecution(requestId, active);
        return;
      }
      const registry = new ToolRegistry(new WorkspaceService(folder));
      const service = new AgentService(this.ollamaService, registry);
      const approval: ApprovalHandler = (details) =>
        this.requestApproval(requestId, active.controller.signal, details);

      const result = await service.run(payload, active.controller.signal, {
        onChunk: (content, thinking) => {
          active.streamedContent += content;
          active.streamedThinking += thinking;
          if (thinking) {active.phase = "receiving-reasoning";}
          else if (content) {active.phase = "generating-response";}
          void this.postToCurrent({
            type: "chatChunk",
            requestId,
            content,
            thinking,
          });
          this.scheduleInspectorUpdate(requestId, active);
        },
        onStatus: (status) => {
          active.phase = "requesting-tool";
          this.addEvent(active, "tool-request", `${status.toolName} requested`, status, status.iteration);
          void this.postToCurrent({
            type: "agentStatus",
            status: { ...status, requestId },
          });
          this.scheduleInspectorUpdate(requestId, active);
        },
        onToolCall: (call, iteration) => {
          active.currentIteration = iteration;
          active.phase = "requesting-tool";
          this.addEvent(active, "tool-call", `${call.function.name} arguments`, call, iteration);
          this.scheduleInspectorUpdate(requestId, active);
        },
        onToolExecution: () => {
          active.executedTools += 1;
          active.phase = "executing-tool";
          this.addEvent(
            active,
            "tool-execution",
            "Executing requested tool",
            undefined,
            active.currentIteration,
          );
          this.scheduleInspectorUpdate(requestId, active);
        },
        onObservation: (rawChunk, stats) => {
          this.addEvent(
            active,
            "stream",
            "Ollama stream chunk",
            { raw: rawChunk },
            active.iterations,
          );
          if (stats) {this.mergeStats(active, stats);}
          this.scheduleInspectorUpdate(requestId, active);
        },
        onApproval: approval,
        onToolResult: (toolResult) => {
          this.addEvent(
            active,
            "tool-result",
            `${toolResult.toolName}: ${toolResult.result}`,
            toolResult,
            active.currentIteration,
          );
          void this.postToCurrent({
            type: "toolResult",
            requestId,
            ...toolResult,
          });
          this.scheduleInspectorUpdate(requestId, active);
        },
        onRequest: (request) => {
          active.iterations += 1;
          active.phase = "processing-request";
          active.inspector.request = { mode: "agent", payload: request };
          this.addEvent(active, "api-request", "POST /api/chat", { payload: request }, active.iterations);
          this.scheduleInspectorUpdate(requestId, active);
          void this.publishInspector(requestId, active);
        },
        onHistory: (messages) => {
          const currentMessages = messages.filter((message) => message.role !== "system");
          this.agentConversation = this.preferences.historyEnabled
            ? currentMessages
            : [...active.conversationPrefix, ...currentMessages];
          this.trimConversations();
          void this.postToCurrent({
            type: "agentHistory",
            requestId,
            messages: this.agentConversation,
          });
        },
      });
      if (!active.controller.signal.aborted) {
        const finalMessages = result.messages.filter(
          (message) => message.role !== "system",
        );
        this.agentConversation = this.preferences.historyEnabled
          ? finalMessages
          : [...active.conversationPrefix, ...finalMessages];
        this.completeExecution(requestId, active, "completed");
        await this.postToCurrent({
          type: "agentDone",
          requestId,
          messages: result.messages,
        });
      } else {
        await this.terminateExecution(requestId, active);
      }
    } catch (error) {
      await this.failExecution(requestId, active, error);
    } finally {
      this.endRequest(requestId);
      this.status = this.models.length > 0 ? "ready" : "disconnected";
      await this.postToCurrent({ type: "status", status: this.status });
      await this.postStateToCurrent();
    }
  }

  private async selectTrustedWorkspace(): Promise<vscode.WorkspaceFolder> {
    if (!vscode.workspace.isTrusted) {
      throw new Error(
        "Agent mode requires a trusted workspace. Trust it using VS Code's Workspace Trust controls, then retry.",
      );
    }
    const existing = this.agentWorkspace;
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
    this.agentWorkspace = folder;
    return folder;
  }

  private beginRequest(
    view: vscode.WebviewView,
    requestId: string,
    kind: "chat" | "agent",
    timeoutMs: number,
  ): ActiveRequest | undefined {
    if (this.acceptedRequestIds.has(requestId)) {
      void this.postState(view);
      return undefined;
    }
    if (this.activeRequests.size > 0) {
      void this.post(view, {
        type: "status",
        status: "error",
        message: "A request is already active in this chat view.",
      });
      return undefined;
    }
    const controller = new AbortController();
    const active: ActiveRequest = {
      requestId,
      controller,
      kind,
      timedOut: false,
      startedAt: Date.now(),
      phase: "processing-request",
      streamedContent: "",
      streamedThinking: "",
      inspector: { phase: "processing-request", events: [] },
      nextInspectorEventId: 1,
      lastInspectorEventId: 0,
      iterations: 0,
      executedTools: 0,
      conversationPrefix: [],
      timeout: setTimeout(() => {
        active.timedOut = true;
        controller.abort();
      }, timeoutMs),
    };
    this.acceptedRequestIds.add(requestId);
    if (this.acceptedRequestIds.size > 500) {
      const oldest = this.acceptedRequestIds.values().next().value;
      if (oldest) {this.acceptedRequestIds.delete(oldest);}
    }
    this.activeRequests.set(requestId, active);
    this.latestExecution = active;
    this.startModelPolling();
    return active;
  }

  private endRequest(requestId: string): void {
    const active = this.activeRequests.get(requestId);
    if (active) {
      clearTimeout(active.timeout);
      if (active.inspectorPostTimer) {clearTimeout(active.inspectorPostTimer);}
    }
    this.activeRequests.delete(requestId);
    for (const [approvalId, approval] of this.pendingApprovals) {
      if (approval.requestId === requestId) {
        approval.resolve(false);
        this.removeApproval(approvalId, approval);
      }
    }
    if (this.activeRequests.size === 0 && this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = undefined;
    }
    if (this.activeRequests.size === 0) {
      this.pollController?.abort();
      this.pollController = undefined;
      this.modelRefreshController?.abort();
      this.modelRefreshController = undefined;
      for (const resolve of this.requestsDrainedWaiters) {resolve();}
      this.requestsDrainedWaiters.clear();
    }
  }

  private cancelRequest(requestId: string, view: vscode.WebviewView): void {
    const active = this.activeRequests.get(requestId);
    if (active && this.currentView === view) {
      this.addEvent(active, "cancelled", "Stop button requested cancellation");
      active.controller.abort();
    }
  }

  private cancelRequests(): void {
    for (const [requestId, active] of this.activeRequests) {
      active.controller.abort();
      this.addEvent(active, "cancelled", "Request cancelled by user");
    }
  }

  private requestApproval(
    requestId: string,
    signal: AbortSignal,
    details: ToolApprovalRequest,
  ): Promise<boolean> {
    if (signal.aborted) {return Promise.resolve(false);}
    const active = this.activeRequests.get(requestId);
    if (!active) {return Promise.resolve(false);}
    const approval: PendingToolApproval = {
      ...details,
      requestId,
    };
    active.phase = "awaiting-approval";
    this.addEvent(active, "approval-request", `${details.operation} approval requested`, approval, details.iteration);
    this.scheduleInspectorUpdate(requestId, active);
    return new Promise<boolean>((resolve) => {
      const abortHandler = () => {
        this.removeApproval(details.approvalId);
        resolve(false);
      };
      const pending: PendingApproval = {
        requestId,
        approval,
        resolve,
        abortHandler,
      };
      this.pendingApprovals.set(details.approvalId, pending);
      signal.addEventListener("abort", abortHandler, { once: true });
      void this.postToCurrent({ type: "toolApproval", approval });
    });
  }

  private resolveApproval(
    approvalId: string,
    approved: boolean,
    view: vscode.WebviewView,
  ): void {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending || this.currentView !== view) {return;}
    const active = this.activeRequests.get(pending.requestId);
    if (active) {
      active.phase = "executing-tool";
      this.addEvent(
        active,
        "approval-decision",
        approved ? "User approved the requested change" : "User rejected the requested change",
        { approvalId, approved },
      );
      this.scheduleInspectorUpdate(pending.requestId, active);
    }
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

  private async terminateExecution(
    requestId: string,
    active: ActiveRequest,
  ): Promise<void> {
    if (active.timedOut) {
      active.phase = "failed";
      const message = `Request timed out after ${active.kind === "chat" ? "120 seconds" : "10 minutes"}.`;
      this.addEvent(active, "error", message);
      this.completeExecution(requestId, active, "failed");
      await this.postToCurrent({
        type: "chatError",
        requestId,
        message,
      });
    } else {
      active.phase = "cancelled";
      this.addEvent(active, "cancelled", "Request cancelled");
      this.completeExecution(requestId, active, "cancelled");
      await this.postToCurrent({ type: "chatCancelled", requestId });
    }
  }

  private async failExecution(
    requestId: string,
    active: ActiveRequest,
    error: unknown,
  ): Promise<void> {
    if (active.controller.signal.aborted) {
      await this.terminateExecution(requestId, active);
    } else {
      const message = this.errorMessage(error);
      active.phase = "failed";
      this.addEvent(active, "error", message);
      this.completeExecution(requestId, active, "failed");
      await this.postToCurrent({
        type: "chatError",
        requestId,
        message,
      });
    }
  }

  private completeExecution(
    requestId: string,
    active: ActiveRequest,
    phase: ExecutionPhase,
  ): void {
    active.phase = phase;
    active.inspector.phase = phase;
    this.addEvent(
      active,
      phase === "completed" ? "completion" : phase,
      phase === "completed" ? "Request completed" : `Request ${phase}`,
      { metrics: this.metricsFor(active) },
    );
    void this.publishInspector(requestId, active);
  }

  private addLatestUserMessage(
    messages: ConversationMessage[] | AgentMessage[],
  ): void {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    if (!lastUser) {return;}
    if (this.preferences.mode === "agent") {
      this.agentConversation.push({ role: "user", content: lastUser.content });
    } else {
      this.chatConversation.push({ role: "user", content: lastUser.content });
    }
    this.trimConversations();
    this.touchCurrentSession(lastUser.content);
  }

  private createSession(): ChatSession {
    const now = Date.now();
    return {
      id: randomBytes(16).toString("hex"),
      title: "New conversation",
      createdAt: now,
      updatedAt: now,
      chatConversation: [],
      agentConversation: [],
    };
  }

  private hasCurrentConversation(): boolean {
    return (
      this.chatConversation.length > 0 ||
      this.agentConversation.length > 0 ||
      this.latestExecution !== undefined
    );
  }

  private startNewSession(): void {
    const session = this.createSession();
    this.sessions.set(session.id, session);
    this.currentSession = session;
    while (this.sessions.size > maxSessionCount) {
      const oldest = [...this.sessions.values()]
        .sort((left, right) => left.updatedAt - right.updatedAt)
        .find((candidate) => candidate.id !== this.currentSession.id);
      if (!oldest) {break;}
      this.sessions.delete(oldest.id);
    }
  }

  private touchCurrentSession(userText?: string): void {
    const session = this.currentSession;
    const title = userText?.trim().replace(/\s+/g, " ").slice(0, 64);
    if (session.title === "New conversation" && title) {
      session.title = title;
    }
    session.updatedAt = Date.now();
  }

  private sessionSummaries(): ChatSessionSummary[] {
    return [...this.sessions.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(({ id, title, createdAt, updatedAt }) => ({
        id,
        title,
        createdAt,
        updatedAt,
      }));
  }

  private async postSessions(view: vscode.WebviewView): Promise<void> {
    await this.post(view, {
      type: "sessions",
      sessions: this.sessionSummaries(),
      currentSessionId: this.currentSession.id,
    });
  }

  private waitForActiveRequests(): Promise<void> {
    if (this.activeRequests.size === 0) {return Promise.resolve();}
    return new Promise((resolve) => this.requestsDrainedWaiters.add(resolve));
  }

  private trimConversations(): void {
    while (
      this.chatConversation.length > 200 ||
      Buffer.byteLength(JSON.stringify(this.chatConversation), "utf8") > 1024 * 1024
    ) {
      this.chatConversation.shift();
    }
    while (
      this.agentConversation.length > 200 ||
      Buffer.byteLength(JSON.stringify(this.agentConversation), "utf8") > 1024 * 1024
    ) {
      this.agentConversation.shift();
    }
  }

  private addEvent(
    active: ActiveRequest,
    type: string,
    summary: string,
    details?: unknown,
    iteration?: number,
  ): void {
    const event: InspectorEvent = {
      id: active.nextInspectorEventId++,
      timestamp: new Date().toISOString(),
      type,
      summary: summary.slice(0, 1000),
      ...(iteration === undefined ? {} : { iteration }),
      ...(details === undefined ? {} : { details }),
    };
    active.inspector.events.push(event);
    while (active.inspector.events.length > 300) {
      active.inspector.events.shift();
    }
    let size = Buffer.byteLength(JSON.stringify(active.inspector.events), "utf8");
    while (size > 3 * 1024 * 1024 && active.inspector.events.length > 1) {
      active.inspector.events.shift();
      size = Buffer.byteLength(JSON.stringify(active.inspector.events), "utf8");
    }
  }

  private metricsFor(active: ActiveRequest): InferenceMetrics {
    const model = active.inspector.request?.payload.model ?? "";
    const options = active.inspector.request?.payload.options;
    const elapsedMs = Math.max(0, Date.now() - active.startedAt);
    const requestActive = this.activeRequests.get(active.requestId) === active;
    const generatedTokens = requestActive
      ? undefined
      : active.stats?.evalCount;
    const estimatedTokens = Math.ceil(
      (active.streamedContent.length + active.streamedThinking.length) / 4,
    );
    const promptTokens = active.stats?.promptEvalCount;
    const contextTokens = active.lastPromptTokens ?? promptTokens;
    const promptEvaluationMs =
      active.stats?.promptEvalDurationNs === undefined
        ? undefined
        : active.stats.promptEvalDurationNs / 1e6;
    const generationMs =
      active.stats?.evalDurationNs === undefined
        ? undefined
        : active.stats.evalDurationNs / 1e6;
    const modelLoadMs =
      active.stats?.loadDurationNs === undefined
        ? undefined
        : active.stats.loadDurationNs / 1e6;
    const totalInferenceMs =
      active.stats?.totalDurationNs === undefined
        ? undefined
        : active.stats.totalDurationNs / 1e6;
    return {
      model,
      ...(active.modelSizeBytes === undefined
        ? {}
        : { modelSizeBytes: active.modelSizeBytes }),
      ...(active.loadedModel
        ? {
            loadedModelSizeBytes: active.loadedModel.size,
            ...(active.loadedModel.sizeVram === undefined
              ? {}
              : {
                  modelPlacement:
                    active.loadedModel.sizeVram <= 0
                      ? "CPU"
                      : active.loadedModel.sizeVram >= active.loadedModel.size
                        ? "GPU"
                        : "Mixed",
                }),
          }
        : {}),
      contextLength: options?.num_ctx ?? 0,
      elapsedMs,
      ...(generatedTokens === undefined
        ? estimatedTokens > 0
          ? {
              generatedTokens: estimatedTokens,
              generationTokensPerSecond:
                elapsedMs > 0 ? (estimatedTokens * 1000) / elapsedMs : 0,
            }
          : {}
        : {
            generatedTokens,
            ...(generationMs === undefined || generationMs === 0
              ? {}
              : { generationTokensPerSecond: (generatedTokens * 1000) / generationMs }),
          }),
      ...(totalInferenceMs === undefined ? {} : { totalInferenceMs }),
      generatedTokensEstimated: generatedTokens === undefined,
      ...(promptTokens === undefined ? {} : { promptTokens }),
      ...(promptEvaluationMs === undefined
        ? {}
        : { promptEvaluationMs }),
      ...(promptTokens === undefined ||
        promptEvaluationMs === undefined ||
        promptEvaluationMs === 0
        ? {}
        : { promptTokensPerSecond: (promptTokens * 1000) / promptEvaluationMs }),
      ...(modelLoadMs === undefined ? {} : { modelLoadMs }),
      iterations: active.iterations,
      executedTools: active.executedTools,
      ...(contextTokens === undefined || !options?.num_ctx
        ? {}
        : { contextUtilization: Math.min(1, contextTokens / options.num_ctx) }),
    };
  }

  private mergeStats(active: ActiveRequest, stats: OllamaInferenceStats): void {
    if (stats.promptEvalCount !== undefined) {
      active.lastPromptTokens = stats.promptEvalCount;
    }
    const previous = active.stats ?? {};
    active.stats = {
      ...(previous.totalDurationNs === undefined && stats.totalDurationNs === undefined
        ? {}
        : { totalDurationNs: (previous.totalDurationNs ?? 0) + (stats.totalDurationNs ?? 0) }),
      ...(previous.loadDurationNs === undefined && stats.loadDurationNs === undefined
        ? {}
        : { loadDurationNs: (previous.loadDurationNs ?? 0) + (stats.loadDurationNs ?? 0) }),
      ...(previous.promptEvalCount === undefined && stats.promptEvalCount === undefined
        ? {}
        : { promptEvalCount: (previous.promptEvalCount ?? 0) + (stats.promptEvalCount ?? 0) }),
      ...(previous.promptEvalDurationNs === undefined && stats.promptEvalDurationNs === undefined
        ? {}
        : {
            promptEvalDurationNs:
              (previous.promptEvalDurationNs ?? 0) + (stats.promptEvalDurationNs ?? 0),
          }),
      ...(previous.evalCount === undefined && stats.evalCount === undefined
        ? {}
        : { evalCount: (previous.evalCount ?? 0) + (stats.evalCount ?? 0) }),
      ...(previous.evalDurationNs === undefined && stats.evalDurationNs === undefined
        ? {}
        : { evalDurationNs: (previous.evalDurationNs ?? 0) + (stats.evalDurationNs ?? 0) }),
    };
  }

  private refreshInspector(active: ActiveRequest): void {
    active.inspector.phase = active.phase;
    active.inspector.metrics = this.metricsFor(active);
  }

  private scheduleInspectorUpdate(requestId: string, active: ActiveRequest): void {
    if (active.inspectorPostTimer) {return;}
    active.inspectorPostTimer = setTimeout(() => {
      active.inspectorPostTimer = undefined;
      void this.publishInspector(requestId, active);
    }, 100);
  }

  private async publishInspector(requestId: string, active: ActiveRequest): Promise<void> {
    this.refreshInspector(active);
    const events = active.inspector.events.filter(
      (event) => event.id > active.lastInspectorEventId,
    );
    if (events.length > 0) {
      active.lastInspectorEventId = events[events.length - 1].id;
    }
    await this.postToCurrent({
      type: "inspectorUpdate",
      requestId,
      inspector: { ...active.inspector, events },
    });
  }

  private startModelPolling(): void {
    if (this.pollingTimer || this.disposed) {return;}
    void this.pollRunningModels();
    this.pollingTimer = setInterval(() => {
      if (this.activeRequests.size > 0) {void this.pollRunningModels();}
    }, 2000);
  }

  private async pollRunningModels(): Promise<void> {
    if (this.pollController) {return;}
    const requestId = this.latestExecution?.requestId;
    const active = requestId ? this.activeRequests.get(requestId) : undefined;
    if (!requestId || !active) {return;}
    const controller = new AbortController();
    this.pollController = controller;
    try {
      const running = await this.ollamaService.getRunningModels(controller.signal);
      if (
        controller.signal.aborted ||
        this.activeRequests.get(requestId) !== active
      ) {
        return;
      }
      active.pollErrorReported = false;
      const modelName = active.inspector.request?.payload.model;
      const loaded = running.find((model) => model.name === modelName);
      const previous = active.loadedModel;
      active.loadedModel = loaded;
      if (
        loaded &&
        (!previous || previous.size !== loaded.size || previous.sizeVram !== loaded.sizeVram)
      ) {
        this.addEvent(active, "model-loaded", "Loaded model status observed", loaded);
        if (active.phase === "loading-model") {active.phase = "processing-request";}
      } else if (!loaded && active.streamedContent.length === 0 && active.streamedThinking.length === 0) {
        active.phase = "loading-model";
      }
      this.scheduleInspectorUpdate(requestId, active);
    } catch (error) {
      if (!controller.signal.aborted && !active.pollErrorReported) {
        active.pollErrorReported = true;
        this.addEvent(active, "monitor-error", `Unable to read Ollama /api/ps: ${this.errorMessage(error)}`);
        this.scheduleInspectorUpdate(requestId, active);
      }
    } finally {
      if (this.pollController === controller) {this.pollController = undefined;}
    }
  }

  private getStateSnapshot(): WebviewStateSnapshot {
    const active = this.latestExecution;
    if (active) {this.refreshInspector(active);}
    return {
      preferences: this.preferences,
      models: this.models.map((model) => ({
        name: model.name,
        size: model.size,
        modifiedAt: model.modified_at,
      })),
      sessions: this.sessionSummaries(),
      currentSessionId: this.currentSession.id,
      status: this.status,
      chatConversation: this.chatConversation,
      agentConversation: this.agentConversation,
      ...(active
        ? {
            activeExecution: {
              requestId: active.requestId,
              active: this.activeRequests.has(active.requestId),
              mode: active.kind,
              phase: active.phase,
              streamedContent: active.streamedContent,
              streamedThinking: active.streamedThinking,
              inspector: {
                ...active.inspector,
                events: [...active.inspector.events],
              },
            },
          }
        : {}),
      ...(this.pendingApprovals.size > 0
        ? { pendingApproval: this.pendingApprovals.values().next().value?.approval }
        : {}),
    };
  }

  private async postState(view: vscode.WebviewView): Promise<void> {
    const state = this.getStateSnapshot();
    const delivered = await this.post(view, { type: "stateSync", state });
    const execution = state.activeExecution;
    if (delivered && execution) {
      const active = this.activeRequests.get(execution.requestId) ??
        (this.latestExecution?.requestId === execution.requestId
          ? this.latestExecution
          : undefined);
      const lastEventId = execution.inspector.events.at(-1)?.id;
      if (active && lastEventId !== undefined) {
        active.lastInspectorEventId = Math.max(active.lastInspectorEventId, lastEventId);
      }
    }
  }

  private async postStateToCurrent(): Promise<void> {
    if (this.currentView) {await this.postState(this.currentView);}
  }

  private async postToCurrent(message: ExtensionResponse): Promise<boolean> {
    if (!this.currentView) {return false;}
    return this.post(this.currentView, message);
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollingTimer) {clearInterval(this.pollingTimer);}
    this.pollingTimer = undefined;
    this.pollController?.abort();
    this.pollController = undefined;
    for (const [requestId, active] of this.activeRequests) {
      active.controller.abort();
      this.endRequest(requestId);
    }
    this.currentView = undefined;
  }

  private validateRequest(message: Record<string, unknown>): WebviewRequest {
    if (message.type === "webviewReady") {
      return { type: "webviewReady" };
    }
    if (
      message.type === "updatePreferences" &&
      this.isRecord(message.preferences)
    ) {
      return {
        type: "updatePreferences",
        preferences: this.validatePreferences(message.preferences),
      };
    }
    if (message.type === "getModels" || message.type === "newConversation") {
      return { type: message.type };
    }
    if (message.type === "switchSession" && this.validId(message.sessionId)) {
      return { type: "switchSession", sessionId: message.sessionId };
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

  private validatePreferences(value: Record<string, unknown>): ChatPreferences {
    if (
      (value.selectedModel !== undefined &&
        (typeof value.selectedModel !== "string" || value.selectedModel.length > 200)) ||
      (value.mode !== "chat" && value.mode !== "agent") ||
      typeof value.systemPrompt !== "string" ||
      value.systemPrompt.length > 20_000 ||
      typeof value.numCtx !== "number" ||
      !Number.isInteger(value.numCtx) ||
      value.numCtx < 256 ||
      value.numCtx > 131072 ||
      (value.temperature !== undefined &&
        (typeof value.temperature !== "number" ||
          !Number.isFinite(value.temperature) ||
          value.temperature < 0 ||
          value.temperature > 2)) ||
      (value.numPredict !== undefined &&
        (typeof value.numPredict !== "number" ||
          !Number.isInteger(value.numPredict) ||
          value.numPredict < 1 ||
          value.numPredict > 131072)) ||
      (value.reasoningEffort !== undefined &&
        value.reasoningEffort !== "low" &&
        value.reasoningEffort !== "medium" &&
        value.reasoningEffort !== "high") ||
      typeof value.historyEnabled !== "boolean" ||
      typeof value.maxIterations !== "number" ||
      !Number.isInteger(value.maxIterations) ||
      value.maxIterations < 1 ||
      value.maxIterations > 16
    ) {
      throw new Error("Invalid chat preferences.");
    }
    return {
      ...(typeof value.selectedModel === "string"
        ? { selectedModel: value.selectedModel }
        : {}),
      mode: value.mode,
      systemPrompt: value.systemPrompt,
      numCtx: value.numCtx,
      ...(typeof value.temperature === "number"
        ? { temperature: value.temperature }
        : {}),
      ...(typeof value.numPredict === "number"
        ? { numPredict: value.numPredict }
        : {}),
      ...(value.reasoningEffort === "low" ||
        value.reasoningEffort === "medium" ||
        value.reasoningEffort === "high"
        ? { reasoningEffort: value.reasoningEffort }
        : {}),
      historyEnabled: value.historyEnabled,
      maxIterations: value.maxIterations,
    };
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
