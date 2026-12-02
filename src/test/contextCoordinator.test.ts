import * as assert from "node:assert/strict";
import type { WebviewView } from "vscode";
import type { AgentMessage } from "../agent/types/agent.types";
import { ContextCoordinator } from "../chat/host/context/ContextCoordinator";
import type { ChatSession } from "../chat/host/types/execution.types";
import { DEFAULT_CHAT_PREFERENCES } from "../chat/shared/constants/preferences.constants";
import type { ExtensionResponse } from "../chat/shared/protocol/types/response.types";

suite("Context coordinator", () => {
  test("compacts complete turns in the selected workspace and preserves the transcript", async () => {
    const workspaceUri = "file:///workspace";
    const otherWorkspace = "file:///other";
    const turn = (label: string, workspace: string): AgentMessage[] => [
      { role: "user", content: label, workspaceUri: workspace },
      { role: "assistant", content: `Answer: ${label}`, workspaceUri: workspace },
    ];
    const history = [
      ...turn("Other workspace", otherWorkspace),
      ...turn("Older turn", workspaceUri),
      ...turn("Recent turn", workspaceUri),
      ...turn("Latest turn", workspaceUri),
    ];
    const otherSummary = {
      workspaceUri: otherWorkspace, text: "Other summary", summarizedMessageCount: 2, updatedAt: 1,
    };
    const session: ChatSession = {
      schemaVersion: 1, revision: 1, id: "a".repeat(32), title: "Conversation",
      createdAt: 1, updatedAt: 1, titleIsCustom: false,
      preferences: { ...DEFAULT_CHAT_PREFERENCES, mode: "agent", selectedModel: "local-model" },
      chatConversation: [], agentConversation: [...history], workspaceUri,
      contextMemory: { schemaVersion: 1, agent: [otherSummary] },
      executionStatus: "idle", readOnly: false,
    };
    const responses: ExtensionResponse[] = [];
    let saved = 0;
    const context = new ContextCoordinator({
      compactor: {
        compact: async (mode, model, _options, prior, messages) => {
          assert.equal(mode, "agent");
          assert.equal(model, "local-model");
          assert.equal(prior, undefined);
          assert.deepEqual(messages, turn("Older turn", workspaceUri));
          return { text: "Workspace summary", summarizedMessages: messages.length };
        },
      },
      getSession: () => session,
      storageReady: () => true,
      save: async () => { saved += 1; },
      hasActiveWork: () => false,
      hasPendingApproval: () => false,
      addEvent: () => {},
      scheduleInspectorUpdate: () => {},
      post: async (_view, response) => { responses.push(response); return true; },
      postState: async () => {},
      errorMessage: (error) => error instanceof Error ? error.message : String(error),
    });
    const view = {} as WebviewView;
    await context.compactCurrentContext(view);

    assert.equal(saved, 1);
    assert.deepEqual(session.agentConversation, history);
    const summary = context.agentSummaryFor(workspaceUri);
    assert.equal(summary?.text, "Workspace summary");
    assert.equal(summary?.summarizedMessageCount, 4);
    assert.deepEqual(context.agentSummaryFor(otherWorkspace), otherSummary);
    assert.deepEqual(
      responses.flatMap((response) => response.type === "contextCompaction" ? [response.state] : []),
      ["started", "succeeded"],
    );

    await context.clearContextSummary(view);
    assert.equal(context.agentSummaryFor(workspaceUri), undefined);
    assert.deepEqual(context.agentSummaryFor(otherWorkspace), otherSummary);
    assert.deepEqual(session.agentConversation, history);
  });
});
