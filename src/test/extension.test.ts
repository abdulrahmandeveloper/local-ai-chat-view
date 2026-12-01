import * as assert from "assert";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentService } from "../agent/AgentService";
import { ToolRegistry } from "../agent/ToolRegistry";
import { ChatPayload, AgentPayload, ToolCall } from "../chat/types";
import { ChatViewProvider } from "../chat/ChatViewProvider";
import { OllamaService } from "../service/ollama-service";
import { WorkspaceService } from "../services/WorkspaceService";

async function createTemporaryWorkspace(): Promise<{
  root: string;
  folder: vscode.WorkspaceFolder;
  service: WorkspaceService;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-agent-"));
  const folder: vscode.WorkspaceFolder = {
    uri: vscode.Uri.file(root),
    name: "Agent test workspace",
    index: 0,
  };
  return { root, folder, service: new WorkspaceService(folder) };
}

function ollamaStream(...chunks: unknown[]): Response {
  return new Response(`${chunks.map((chunk) => JSON.stringify(chunk)).join("\n")}\n`, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { function: { name, arguments: args } };
}

function agentPayload(messages: AgentPayload["messages"] = []): AgentPayload {
  return {
    model: "test-model",
    messages: [...messages, { role: "user", content: "Inspect this workspace" }],
    stream: true,
    options: { num_ctx: 4096 },
    maxIterations: 8,
  };
}

function createMockView(
  rejectMessage: (message: unknown) => boolean = () => false,
): {
  view: vscode.WebviewView;
  messages: unknown[];
  send(message: unknown): void;
  dispose(): void;
  setVisible(visible: boolean): void;
} {
  let receiveMessage: ((message: unknown) => void) | undefined;
  let disposeView: (() => void) | undefined;
  let changeVisibility: (() => void) | undefined;
  const messages: unknown[] = [];
  const webview = {
    cspSource: "vscode-webview:",
    html: "",
    options: {},
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (listener: (message: unknown) => void) => {
      receiveMessage = listener;
      return { dispose: () => undefined };
    },
    postMessage: async (message: unknown) => {
      messages.push(message);
      return !rejectMessage(message);
    },
  };
  const mutableView = {
    webview,
    visible: true,
    onDidDispose: (listener: () => void) => {
      disposeView = listener;
      return { dispose: () => undefined };
    },
    onDidChangeVisibility: (listener: () => void) => {
      changeVisibility = listener;
      return { dispose: () => undefined };
    },
  };
  return {
    view: mutableView as unknown as vscode.WebviewView,
    messages,
    send: (message) => receiveMessage?.(message),
    dispose: () => disposeView?.(),
    setVisible: (visible) => {
      mutableView.visible = visible;
      changeVisibility?.();
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  failureMessage: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), failureMessage);
}

function isMessageType(message: unknown, type: string): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === type
  );
}

suite("Extension Test Suite", function () {
  this.timeout(15000);
  vscode.window.showInformationMessage("Start all tests.");

  test("chat payload contains only explicit conversation context", () => {
    const service = new OllamaService();
    const payload = service.createChatPayload(
      "qwen3-coder:30b",
      [{ role: "user", content: "Hi" }],
      { numCtx: 4096 },
    );
    assert.deepStrictEqual(payload, {
      model: "qwen3-coder:30b",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      options: { num_ctx: 4096 },
    });
  });

  test("model discovery validates a malformed response", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ unexpected: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    try {
      await assert.rejects(
        new OllamaService().getModels(),
        /invalid model list/i,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("streamed chat separates thinking and content", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        [
          '{"message":{"role":"assistant","thinking":"Inspecting"},"done":false}',
          '{"message":{"role":"assistant","content":"Answer"},"done":false}',
          '{"done":true}',
        ].join("\n"),
        {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        },
      );
    try {
      const chunks: Array<{ content: string; thinking: string }> = [];
      await new OllamaService().chat(
        {
          model: "gpt-oss:20b",
          messages: [{ role: "user", content: "Test" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
        new AbortController().signal,
        (content, thinking) => chunks.push({ content, thinking }),
      );
      assert.deepStrictEqual(chunks, [
        { content: "", thinking: "Inspecting" },
        { content: "Answer", thinking: "" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Ollama monitoring exposes loaded models and final chat statistics", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/api/ps")) {
        return new Response(
          JSON.stringify({
            models: [{ name: "test-model", size: 1200, size_vram: 800 }],
          }),
          { status: 200 },
        );
      }
      return ollamaStream({
        message: { role: "assistant", content: "Done" },
        done: true,
        total_duration: 1_000_000_000,
        load_duration: 100_000_000,
        prompt_eval_count: 12,
        prompt_eval_duration: 300_000_000,
        eval_count: 6,
        eval_duration: 600_000_000,
      });
    };
    try {
      const service = new OllamaService();
      assert.deepStrictEqual(await service.getRunningModels(), [
        { name: "test-model", size: 1200, sizeVram: 800 },
      ]);
      const observations: Array<{ raw: string; stats?: unknown }> = [];
      await service.chat(
        {
          model: "test-model",
          messages: [{ role: "user", content: "Test" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
        new AbortController().signal,
        () => undefined,
        (raw, stats) => observations.push({ raw, stats }),
      );
      assert.strictEqual(observations.length, 1);
      assert.match(observations[0].raw, /"eval_count":6/);
      assert.deepStrictEqual(observations[0].stats, {
        totalDurationNs: 1_000_000_000,
        loadDurationNs: 100_000_000,
        promptEvalCount: 12,
        promptEvalDurationNs: 300_000_000,
        evalCount: 6,
        evalDurationNs: 600_000_000,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("in-memory sessions preserve conversations when switching", async () => {
    const originalFetch = globalThis.fetch;
    let chatCalls = 0;
    let activeStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let activeRequestAborted = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      chatCalls += 1;
      if (chatCalls === 3) {
        init?.signal?.addEventListener(
          "abort",
          () => {
            activeRequestAborted = true;
            activeStreamController?.error(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              activeStreamController = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  '{"message":{"role":"assistant","content":"still running"},"done":false}\n',
                ),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        );
      }
      return ollamaStream({
        message: { role: "assistant", content: `Reply ${chatCalls}` },
        done: true,
      });
    };

    const provider = new ChatViewProvider(
      vscode.Uri.file(path.resolve(__dirname, "../..")),
    );
    const view = createMockView();
    type SessionState = {
      currentSessionId: string;
      sessions: Array<{ id: string; title: string }>;
      chatConversation: Array<{ role: string; content: string }>;
      activeExecution?: { active: boolean };
    };
    const latestState = (): SessionState | undefined => {
      const message = [...view.messages].reverse().find((item) =>
        isMessageType(item, "stateSync"),
      ) as { state?: SessionState } | undefined;
      return message?.state;
    };
    try {
      provider.resolveWebviewView(view.view);
      view.send({ type: "webviewReady" });
      await waitFor(
        () => latestState()?.sessions.length === 1,
        "The initial session was not listed.",
      );
      const firstSessionId = latestState()?.currentSessionId;
      assert.ok(firstSessionId);

      const runChat = async (requestId: string, text: string, reply: string) => {
        const payload: ChatPayload = {
          model: "test-model",
          messages: [{ role: "user", content: text }],
          stream: true,
          options: { num_ctx: 4096 },
        };
        view.send({ type: "chat", requestId, payload });
        await waitFor(
          () =>
            view.messages.some(
              (message) =>
                isMessageType(message, "chatDone") &&
                (message as { requestId?: string }).requestId === requestId,
            ),
          `Chat request ${requestId} did not finish.`,
        );
        await waitFor(
          () =>
            latestState()?.chatConversation.some(
              (message) => message.content === reply,
            ) === true,
          `The response for ${requestId} was not saved to its session.`,
        );
      };

      await runChat("session-chat-1", "First saved conversation", "Reply 1");
      view.send({ type: "newConversation" });
      await waitFor(
        () =>
          latestState()?.sessions.length === 2 &&
          latestState()?.currentSessionId !== firstSessionId &&
          latestState()?.chatConversation.length === 0,
        "Starting a new conversation did not preserve the previous session.",
      );
      const secondSessionId = latestState()?.currentSessionId;
      assert.ok(secondSessionId);
      await runChat("session-chat-2", "Second conversation", "Reply 2");

      view.send({ type: "switchSession", sessionId: firstSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === firstSessionId &&
          latestState()?.chatConversation.some(
            (message) => message.content === "Reply 1",
          ) === true,
        "Switching back did not restore the first conversation.",
      );
      assert.strictEqual(
        latestState()?.sessions.find((session) => session.id === firstSessionId)?.title,
        "First saved conversation",
      );

      view.send({ type: "switchSession", sessionId: secondSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === secondSessionId &&
          latestState()?.chatConversation.some(
            (message) => message.content === "Reply 2",
          ) === true,
        "Switching forward did not restore the second conversation.",
      );
      assert.strictEqual(chatCalls, 2);

      view.send({
        type: "chat",
        requestId: "session-chat-active",
        payload: {
          model: "test-model",
          messages: [{ role: "user", content: "Keep running" }],
          stream: true,
          options: { num_ctx: 4096 },
        },
      });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "chatChunk") &&
              (message as { requestId?: string }).requestId === "session-chat-active",
          ),
        "The active session request did not begin streaming.",
      );
      view.send({ type: "switchSession", sessionId: firstSessionId });
      await waitFor(
        () =>
          latestState()?.currentSessionId === secondSessionId &&
          latestState()?.activeExecution?.active === true,
        "Attempting to switch sessions changed the active conversation.",
      );
      assert.strictEqual(activeRequestAborted, false);
      view.send({ type: "cancel", requestId: "session-chat-active" });
      await waitFor(
        () =>
          view.messages.some(
            (message) =>
              isMessageType(message, "chatCancelled") &&
              (message as { requestId?: string }).requestId === "session-chat-active",
          ),
        "The active session request could not be stopped.",
      );
      assert.strictEqual(activeRequestAborted, true);
    } finally {
      provider.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  test("chat streaming survives sidebar disposal, restores state, and deduplicates replay", async () => {
    const originalFetch = globalThis.fetch;
    let chatCalls = 0;
    const fetchUrls: string[] = [];
    let aborted = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      fetchUrls.push(url);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      chatCalls += 1;
      init?.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          streamController?.error(new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            new TextEncoder().encode(
              '{"message":{"role":"assistant","content":"streamed "},"done":false}\n',
            ),
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    };

    const provider = new ChatViewProvider(
      vscode.Uri.file(path.resolve(__dirname, "../..")),
    );
    const first = createMockView();
    try {
      provider.resolveWebviewView(first.view);
      first.send({ type: "webviewReady" });
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "models")),
        "The initial webview did not receive model state.",
      );
      const payload: ChatPayload = {
        model: "test-model",
        messages: [{ role: "user", content: "Continue while hidden" }],
        stream: true,
        options: { num_ctx: 4096 },
      };
      const request = { type: "chat", requestId: "lifecycle-stream", payload };
      first.send(request);
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "chatChunk")),
        "The request did not begin streaming.",
      );

      first.setVisible(false);
      first.dispose();
      assert.strictEqual(aborted, false, "Disposing a hidden view must not abort inference.");

      const reopened = createMockView();
      provider.resolveWebviewView(reopened.view);
      reopened.send({ type: "webviewReady" });
      await waitFor(
        () =>
          reopened.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            const state = (message as { state?: { activeExecution?: {
              active: boolean;
              streamedContent: string;
            } } }).state;
            return state?.activeExecution?.active === true &&
              state.activeExecution.streamedContent.includes("streamed");
          }),
        "The reopened sidebar did not restore the active stream.",
      );

      reopened.send(request);
      reopened.setVisible(false);
      reopened.setVisible(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        chatCalls,
        1,
        `Replayed requests must not start inference twice. Requests: ${fetchUrls.join(", ")}`,
      );
      assert.strictEqual(aborted, false);

      reopened.send({ type: "cancel", requestId: "lifecycle-stream" });
      await waitFor(() => aborted, "The explicit Stop message did not abort inference.");
      await waitFor(
        () => reopened.messages.some((message) => isMessageType(message, "chatCancelled")),
        "The cancelled request did not reach a terminal state.",
      );
    } finally {
      provider.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  test("pending workspace approval survives a failed post and sidebar recreation", async () => {
    const originalFetch = globalThis.fetch;
    const originalApplyEdit = vscode.workspace.applyEdit;
    const originalFolders = [...(vscode.workspace.workspaceFolders ?? [])];
    const root = await mkdtemp(path.join(os.tmpdir(), "local-ai-approval-lifecycle-"));
    let chatCalls = 0;
    const replies = [
      ollamaStream({
        message: {
          role: "assistant",
          tool_calls: [
            {
              function: {
                name: "create_file",
                arguments: { path: "approved.txt", content: "approved contents\n" },
              },
            },
          ],
        },
        done: true,
      }),
      ollamaStream({
        message: { role: "assistant", content: "The file was created." },
        done: true,
      }),
    ];
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [{
              name: "test-model",
              model: "test-model",
              size: 1200,
              modified_at: "now",
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/ps")) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      chatCalls += 1;
      const reply = replies.shift();
      if (!reply) {throw new Error("Unexpected inference request.");}
      return reply;
    };

    const provider = new ChatViewProvider(
      vscode.Uri.file(path.resolve(__dirname, "../..")),
    );
    const first = createMockView((message) => isMessageType(message, "toolApproval"));
    let releaseApplyEdit: () => void = () => undefined;
    let notifyApplyEditStarted: () => void = () => undefined;
    let applyEditStarted = false;
    const applyEditStartedPromise = new Promise<void>((resolve) => {
      notifyApplyEditStarted = resolve;
    });
    const applyEditGate = new Promise<void>((resolve) => {
      releaseApplyEdit = resolve;
    });
    Object.defineProperty(vscode.workspace, "applyEdit", {
      configurable: true,
      value: async (edit: vscode.WorkspaceEdit) => {
        if (!applyEditStarted) {
          applyEditStarted = true;
          notifyApplyEditStarted();
          await applyEditGate;
        }
        return originalApplyEdit.call(vscode.workspace, edit);
      },
    });
    try {
      assert.strictEqual(
        vscode.workspace.updateWorkspaceFolders(0, originalFolders.length, {
          uri: vscode.Uri.file(root),
          name: "Approval lifecycle test",
        }),
        true,
      );
      assert.strictEqual(vscode.workspace.isTrusted, true);
      provider.resolveWebviewView(first.view);
      first.send({ type: "webviewReady" });
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "models")),
        "The approval test webview did not receive model state.",
      );

      const payload = agentPayload();
      const request = { type: "agent", requestId: "lifecycle-agent", payload };
      first.send(request);
      await waitFor(
        () => first.messages.some((message) => isMessageType(message, "toolApproval")),
        "The agent did not request approval.",
      );
      assert.strictEqual(chatCalls, 1);
      await assert.rejects(readFile(path.join(root, "approved.txt"), "utf8"));

      const approvalMessage = first.messages.find((message) =>
        isMessageType(message, "toolApproval"),
      ) as { approval: { approvalId: string } };
      first.dispose();
      const reopened = createMockView();
      provider.resolveWebviewView(reopened.view);
      reopened.send({ type: "webviewReady" });
      await waitFor(
        () =>
          reopened.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            return (message as { state?: { pendingApproval?: {
              approvalId: string;
            } } }).state?.pendingApproval?.approvalId === approvalMessage.approval.approvalId;
          }),
        "The pending approval was not restored in the reopened sidebar.",
      );
      reopened.send(request);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(chatCalls, 1, "Replayed agent requests must not execute tools twice.");
      await assert.rejects(readFile(path.join(root, "approved.txt"), "utf8"));

      reopened.send({
        type: "approveTool",
        approvalId: approvalMessage.approval.approvalId,
        approved: true,
      });
      await applyEditStartedPromise;
      reopened.dispose();
      const duringToolExecution = createMockView();
      provider.resolveWebviewView(duringToolExecution.view);
      duringToolExecution.send({ type: "webviewReady" });
      await waitFor(
        () =>
          duringToolExecution.messages.some((message) => {
            if (!isMessageType(message, "stateSync")) {return false;}
            const state = (message as { state?: {
              activeExecution?: { active: boolean; phase: string };
              pendingApproval?: unknown;
            } }).state;
            return state?.activeExecution?.active === true &&
              state.activeExecution.phase === "executing-tool" &&
              state.pendingApproval === undefined;
          }),
        "The executing tool was not restored after switching views.",
      );
      releaseApplyEdit();
      await waitFor(
        () => chatCalls === 2 &&
          duringToolExecution.messages.some((message) => isMessageType(message, "agentDone")),
        "The explicitly approved agent run did not finish.",
      );
      assert.strictEqual(
        await readFile(path.join(root, "approved.txt"), "utf8"),
        "approved contents\n",
      );
    } finally {
      releaseApplyEdit();
      provider.dispose();
      globalThis.fetch = originalFetch;
      Object.defineProperty(vscode.workspace, "applyEdit", {
        configurable: true,
        value: originalApplyEdit,
      });
      const currentFolderCount = vscode.workspace.workspaceFolders?.length ?? 0;
      vscode.workspace.updateWorkspaceFolders(
        0,
        currentFolderCount,
        ...originalFolders.map((folder) => ({
          uri: folder.uri,
          name: folder.name,
        })),
      );
      await rm(root, { recursive: true, force: true });
    }
  });

  test("workspace tools create directories and new files only after approval", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const registry = new ToolRegistry(workspace.service);
      const approvals: string[] = [];
      const approve: Parameters<ToolRegistry["execute"]>[3] = async (request) => {
        approvals.push(request.diff);
        return true;
      };
      const directoryResult = await registry.execute(
        toolCall("create_directory", { path: "src" }),
        { iteration: 1 },
        new AbortController().signal,
        approve,
      );
      assert.strictEqual(directoryResult.approved, true);
      assert.match(directoryResult.result, /Created directory/);

      const fileResult = await registry.execute(
        toolCall("create_file", {
          path: "src/feature.ts",
          content: "export const answer = 42;\n",
        }),
        { iteration: 1 },
        new AbortController().signal,
        approve,
      );
      assert.strictEqual(fileResult.approved, true);
      assert.strictEqual(
        await readFile(path.join(workspace.root, "src/feature.ts"), "utf8"),
        "export const answer = 42;\n",
      );
      assert.strictEqual(approvals.length, 2);
      assert.match(approvals[1], /\+export const answer/);
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace tools reject modifications and never overwrite existing files", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      await writeFile(path.join(workspace.root, "existing.ts"), "const value = 1;\n");
      const registry = new ToolRegistry(workspace.service);
      const rejected = await registry.execute(
        toolCall("edit_file", {
          path: "existing.ts",
          oldText: "const value = 1;",
          newText: "const value = 2;",
        }),
        { iteration: 1 },
        new AbortController().signal,
        async () => false,
      );
      assert.strictEqual(rejected.approved, false);
      assert.match(rejected.result, /rejected/i);
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "createFile",
          path: "existing.ts",
          content: "overwrite",
        }),
        /never overwrites/i,
      );
      assert.strictEqual(
        await readFile(path.join(workspace.root, "existing.ts"), "utf8"),
        "const value = 1;\n",
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace edit requires one exact match and preserves editor contents", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const uri = vscode.Uri.file(path.join(workspace.root, "module.ts"));
      await writeFile(uri.fsPath, "export function value() {\n  return 1;\n}\n");
      const document = await vscode.workspace.openTextDocument(uri);
      const unsaved = new vscode.WorkspaceEdit();
      unsaved.replace(
        uri,
        new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        "export function value() {\n  return 2;\n}\n",
      );
      assert.strictEqual(await vscode.workspace.applyEdit(unsaved), true);

      const change = await workspace.service.prepareModification({
        kind: "editFile",
        path: "module.ts",
        oldText: "return 2;",
        newText: "return 3;",
      });
      assert.match(change.before, /return 2;/);
      await workspace.service.applyModification(change);
      assert.match(document.getText(), /return 3;/);

      const staleChange = await workspace.service.prepareModification({
        kind: "editFile",
        path: "module.ts",
        oldText: "return 3;",
        newText: "return 4;",
      });
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri,
        new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
        "external update",
      );
      assert.strictEqual(await vscode.workspace.applyEdit(edit), true);
      await assert.rejects(
        workspace.service.applyModification(staleChange),
        /changed after the preview/i,
      );

      await writeFile(
        path.join(workspace.root, "ambiguous.ts"),
        "function value() { return 1; return 2; }\n",
      );
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "editFile",
          path: "ambiguous.ts",
          oldText: "return",
          newText: "return 4;",
        }),
        /ambiguous/i,
      );
      await document.save();
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("workspace operations reject traversal, symlinks, and sensitive files", async () => {
    const workspace = await createTemporaryWorkspace();
    const outside = path.join(path.dirname(workspace.root), "outside-agent-test.txt");
    try {
      await writeFile(outside, "outside");
      await symlink(outside, path.join(workspace.root, "escape.txt"));
      await assert.rejects(workspace.service.readFile("../outside-agent-test.txt"));
      await assert.rejects(workspace.service.readFile("escape.txt"), /symbolic links/i);
      await assert.rejects(workspace.service.readFile(".env"));
      await assert.rejects(
        workspace.service.prepareModification({
          kind: "createFile",
          path: "id_rsa",
          content: "private",
        }),
        /sensitive/i,
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
      await rm(outside, { force: true });
    }
  });

  test("Agent mode sends native tool definitions and continues with tool results", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      await writeFile(path.join(workspace.root, "readme.txt"), "workspace data");
      const replies = [
        ollamaStream({
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { function: { name: "read_file", arguments: { path: "readme.txt" } } },
            ],
          },
          done: true,
        }),
        ollamaStream({
          message: { role: "assistant", content: "I read the file." },
          done: true,
        }),
      ];
      const payloads: Array<Record<string, unknown>> = [];
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        payloads.push(body);
        const reply = replies.shift();
        if (!reply) {throw new Error("Unexpected inference request.");}
        return reply;
      };
      const registry = new ToolRegistry(workspace.service);
      const agent = new AgentService(new OllamaService(), registry);
      const result = await agent.run(
        agentPayload(),
        new AbortController().signal,
        {
          onChunk: () => undefined,
          onStatus: () => undefined,
          onToolCall: () => undefined,
          onToolExecution: () => undefined,
          onObservation: () => undefined,
          onApproval: async () => false,
          onToolResult: () => undefined,
          onRequest: () => undefined,
          onHistory: () => undefined,
        },
      );
      assert.strictEqual(payloads.length, 2);
      assert.ok(Array.isArray(payloads[0].tools));
      assert.ok(!("tools" in new OllamaService().createChatPayload(
        "test-model",
        [{ role: "user", content: "Hi" }],
        { numCtx: 4096 },
      )));
      assert.ok(result.messages.some(
        (message) => message.role === "tool" && message.content === "workspace data",
      ));
      assert.strictEqual(result.messages.at(-1)?.content, "I read the file.");
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent mode stops repeated tool calls", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      const repeated = () => ollamaStream({
        message: {
          role: "assistant",
          tool_calls: [
            { function: { name: "list_directory", arguments: { path: "" } } },
          ],
        },
        done: true,
      });
      const replies = [repeated(), repeated()];
      globalThis.fetch = async () => {
        const reply = replies.shift();
        if (!reply) {throw new Error("Unexpected inference request.");}
        return reply;
      };
      const agent = new AgentService(
        new OllamaService(),
        new ToolRegistry(workspace.service),
      );
      await assert.rejects(
        agent.run(agentPayload(), new AbortController().signal, {
          onChunk: () => undefined,
          onStatus: () => undefined,
          onToolCall: () => undefined,
          onToolExecution: () => undefined,
          onObservation: () => undefined,
          onApproval: async () => false,
          onToolResult: () => undefined,
          onRequest: () => undefined,
          onHistory: () => undefined,
        }),
        /repeated the same tool call/i,
      );
      assert.strictEqual(replies.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("Agent mode cancellation aborts an active streamed request", async () => {
    const workspace = await createTemporaryWorkspace();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const signal = init?.signal;
              signal?.addEventListener(
                "abort",
                () => controller.error(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            },
          }),
          { status: 200 },
        );
      const agent = new AgentService(
        new OllamaService(),
        new ToolRegistry(workspace.service),
      );
      const controller = new AbortController();
      const run = agent.run(agentPayload(), controller.signal, {
        onChunk: () => undefined,
        onStatus: () => undefined,
        onToolCall: () => undefined,
        onToolExecution: () => undefined,
        onObservation: () => undefined,
        onApproval: async () => false,
        onToolResult: () => undefined,
        onRequest: () => undefined,
        onHistory: () => undefined,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await assert.rejects(run);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  test("tool registry rejects unknown names and invalid arguments", async () => {
    const workspace = await createTemporaryWorkspace();
    try {
      const registry = new ToolRegistry(workspace.service);
      await assert.rejects(
        registry.execute(
          toolCall("unknown_tool", {}),
          { iteration: 1 },
          new AbortController().signal,
          async () => true,
        ),
        /unknown tool/i,
      );
      await assert.rejects(
        registry.execute(
          toolCall("read_file", { path: "../outside" }),
          { iteration: 1 },
          new AbortController().signal,
          async () => true,
        ),
        /traversal/i,
      );
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });
});
