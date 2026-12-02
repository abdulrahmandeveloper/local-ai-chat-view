import { WorkspaceSelection } from "../../workspace/WorkspaceSelection";
import { ContextCoordinator } from "./context/ContextCoordinator";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { ContextCompactor } from "../../agent/ContextCompactor";
import { OllamaService } from "../../integrations/ollama/OllamaService";
import { AttachmentWorkflow, type AttachmentCommand } from "./attachments/AttachmentWorkflow";
import { InferenceLifecycle } from "./inference/InferenceLifecycle";
import { SessionLifecycle } from "./sessions/SessionLifecycle";
import { SessionPersistence } from "./sessions/SessionPersistence";
import { SessionStorageCoordinator } from "./sessions/SessionStorageCoordinator";
import type { WebviewRequest } from "../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../shared/protocol/types/response.types";
import type { WebviewStateSnapshot } from "../shared/protocol/types/snapshot.types";
import { validateRequest } from "../shared/protocol/validation/validateRequest";
import type { ChatPreferences } from "../shared/types/preferences.types";

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "local-ai-chat-view.chatView";
  private readonly ollamaService = new OllamaService();
  private readonly context: ContextCoordinator;
  private currentView?: vscode.WebviewView;
  private readonly workspace = new WorkspaceSelection(() => this.sessionLifecycle.current.workspaceUri);
  private readonly sessionLifecycle: SessionLifecycle<vscode.WebviewView>;
  private readonly sessionPersistence: SessionPersistence;
  private deactivation?: Promise<void>;
  private readonly windowStateListener: vscode.Disposable;
  private readonly attachments: AttachmentWorkflow;

  private readonly storage: SessionStorageCoordinator;
  private readonly inference: InferenceLifecycle;

  constructor(
    private readonly extensionUri: vscode.Uri,
    globalStorageUri: vscode.Uri,
    storagePathOverride?: string,
  ) {
    this.sessionPersistence = new SessionPersistence({
      getCurrent: () => this.sessionLifecycle.current,
      getStore: () => this.storage.store,
      onSaved: (session) => this.sessionLifecycle.recordSavedSession(session),
      onScheduledError: (error) => {
        console.error("Unable to persist the current session.", error);
        this.inference.abortLatestRequest();
        void this.postToCurrent({
          type: "status",
          status: "error",
          message: `Session save failed: ${this.errorMessage(error)}`,
        });
      },
    });
    this.sessionLifecycle = new SessionLifecycle({
      getSessionStore: () => this.storage.store,
      hasActiveRequests: () => this.inference.running,
      resetAgentWorkspace: () => { this.workspace.current = undefined; },
      persistence: this.sessionPersistence,
      post: (view, message) => this.post(view, message),
      postState: (view) => this.postState(view),
      getStateSnapshot: () => this.getStateSnapshot(),
      loadModelCapabilities: (view, model) => this.inference.loadModelCapabilities(view, model),
      confirmDelete: async (title) => {
        const decision = await vscode.window.showWarningMessage(
          `Delete "${title}"? This removes the session from Local AI Chat View storage.`,
          { modal: true },
          "Delete session",
        );
        return decision === "Delete session";
      },
      errorMessage: (error) => this.errorMessage(error),
    });
    this.storage = new SessionStorageCoordinator(globalStorageUri.fsPath, storagePathOverride, {
      sessions: this.sessionLifecycle,
      persistence: this.sessionPersistence,
      hasActiveWork: () => this.inference.hasActiveWork,
      waitForActiveRequests: () => this.inference.waitForActiveRequests(),
      resetAgentWorkspace: () => { this.workspace.current = undefined; },
      getCurrentView: () => this.currentView,
      post: (view, message) => this.post(view, message),
      postState: (view) => this.postState(view),
      errorMessage: (error) => this.errorMessage(error),
    });
    this.attachments = new AttachmentWorkflow({
      storage: this.storage,
      getSession: () => this.sessionLifecycle.current,
      save: () => this.sessionPersistence.save(),
      hasActiveRequests: () => this.inference.running,
      getWorkspace: () => this.workspace.current,
      setWorkspace: (folder) => { this.workspace.current = folder; },
      selectTrustedWorkspace: () => this.workspace.selectTrusted(),
      post: (view, message) => this.post(view, message),
      postState: (view) => this.postState(view),
      errorMessage: (error) => this.errorMessage(error),
    });
    this.context = new ContextCoordinator({
      compactor: new ContextCompactor(this.ollamaService),
      getSession: () => this.sessionLifecycle.current,
      storageReady: () => this.storage.ready,
      save: () => this.sessionPersistence.save(),
      hasActiveWork: () => this.inference.hasActiveWork,
      hasPendingApproval: () => this.inference.hasPendingApproval,
      addEvent: (...args) => this.inference.addEvent(...args),
      scheduleInspectorUpdate: (active) => this.inference.scheduleInspectorUpdate(active.requestId, active),
      post: (view, message) => this.post(view, message),
      postState: (view) => this.postState(view),
      errorMessage: (error) => this.errorMessage(error),
    });
    this.inference = new InferenceLifecycle({
      ollama: this.ollamaService,
      sessions: this.sessionLifecycle,
      persistence: this.sessionPersistence,
      storage: this.storage,
      getCurrentView: () => this.currentView,
      ensureWritableSession: (view, requestId) => this.sessionLifecycle.ensureWritableSession(view, requestId),
      selectTrustedWorkspace: () => this.workspace.selectTrusted(),
      post: (view, message) => this.post(view, message),
      postToCurrent: (message) => this.postToCurrent(message),
      postState: (view) => this.postState(view),
      errorMessage: (error) => this.errorMessage(error),
      context: this.context,
    });
    this.windowStateListener = vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) {
        return;
      }
      void this.sessionLifecycle.refreshSessionSummaries()
        .then(async () => {
          if (this.currentView) {
            await this.sessionLifecycle.postSessions(this.currentView);
            await this.postState(this.currentView);
          }
        })
        .catch((error: unknown) =>
          console.error("Unable to refresh session history.", error),
        );
    });

  }

  initialize(): Promise<void> {
    return this.storage.initialize();
  }

  private get preferences(): ChatPreferences {
    return this.sessionLifecycle.current.preferences;
  }

  private set preferences(preferences: ChatPreferences) {
    this.sessionLifecycle.current.preferences = preferences;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.currentView = webviewView;
    const mediaUri = vscode.Uri.joinPath(this.extensionUri, "media");
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");
    const listener = webviewView.webview.onDidReceiveMessage(
      (message: unknown) => {
        void this.handleMessage(webviewView, message).catch(
          async (error: unknown) => {
            console.error("Unable to handle a chat webview message.", error);
            await this.sessionLifecycle.postSessionError(webviewView, this.errorMessage(error));
          },
        );
      },
    );
    const visibilityListener = webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.sessionLifecycle.refreshSessionSummaries()
          .then(() => this.postState(webviewView))
          .catch((error: unknown) =>
            console.error("Unable to restore chat state.", error),
          );
      }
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

  executeAttachmentCommand(command: AttachmentCommand): Promise<void> {
    return this.attachments.handle(this.currentView, { type: command });
  }

  private async handleMessage(
    webviewView: vscode.WebviewView,
    message: unknown,
  ): Promise<void> {
    if (this.currentView !== webviewView) {
      return;
    }
    let request: WebviewRequest | undefined;
    try {
      request = validateRequest(message);
    } catch (error) {
      await this.post(webviewView, {
        type: "status",
        status: "error",
        message: this.errorMessage(error),
      });
      return;
    }

    if (!request) {
      return;
    }

    if (
      this.storage.changing &&
      (request.type === "chat" || request.type === "agent")
    ) {
      await this.sessionLifecycle.postSessionError(
        webviewView,
        "Wait for the session storage change to finish before starting a request.",
      );
      return;
    }
    if (
      this.attachments.mutating &&
      (request.type === "chat" ||
        request.type === "agent" ||
        request.type === "newConversation" ||
        request.type === "switchSession" ||
        request.type === "changeSessionStorage")
    ) {
      await this.sessionLifecycle.postSessionError(
        webviewView,
        "Wait for the attachment operation to finish.",
      );
      return;
    }

    if (request.type === "webviewReady") {
      if (this.storage.ready) {
        await this.sessionLifecycle.refreshSessionSummaries();
      }
      await this.inference.refreshModels(webviewView);
      await this.postState(webviewView);
    } else if (request.type === "getSessionStorageInfo") {
      await this.post(webviewView, {
        type: "sessionStorageInfo",
        info: this.storage.info,
      });
    } else if (request.type === "browseSessionStorage") {
      await this.storage.browseSessionStorage(webviewView);
    } else if (request.type === "openSessionStorage") {
      await this.storage.openSessionStorage(webviewView);
    } else if (request.type === "changeSessionStorage") {
      await this.storage.changeSessionStorage(
        webviewView,
        request.isDefault,
        request.path,
      );
    } else if (request.type === "updatePreferences") {
      if (!this.storage.ready) {
        await this.sessionLifecycle.postSessionError(
          webviewView,
          this.storage.storageUnavailableMessage(),
        );
        return;
      }
      if (this.sessionLifecycle.current.readOnly) {
        await this.sessionLifecycle.postSessionError(
          webviewView,
          "This session is open read-only in another VS Code window.",
        );
        return;
      }
      const selectedModelChanged =
        request.preferences.selectedModel !== this.preferences.selectedModel;
      this.preferences = request.preferences;
      this.inference.scheduleSessionSave();
      if (request.preferences.selectedModel && selectedModelChanged) {
        void this.inference.loadModelCapabilities(
          webviewView,
          request.preferences.selectedModel,
        );
      }
    } else if (request.type === "getModels") {
      await this.inference.refreshModels(webviewView);
    } else if (request.type === "getModelCapabilities") {
      await this.inference.loadModelCapabilities(webviewView, request.model);
    } else if (!this.storage.ready) {
      await this.sessionLifecycle.postSessionError(
        webviewView,
        this.storage.storageUnavailableMessage(),
      );
    } else if (request.type === "listSessions") {
      await this.sessionLifecycle.refreshSessionSummaries();
      await this.sessionLifecycle.postSessions(webviewView);
      await this.postState(webviewView);
    } else if (request.type === "searchSessions") {
      await this.sessionLifecycle.refreshSessionSummaries();
      await this.sessionLifecycle.postSessions(webviewView, request.query);
    } else if (request.type === "cancel") {
      this.inference.cancelRequest(request.requestId, webviewView);
    } else if (request.type === "compactContext") {
      await this.context.compactCurrentContext(webviewView);
    } else if (request.type === "clearContextSummary") {
      await this.context.clearContextSummary(webviewView);
    } else if (request.type === "cancelContextCompaction") {
      this.context.cancel();
    } else if (request.type === "approveTool") {
      this.inference.resolveApproval(request.approvalId, request.approved, webviewView);
    } else if (request.type === "newConversation") {
      if (this.inference.running) {
        await this.sessionLifecycle.postSessionError(
          webviewView,
          "Stop or finish the active request before starting a new conversation.",
        );
        return;
      }
      await this.sessionPersistence.flush();
      if (this.currentView !== webviewView) {
        return;
      }
      if (this.sessionPersistence.hasContent()) {
        await this.sessionLifecycle.startNewSession();
      }
      await this.postState(webviewView);
    } else if (request.type === "switchSession") {
      if (this.inference.running) {
        await this.sessionLifecycle.postSessionError(
          webviewView,
          "Stop or finish the active request before switching conversations.",
        );
        return;
      }
      await this.sessionLifecycle.switchSession(request.sessionId, webviewView);
    } else if (request.type === "renameSession") {
      await this.sessionLifecycle.renameSession(request.sessionId, request.title, webviewView);
    } else if (request.type === "deleteSession") {
      await this.sessionLifecycle.deleteSession(request.sessionId, webviewView);
    } else if (request.type === "chat") {
      await this.inference.generateChat(
        webviewView,
        request.requestId,
        request.payload,
        request.attachmentIds,
      );
    } else if (request.type === "agent") {
      await this.inference.generateAgent(
        webviewView,
        request.requestId,
        request.payload,
        request.attachmentIds,
      );
    } else {
      await this.attachments.handle(webviewView, request);
    }
  }

  private getStateSnapshot(): WebviewStateSnapshot {
    return {
      preferences: this.preferences,
      ...this.inference.snapshot(),
      sessions: this.sessionLifecycle.sessionSummaries(),
      currentSessionId: this.sessionLifecycle.current.id,
      ...(this.sessionLifecycle.current.workspaceUri
        ? { workspaceUri: this.sessionLifecycle.current.workspaceUri }
        : {}),
      sessionStorage: this.storage.info,
      chatConversation: this.sessionLifecycle.current.chatConversation,
      agentConversation: this.sessionLifecycle.current.agentConversation,
      pendingAttachments: this.sessionLifecycle.current.pendingAttachments ?? [],
      sessionReadOnly: this.sessionLifecycle.current.readOnly,
      executionStatus: this.sessionLifecycle.current.executionStatus,
      ...(this.sessionLifecycle.current.lastInspector
        ? { lastInspector: this.sessionLifecycle.current.lastInspector }
        : {}),
      ...(this.sessionLifecycle.current.contextMemory
        ? { contextMemory: this.sessionLifecycle.current.contextMemory }
        : {}),
    };
  }

  private async postState(view: vscode.WebviewView): Promise<void> {
    const state = this.getStateSnapshot();
    const delivered = await this.post(view, { type: "stateSync", state });
    const execution = state.activeExecution;
    if (delivered && execution) {
      this.inference.acknowledgeSnapshot(execution);
    }
  }

  private async postToCurrent(message: ExtensionResponse): Promise<boolean> {
    if (!this.currentView) {
      return false;
    }
    return this.post(this.currentView, message);
  }

  dispose(): void {
    void this.deactivate();
  }

  async deactivate(): Promise<void> {
    if (this.deactivation) {
      return this.deactivation;
    }
    this.deactivation = (async () => {
      this.windowStateListener.dispose();
      this.storage.dispose();
      this.context.cancel();
      this.sessionPersistence.cancelScheduledSave();
      await this.inference.shutdown();
      try {
        await this.sessionPersistence.flush();
      } catch (error) {
        console.error(
          "Unable to flush session state during extension deactivation.",
          error,
        );
      }
      await this.storage.store.releaseSessionLock(this.sessionPersistence.lease);
      this.sessionPersistence.lease = undefined;
      this.currentView = undefined;
    })();
    return this.deactivation;
  }

  private async post(
    webviewView: vscode.WebviewView,
    message: ExtensionResponse,
  ): Promise<boolean> {
    try {
      return await webviewView.webview.postMessage(message);
    } catch (error) {
      console.error(
        `Unable to post ${message.type} to the chat webview.`,
        error,
      );
      return false;
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error
      ? error.message
      : "An unexpected error occurred.";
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
