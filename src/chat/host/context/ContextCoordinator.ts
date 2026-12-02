import type * as vscode from "vscode";
import { AgentService } from "../../../agent/AgentService";
import type { ContextCompactor } from "../../../agent/ContextCompactor";
import { contextSummaryMarker, estimateAgentContextAllocation, estimateChatContextAllocation } from "../../../agent/contextBudget";
import type { AgentMessage } from "../../../agent/types/agent.types";
import { DEFAULT_CHAT_PREFERENCES } from "../../shared/constants/preferences.constants";
import type { ChatRequestPayload } from "../../shared/protocol/types/request.types";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import type { ContextSummary } from "../../shared/types/context.types";
import type { ExecutionPhase } from "../../shared/types/execution.types";
import type { InspectorSnapshot } from "../../shared/types/inspector.types";
import type { ConversationMessage } from "../../shared/types/message.types";
import type { ActiveRequest, ChatSession, ContextCompactionCandidate } from "../types/execution.types";

interface ContextDependencies {
  compactor: Pick<ContextCompactor, "compact">;
  getSession(): ChatSession;
  storageReady(): boolean;
  save(): Promise<void>;
  hasActiveWork(): boolean;
  hasPendingApproval(): boolean;
  addEvent(active: ActiveRequest, type: string, summary: string, details?: unknown, iteration?: number): void;
  scheduleInspectorUpdate(active: ActiveRequest): void;
  post(view: vscode.WebviewView, message: ExtensionResponse): Promise<boolean>;
  postState(view: vscode.WebviewView): Promise<void>;
  errorMessage(error: unknown): string;
}

export class ContextCoordinator {
  private contextCompactionInProgress = false;
  private contextCompactionController?: AbortController;

  constructor(private readonly dependencies: ContextDependencies) {}

  private get session(): ChatSession {
    return this.dependencies.getSession();
  }

  cancel(): void {
    this.contextCompactionController?.abort();
  }

  chatSummaryMessage(): ConversationMessage | undefined {
    const text = this.session.contextMemory?.chat?.text;
    return text
      ? { role: "user", content: `${contextSummaryMarker}\n${text}` }
      : undefined;
  }

  agentSummaryFor(workspaceUri: string): ContextSummary | undefined {
    return this.session.contextMemory?.agent.find(
      (summary) => summary.workspaceUri === workspaceUri,
    );
  }

  agentSummaryMessage(summary: ContextSummary): AgentMessage {
    return {
      role: "user",
      name: "context_summary",
      content: `${contextSummaryMarker}\n${summary.text}`,
    };
  }

  agentConversationForWorkspace(
    workspaceUri: string,
    summarizedMessageCount: number,
  ): AgentMessage[] {
    return this.session.agentConversation.filter(
      (message, index) =>
        index >= summarizedMessageCount &&
        message.workspaceUri === workspaceUri,
    );
  }

  private getCompactionCandidate(
    mode: "chat" | "agent",
    workspaceUri?: string,
  ): ContextCompactionCandidate {
    if (mode === "chat") {
      const summary = this.session.contextMemory?.chat;
      const start = summary?.summarizedMessageCount ?? 0;
      const turns: Array<{ start: number; end: number }> = [];
      let turnStart = 0;
      for (let index = 0; index < this.session.chatConversation.length; index += 1) {
        if (this.session.chatConversation[index].role === "user" && index > turnStart) {
          turns.push({ start: turnStart, end: index });
          turnStart = index;
        }
      }
      if (turnStart < this.session.chatConversation.length) {
        turns.push({ start: turnStart, end: this.session.chatConversation.length });
      }
      const compactableTurns = turns.slice(0, Math.max(0, turns.length - 2));
      const messages: ConversationMessage[] = [];
      const offsets: number[] = [];
      for (const turn of compactableTurns) {
        const last = this.session.chatConversation[turn.end - 1];
        if (
          last?.role !== "assistant" ||
          last.executionStatus === "cancelled" ||
          last.executionStatus === "failed" ||
          last.executionStatus === "interrupted"
        ) {
          break;
        }
        for (
          let index = Math.max(start, turn.start);
          index < turn.end;
          index += 1
        ) {
          messages.push(this.session.chatConversation[index]);
          offsets.push(index);
        }
      }
      return { messages, offsets, ...(summary ? { summary } : {}) };
    }

    if (!workspaceUri) {
      return { messages: [], offsets: [] };
    }
    const summary = this.agentSummaryFor(workspaceUri);
    const start = summary?.summarizedMessageCount ?? 0;
    const workspaceMessages = this.session.agentConversation
      .map((message, index) => ({ message, index }))
      .filter(
        ({ message, index }) =>
          index >= start && message.workspaceUri === workspaceUri,
      );
    const turns: Array<Array<{ message: AgentMessage; index: number }>> = [];
    let turn: Array<{ message: AgentMessage; index: number }> = [];
    for (const entry of workspaceMessages) {
      if (entry.message.role === "user" && turn.length > 0) {
        turns.push(turn);
        turn = [];
      }
      turn.push(entry);
    }
    if (turn.length > 0) {
      turns.push(turn);
    }

    const compactableTurns = turns.slice(0, Math.max(0, turns.length - 2));
    const messages: AgentMessage[] = [];
    const offsets: number[] = [];
    for (const candidate of compactableTurns) {
      const final = candidate.at(-1)?.message;
      if (
        final?.role !== "assistant" ||
        (final.tool_calls?.length ?? 0) > 0 ||
        final.executionStatus === "cancelled" ||
        final.executionStatus === "failed" ||
        final.executionStatus === "interrupted" ||
        !this.hasCompleteHistoricalToolSequence(
          candidate.map((entry) => entry.message),
        )
      ) {
        break;
      }
      for (const entry of candidate) {
        messages.push(entry.message);
        offsets.push(entry.index);
      }
    }
    return {
      messages,
      offsets,
      ...(summary ? { summary } : {}),
      workspaceUri,
    };
  }

  private hasCompleteHistoricalToolSequence(turn: AgentMessage[]): boolean {
    for (let index = 0; index < turn.length; index += 1) {
      const message = turn[index];
      const calls =
        message.role === "assistant" ? (message.tool_calls ?? []) : [];
      if (calls.length === 0) {
        continue;
      }
      const results = turn
        .slice(index + 1)
        .filter((item) => item.role === "tool");
      if (
        results.length < calls.length ||
        calls.some(
          (call, callIndex) => results[callIndex]?.name !== call.function.name,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  async maybeAutoCompact(
    view: vscode.WebviewView,
    mode: "chat" | "agent",
    model: string,
    options: ChatRequestPayload["options"],
    messages: ConversationMessage[] | AgentMessage[],
    active: ActiveRequest,
    workspaceUri?: string,
    service?: AgentService,
    excludePriorToolHistory = false,
    contextPrefix: AgentMessage[] = [],
  ): Promise<void> {
    if (
      this.session.preferences.autoCompactContext === false ||
      this.contextCompactionInProgress ||
      this.dependencies.hasPendingApproval() ||
      active.controller.signal.aborted
    ) {
      return;
    }
    const allocation =
      mode === "chat"
        ? estimateChatContextAllocation(
            messages as ConversationMessage[],
            options,
            0,
            this.session.preferences.reservedOutputTokens,
          )
        : estimateAgentContextAllocation(
            [...contextPrefix, ...(messages as AgentMessage[])],
            options,
            service?.toolDefinitions ?? [],
            AgentService.builtInSystemPrompt,
            0,
            this.session.preferences.reservedOutputTokens,
          );
    const threshold =
      this.session.preferences.contextCompactionThreshold ?? DEFAULT_CHAT_PREFERENCES.contextCompactionThreshold;
    if (allocation.utilization * 100 < threshold) {
      return;
    }
    const candidate = this.getCompactionCandidate(mode, workspaceUri);
    if (candidate.messages.length === 0) {
      this.dependencies.addEvent(
        active,
        "context-budget",
        `Estimated context is ${Math.round(allocation.utilization * 100)}%; no complete older turns are eligible for compaction.`,
        allocation,
        active.currentIteration,
      );
      return;
    }
    try {
      await this.performContextCompaction(
        view,
        mode,
        model,
        options,
        candidate,
        active.controller.signal,
        active,
      );
    } catch (error) {
      if (active.controller.signal.aborted) {
        throw error;
      }
      const message = this.dependencies.errorMessage(error);
      console.warn(
        "Automatic context compaction did not complete; preserving existing context.",
        error,
      );
      this.dependencies.addEvent(
        active,
        "context-compaction-failed",
        message,
        undefined,
        active.currentIteration,
      );
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "failed",
        message: `Automatic compaction failed; existing history was preserved. ${message}`,
      });
    }
    if (excludePriorToolHistory) {
      this.dependencies.addEvent(
        active,
        "workspace-context",
        "Tool history from the previous workspace is excluded from this request.",
      );
    }
  }

  async compactCurrentContext(view: vscode.WebviewView): Promise<void> {
    if (this.dependencies.hasActiveWork()) {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "failed",
        message:
          "Finish or stop active inference and resolve approvals before compacting context.",
      });
      return;
    }
    if (this.contextCompactionInProgress) {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "progress",
        message: "A context compaction is already running.",
      });
      return;
    }
    const mode = this.session.preferences.mode;
    const workspaceUri =
      mode === "agent" ? this.session.workspaceUri : undefined;
    if (mode === "agent" && !workspaceUri) {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "failed",
        message: "Run Agent mode in a workspace before compacting its context.",
      });
      return;
    }
    const candidate = this.getCompactionCandidate(mode, workspaceUri);
    const controller = new AbortController();
    this.contextCompactionController = controller;
    try {
      await this.performContextCompaction(
        view,
        mode,
        this.session.preferences.selectedModel ?? "",
        {
          num_ctx: this.session.preferences.numCtx,
          ...(this.session.preferences.temperature === undefined
            ? {}
            : { temperature: this.session.preferences.temperature }),
          ...(this.session.preferences.numPredict === undefined
            ? {}
            : { num_predict: this.session.preferences.numPredict }),
          ...(this.session.preferences.reasoningEffort === undefined
            ? {}
            : { think: this.session.preferences.reasoningEffort }),
        },
        candidate,
        controller.signal,
      );
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const message = this.dependencies.errorMessage(error);
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: cancelled ? "cancelled" : "failed",
        message: cancelled
          ? "Context compaction cancelled. Existing history and summary are unchanged."
          : `Context compaction failed. Existing history and summary are unchanged. ${message}`,
      });
    } finally {
      if (this.contextCompactionController === controller) {
        this.contextCompactionController = undefined;
      }
    }
  }

  private async performContextCompaction(
    view: vscode.WebviewView,
    mode: "chat" | "agent",
    model: string,
    options: ChatRequestPayload["options"],
    candidate: ContextCompactionCandidate,
    signal: AbortSignal,
    active?: ActiveRequest,
  ): Promise<void> {
    if (!this.dependencies.storageReady() || this.session.readOnly) {
      throw new Error(
        "Context summaries cannot be updated because this session is not writable.",
      );
    }
    if (!model) {
      throw new Error("Select an Ollama model before compacting context.");
    }
    if (candidate.messages.length === 0) {
      throw new Error(
        "No complete older conversation turns are eligible for compaction.",
      );
    }
    if (this.contextCompactionInProgress) {
      throw new Error("A context compaction is already running.");
    }
    this.contextCompactionInProgress = true;
    const session = this.session;
    const summaryTokenBudget =
      this.session.preferences.summaryTokenBudget ?? DEFAULT_CHAT_PREFERENCES.summaryTokenBudget;
    try {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "started",
        message: `Preparing ${candidate.messages.length} complete historical messages for compaction.`,
      });
      const result = await this.dependencies.compactor.compact(
        mode,
        model,
        options,
        candidate.summary,
        candidate.messages,
        summaryTokenBudget,
        signal,
        (progress) => {
          const message =
            `Summarizing ${progress.summarizedMessages} messages ` +
            `(batch ${progress.completedBatches}/${progress.totalBatches})…`;
          void this.dependencies.post(view, {
            type: "contextCompaction",
            state: "progress",
            message,
          });
          if (active) {
            this.dependencies.addEvent(
              active,
              "context-compaction",
              message,
              progress,
              active.currentIteration,
            );
            this.dependencies.scheduleInspectorUpdate(active);
          }
        },
      );
      if (signal.aborted) {
        throw new Error("Context compaction was cancelled.");
      }
      if (session !== this.session) {
        throw new Error("The active session changed during context compaction.");
      }
      const lastOffset = candidate.offsets[result.summarizedMessages - 1];
      if (lastOffset === undefined) {
        throw new Error(
          "Context compaction did not complete a historical message.",
        );
      }
      const nextSummary: ContextSummary = {
        text: result.text,
        summarizedMessageCount: lastOffset + 1,
        updatedAt: Date.now(),
        ...(candidate.workspaceUri
          ? { workspaceUri: candidate.workspaceUri }
          : {}),
      };
      const memory = this.session.contextMemory ?? {
        schemaVersion: 1 as const,
        agent: [],
      };
      if (mode === "chat") {
        this.session.contextMemory = { ...memory, chat: nextSummary };
      } else {
        const summaries = memory.agent.filter(
          (summary) => summary.workspaceUri !== candidate.workspaceUri,
        );
        summaries.push(nextSummary);
        this.session.contextMemory = {
          ...memory,
          agent: summaries.slice(-20),
        };
      }
      this.session.updatedAt = Date.now();
      await this.dependencies.save();
      const message =
        `Compacted ${result.summarizedMessages} historical messages into a ` +
        `~${summaryTokenBudget}-token reference summary. The transcript is unchanged.`;
      if (active) {
        this.dependencies.addEvent(
          active,
          "context-compaction",
          message,
          {
            mode,
            summarizedMessages: result.summarizedMessages,
            summaryTokenBudget,
          },
          active.currentIteration,
        );
        this.dependencies.scheduleInspectorUpdate(active);
      } else {
        this.addPersistentContextEvent(message, {
          mode,
          summarizedMessages: result.summarizedMessages,
          summaryTokenBudget,
        });
      }
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "succeeded",
        message,
      });
      await this.dependencies.postState(view);
    } finally {
      this.contextCompactionInProgress = false;
    }
  }

  async clearContextSummary(view: vscode.WebviewView): Promise<void> {
    if (this.dependencies.hasActiveWork()) {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "failed",
        message:
          "Finish or stop active inference and resolve approvals before clearing summaries.",
      });
      return;
    }
    if (this.contextCompactionInProgress) {
      await this.dependencies.post(view, {
        type: "contextCompaction",
        state: "failed",
        message:
          "Wait for context compaction to finish before clearing its summary.",
      });
      return;
    }
    const mode = this.session.preferences.mode;
    const workspaceUri = this.session.workspaceUri;
    const memory = this.session.contextMemory;
    if (memory) {
      if (mode === "chat") {
        delete memory.chat;
      } else {
        memory.agent = memory.agent.filter(
          (summary) => summary.workspaceUri !== workspaceUri,
        );
      }
      if (!memory.chat && memory.agent.length === 0) {
        this.session.contextMemory = undefined;
      }
    }
    this.addPersistentContextEvent(
      mode === "chat"
        ? "Cleared the Chat context summary; original transcript messages remain available."
        : "Cleared the current workspace Agent summary; original transcript messages remain available.",
      { mode, workspaceUri },
    );
    await this.dependencies.save();
    await this.dependencies.post(view, {
      type: "contextCompaction",
      state: "succeeded",
      message:
        "Context summary cleared. The original conversation transcript was not changed.",
    });
    await this.dependencies.postState(view);
  }

  private addPersistentContextEvent(summary: string, details?: unknown): void {
    const status = this.session.executionStatus;

    const phase: ExecutionPhase =
      status === "idle"
        ? "completed"
        : status === "running"
          ? "processing-request"
          : status;

    const inspector: InspectorSnapshot = this.session.lastInspector ?? {
      phase,
      events: [],
    };

    const events = inspector.events;

    inspector.events = [
      ...events,
      {
        id: (events.at(-1)?.id ?? 0) + 1,
        timestamp: new Date().toISOString(),
        type: "context-memory",
        summary,
        ...(details === undefined ? {} : { details }),
      },
    ].slice(-100);

    this.session.lastInspector = inspector;
  }
}
