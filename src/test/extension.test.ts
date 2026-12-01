import * as assert from "assert";
import * as vscode from "vscode";
import { OllamaService } from "../service/ollama-service";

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
});
