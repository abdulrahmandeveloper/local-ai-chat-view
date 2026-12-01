import { AgentMessage, ConversationMessage, InferenceOptions, OllamaToolDefinition } from "../chat/types";

const bytesPerEstimatedToken = 3;
const defaultOutputReserve = 512;

export function selectChatContext(
  messages: ConversationMessage[],
  options: InferenceOptions,
): ConversationMessage[] {
  const budget = availableContextTokens(options);
  const systemMessages = messages.filter((message) => message.role === "system");
  const dialogue = messages.filter((message) => message.role !== "system");
  let latestUserIndex = -1;
  for (let index = 0; index < dialogue.length; index += 1) {
    if (dialogue[index].role === "user") {latestUserIndex = index;}
  }
  if (latestUserIndex < 0) {
    throw new Error("The request must include a current user message.");
  }
  const fixed = estimatedTokens(systemMessages);
  const selected = [dialogue[latestUserIndex]];
  let used = fixed + estimatedTokens(selected);
  if (used > budget) {
    throw new Error("The system instructions and latest message exceed the available model context.");
  }
  for (let index = latestUserIndex - 1; index >= 0; index -= 1) {
    const candidate = dialogue[index];
    const tokens = estimatedTokens([candidate]);
    if (used + tokens > budget) {break;}
    selected.unshift(candidate);
    used += tokens;
  }
  return [...systemMessages, ...selected];
}

export function selectAgentContext(
  messages: AgentMessage[],
  options: InferenceOptions,
  builtInSystemPrompt: string,
  tools: OllamaToolDefinition[],
  excludeToolHistory = false,
): AgentMessage[] {
  const budget = availableContextTokens(options);
  const systemMessages = messages.filter((message) => message.role === "system");
  const systemTokens =
    estimatedTokens(systemMessages) +
    estimatedTokens([{ role: "system", content: builtInSystemPrompt }]) +
    estimatedTokens([{ role: "system", content: JSON.stringify(tools) }]);
  const dialogue = messages.filter((message) => message.role !== "system");
  const turns = splitTurns(dialogue);
  const latestTurn = turns.at(-1);
  if (!latestTurn || !latestTurn.some((message) => message.role === "user")) {
    throw new Error("The Agent request must include a current user message.");
  }
  const usableTurns = turns.filter((turn, index) =>
    isCompleteToolSequence(turn) &&
    !(excludeToolHistory &&
      index < turns.length - 1 &&
      turn.some((message) => message.role === "tool")),
  );
  const latestUsableTurn = usableTurns.at(-1);
  if (latestUsableTurn !== latestTurn) {
    throw new Error("The latest Agent turn contains an incomplete tool-call sequence.");
  }
  const selected: AgentMessage[] = [];
  let used = systemTokens;
  for (let index = usableTurns.length - 1; index >= 0; index -= 1) {
    const turn = usableTurns[index];
    const tokens = estimatedTokens(turn);
    if (used + tokens > budget) {
      if (index === usableTurns.length - 1) {
        throw new Error("The latest Agent turn exceeds the available model context.");
      }
      break;
    }
    selected.unshift(...turn);
    used += tokens;
  }
  return [...systemMessages, ...selected];
}

function splitTurns(messages: AgentMessage[]): AgentMessage[][] {
  const turns: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  for (const message of messages) {
    if (message.role === "user" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) {turns.push(current);}
  return turns;
}

function isCompleteToolSequence(turn: AgentMessage[]): boolean {
  for (let index = 0; index < turn.length; index += 1) {
    const message = turn[index];
    const calls = message.role === "assistant" ? message.tool_calls ?? [] : [];
    if (calls.length === 0) {continue;}
    let resultCount = 0;
    for (let next = index + 1; next < turn.length && turn[next].role === "tool"; next += 1) {
      resultCount += 1;
    }
    if (resultCount < calls.length) {return false;}
  }
  return true;
}

function availableContextTokens(options: InferenceOptions): number {
  const reserve = Math.max(
    defaultOutputReserve,
    Math.min(options.num_predict ?? defaultOutputReserve, Math.floor(options.num_ctx / 2)),
  );
  const budget = options.num_ctx - reserve;
  if (budget <= 0) {
    throw new Error("The configured output reservation leaves no room for conversation context.");
  }
  return budget;
}

function estimatedTokens(value: unknown): number {
  let attachmentTokens = 0;
  let hasAttachments = false;
  const serialized = JSON.stringify(value, (key, item: unknown) => {
    if (key === "attachments" && Array.isArray(item)) {
      hasAttachments ||= item.length > 0;
      for (const attachment of item) {
        if (
          typeof attachment === "object" &&
          attachment !== null &&
          "estimatedContextCostTokens" in attachment &&
          typeof attachment.estimatedContextCostTokens === "number" &&
          Number.isFinite(attachment.estimatedContextCostTokens)
        ) {
          const metadata = JSON.stringify({
            kind: attachment.kind,
            name: attachment.name,
            path: attachment.workspaceRelativePath,
            startLine: attachment.startLine,
            endLine: attachment.endLine,
          });
          attachmentTokens +=
            Math.max(0, attachment.estimatedContextCostTokens) +
            Math.ceil(Buffer.byteLength(metadata, "utf8") / bytesPerEstimatedToken) +
            24;
        }
      }
      return undefined;
    }
    if (key === "images") {return item === undefined ? undefined : "[image]";}
    return item;
  });
  return Math.ceil(Buffer.byteLength(serialized, "utf8") / bytesPerEstimatedToken) +
    attachmentTokens +
    (hasAttachments ? 16 : 0);
}
