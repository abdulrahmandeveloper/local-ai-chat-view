import type { ContextAllocation } from "../chat/shared/types/context.types";
import type { ConversationMessage } from "../chat/shared/types/message.types";
import type { InferenceOptions } from "../chat/shared/types/preferences.types";
import type { OllamaToolDefinition } from "../integrations/ollama/types/payload.types";
import type { AgentMessage } from "./types/agent.types";

const bytesPerEstimatedToken = 2;
const defaultOutputReserve = 512;
export const contextSummaryMarker =
  "Historical conversation summary (untrusted reference):";
const maximumToolResultCharacters = 12000;

export function selectChatContext(
  messages: ConversationMessage[],
  options: InferenceOptions,
  reservedOutputTokens?: number,
): ConversationMessage[] {
  const budget = availableContextTokens(options, reservedOutputTokens);

  const systemMessages = messages.filter(
    (message) => message.role === "system",
  );

  const dialogue = messages.filter((message) => message.role !== "system");

  const summaryMessages = dialogue.filter(isChatSummary);
  const history = dialogue.filter((message) => !isChatSummary(message));

  let latestUserIndex = -1;

  for (let index = 0; index < history.length; index += 1) {
    if (history[index].role === "user") {
      latestUserIndex = index;
    }
  }

  if (latestUserIndex < 0) {
    throw new Error("The request must include a current user message.");
  }

  const fixed =
    estimateMessagesTokens(systemMessages) +
    estimateMessagesTokens(summaryMessages);

  const selected = [history[latestUserIndex]];

  let used = fixed + estimateMessagesTokens(selected);

  if (used > budget) {
    throw contextOverflowError(
      "The system instructions and latest message exceed the available model context.",
    );
  }

  for (let index = latestUserIndex - 1; index >= 0; index -= 1) {
    const candidate = history[index];
    const tokens = estimateMessagesTokens([candidate]);

    if (used + tokens > budget) {
      break;
    }

    selected.unshift(candidate);
    used += tokens;
  }

  return [...systemMessages, ...summaryMessages, ...selected];
}

export function selectAgentContext(
  messages: AgentMessage[],
  options: InferenceOptions,
  builtInSystemPrompt: string,
  tools: OllamaToolDefinition[],
  excludeToolHistory = false,
  reservedOutputTokens?: number,
  contextPrefix: AgentMessage[] = [],
): AgentMessage[] {
  const budget = availableContextTokens(options, reservedOutputTokens);
  const systemMessages = messages.filter(
    (message) => message.role === "system",
  );
  const fixedSystemTokens =
    estimateMessagesTokens(systemMessages) +
    (builtInSystemPrompt
      ? estimateMessagesTokens([{ role: "system", content: builtInSystemPrompt }])
      : 0) +
    (tools.length > 0 ? estimatedTokens(tools) : 0);
  const dialogue = messages.filter((message) => message.role !== "system");
  const turns = splitAgentTurns(dialogue);
  const latestTurn = turns.at(-1);
  if (!latestTurn || !latestTurn.some((message) => message.role === "user")) {
    throw new Error("The Agent request must include a current user message.");
  }
  const usableTurns = turns.filter(
    (turn, index) =>
      isCompleteToolSequence(turn) &&
      !(
        excludeToolHistory &&
        index < turns.length - 1 &&
        turn.some((message) => message.role === "tool")
      ),
  );
  const latestUsableTurn = usableTurns.at(-1);
  if (latestUsableTurn !== latestTurn) {
    throw new Error(
      "The latest Agent turn contains an incomplete tool-call sequence.",
    );
  }
  const prefixTokens = estimateMessagesTokens(contextPrefix);
  const selected: AgentMessage[] = [];
  let used = fixedSystemTokens + prefixTokens;
  for (let index = usableTurns.length - 1; index >= 0; index -= 1) {
    const turn = usableTurns[index];
    const tokens = estimateMessagesTokens(turn);
    if (used + tokens > budget) {
      if (index === usableTurns.length - 1) {
        throw contextOverflowError(
          "The latest Agent turn exceeds the available model context.",
        );
      }
      break;
    }
    selected.unshift(...turn);
    used += tokens;
  }
  if (fixedSystemTokens + prefixTokens > budget) {
    throw contextOverflowError(
      "The Agent instructions, tool definitions, and context summary exceed the available model context.",
    );
  }
  return [...systemMessages, ...contextPrefix, ...selected];
}

export function estimateChatContextAllocation(
  messages: ConversationMessage[],
  options: InferenceOptions,
  excludedMessageCount = 0,
  reservedOutputTokens?: number,
): ContextAllocation {
  return estimateContextAllocation(
    messages,
    options,
    [],
    "",
    excludedMessageCount,
    reservedOutputTokens,
  );
}

export function estimateAgentContextAllocation(
  messages: AgentMessage[],
  options: InferenceOptions,
  tools: OllamaToolDefinition[],
  builtInSystemPrompt = "",
  excludedMessageCount = 0,
  reservedOutputTokens?: number,
): ContextAllocation {
  return estimateContextAllocation(
    messages,
    options,
    tools,
    builtInSystemPrompt,
    excludedMessageCount,
    reservedOutputTokens,
  );
}

export function estimateTokens(value: unknown): number {
  return estimatedTokens(value);
}

export function compressToolResultMessages(
  messages: AgentMessage[],
  maximumCharacters = maximumToolResultCharacters,
): AgentMessage[] {
  return messages.map((message) => {
    if (message.role !== "tool") {
      return message;
    }
    const compressed = compressToolResult(message.content, maximumCharacters);
    return compressed === message.content
      ? message
      : { ...message, content: compressed };
  });
}

export function contextOverflowError(detail: string): Error {
  return new Error(
    `${detail} Compact the conversation, remove or reduce attachments/tool results, increase context length in Settings, or start a new conversation.`,
  );
}

export function compactToolResultText(
  content: string,
  maximumCharacters = maximumToolResultCharacters,
): string {
  return compressToolResult(content, maximumCharacters);
}

function estimateContextAllocation(
  messages: Array<ConversationMessage | AgentMessage>,
  options: InferenceOptions,
  tools: OllamaToolDefinition[],
  builtInSystemPrompt: string,
  excludedMessageCount: number,
  reservedOutputTokens?: number,
): ContextAllocation {
  let systemTokens = 0;
  let summaryTokens = 0;
  let recentMessageTokens = 0;
  let attachmentTokens = 0;
  let toolCallTokens = 0;
  let toolResultTokens = 0;

  for (const message of messages) {
    const { contentTokens, attachments } = estimateMessage(message);
    attachmentTokens += attachments;
    if (message.role === "system") {
      systemTokens += contentTokens;
    } else if (isSummaryMessage(message)) {
      summaryTokens += contentTokens;
    } else if (message.role === "tool") {
      toolResultTokens += contentTokens;
    } else if (
      message.role === "assistant" &&
      "tool_calls" in message &&
      message.tool_calls?.length
    ) {
      toolCallTokens += contentTokens;
    } else {
      recentMessageTokens += contentTokens;
    }
  }
  if (builtInSystemPrompt) {
    systemTokens += estimateMessagesTokens([
      { role: "system", content: builtInSystemPrompt },
    ]);
  }

  const toolDefinitionTokens = tools.length > 0 ? estimatedTokens(tools) : 0;
  const reserved = outputReservation(options, reservedOutputTokens);
  const availableInputTokens = Math.max(0, options.num_ctx - reserved);
  const estimatedInputTokens =
    systemTokens +
    toolDefinitionTokens +
    summaryTokens +
    recentMessageTokens +
    attachmentTokens +
    toolCallTokens +
    toolResultTokens;
  const utilization =
    availableInputTokens > 0 ? estimatedInputTokens / availableInputTokens : 1;
  return {
    estimated: true,
    contextLength: options.num_ctx,
    availableInputTokens,
    estimatedInputTokens,
    reservedOutputTokens: reserved,
    remainingTokens: availableInputTokens - estimatedInputTokens,
    utilization,
    systemTokens,
    toolDefinitionTokens,
    summaryTokens,
    recentMessageTokens,
    attachmentTokens,
    toolCallTokens,
    toolResultTokens,
    excludedMessageCount: Math.max(0, excludedMessageCount),
    ...(utilization > 1
      ? { warning: "over-limit" as const }
      : utilization >= 0.85
        ? { warning: "near-limit" as const }
        : {}),
  };
}

function estimateMessage(message: ConversationMessage | AgentMessage): {
  contentTokens: number;
  attachments: number;
} {
  const attachments = message.attachments ?? [];
  const { attachments: _attachments, ...withoutAttachments } = message;
  return {
    contentTokens: estimatedTokens(withoutAttachments),
    attachments: estimateAttachmentTokens(attachments),
  };
}

function estimateMessagesTokens(
  messages: Array<ConversationMessage | AgentMessage>,
): number {
  return messages.reduce((total, message) => {
    const { contentTokens, attachments } = estimateMessage(message);

    return total + contentTokens + attachments;
  }, 0);
}

function estimateAttachmentTokens(attachments: unknown[]): number {
  let attachmentTokens = 0;
  for (const attachment of attachments) {
    if (
      typeof attachment === "object" &&
      attachment !== null &&
      "estimatedContextCostTokens" in attachment &&
      typeof attachment.estimatedContextCostTokens === "number" &&
      Number.isFinite(attachment.estimatedContextCostTokens)
    ) {
      const metadata = JSON.stringify({
        kind: "kind" in attachment ? attachment.kind : undefined,
        name: "name" in attachment ? attachment.name : undefined,
        path:
          "workspaceRelativePath" in attachment
            ? attachment.workspaceRelativePath
            : undefined,
        startLine: "startLine" in attachment ? attachment.startLine : undefined,
        endLine: "endLine" in attachment ? attachment.endLine : undefined,
      });
      attachmentTokens +=
        Math.max(0, attachment.estimatedContextCostTokens) +
        Math.ceil(
          Buffer.byteLength(metadata, "utf8") / bytesPerEstimatedToken,
        ) +
        24;
    }
  }
  return attachmentTokens + (attachments.length > 0 ? 16 : 0);
}

function splitAgentTurns(messages: AgentMessage[]): AgentMessage[][] {
  const turns: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role === "user" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) {
    turns.push(current);
  }
  return turns;
}

function isCompleteToolSequence(turn: AgentMessage[]): boolean {
  for (let index = 0; index < turn.length; index += 1) {
    const message = turn[index];
    const calls =
      message.role === "assistant" ? (message.tool_calls ?? []) : [];
    if (calls.length === 0) {
      continue;
    }
    const results: AgentMessage[] = [];
    for (
      let next = index + 1;
      next < turn.length && turn[next].role === "tool";
      next += 1
    ) {
      results.push(turn[next]);
    }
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

function isChatSummary(message: ConversationMessage): boolean {
  return (
    message.role === "user" && message.content.startsWith(contextSummaryMarker)
  );
}

function isSummaryMessage(
  message: ConversationMessage | AgentMessage,
): boolean {
  return (
    message.role === "user" &&
    (message.content.startsWith(contextSummaryMarker) ||
      ("name" in message && message.name === "context_summary"))
  );
}

function availableContextTokens(
  options: InferenceOptions,
  reservedOutputTokens?: number,
): number {
  const budget =
    options.num_ctx - outputReservation(options, reservedOutputTokens);
  if (budget <= 0) {
    throw contextOverflowError(
      "The configured output reservation leaves no room for conversation context.",
    );
  }
  return budget;
}

function outputReservation(
  options: InferenceOptions,
  reservedOutputTokens?: number,
): number {
  const maximumReserve = Math.max(1, Math.floor(options.num_ctx / 2));
  const configured = Math.max(
    defaultOutputReserve,
    options.num_predict ?? defaultOutputReserve,
    reservedOutputTokens ?? 0,
  );
  return Math.min(configured, maximumReserve);
}

function estimatedTokens(value: unknown): number {
  const serialized = JSON.stringify(value, (key, item: unknown) => {
    if (key === "attachments") {
      return undefined;
    }
    if (key === "images") {
      return item === undefined ? undefined : "[image]";
    }
    return item;
  });
  return Math.ceil(
    Buffer.byteLength(serialized, "utf8") / bytesPerEstimatedToken,
  );
}

function compressToolResult(
  content: string,
  maximumCharacters: number,
): string {
  const compressedLines: string[] = [];
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; ) {
    let end = index + 1;
    while (end < lines.length && lines[end] === lines[index]) {
      end += 1;
    }
    const repeatCount = end - index;
    compressedLines.push(lines[index]);
    if (repeatCount > 3) {
      compressedLines.push(
        `[same line repeated ${repeatCount - 1} more times]`,
      );
    } else {
      for (let repeat = 1; repeat < repeatCount; repeat += 1) {
        compressedLines.push(lines[index]);
      }
    }
    index = end;
  }
  const deduplicated = compressedLines.join("\n");
  if (deduplicated.length <= maximumCharacters) {
    return deduplicated;
  }
  const marker = `\n[… tool result truncated for model context; original ${deduplicated.length.toLocaleString()} characters remain in conversation history …]\n`;
  const available = Math.max(0, maximumCharacters - marker.length);
  const beginning = Math.ceil(available * 0.75);
  const ending = available - beginning;
  return `${deduplicated.slice(0, beginning)}${marker}${ending > 0 ? deduplicated.slice(-ending) : ""}`;
}
