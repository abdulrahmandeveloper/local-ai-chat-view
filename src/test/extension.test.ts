import * as assert from "assert";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentService } from "../agent/AgentService";
import { ToolRegistry } from "../agent/ToolRegistry";
import { AgentPayload, ToolCall } from "../chat/types";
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

suite("Extension Test Suite", () => {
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
