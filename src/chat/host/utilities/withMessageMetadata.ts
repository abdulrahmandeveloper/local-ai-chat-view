import { randomBytes } from "node:crypto";
import type { AgentMessage } from "../../../agent/types/agent.types";
import type { ConversationMessage } from "../../shared/types/message.types";

export function withMessageMetadata<T extends ConversationMessage | AgentMessage>(
  message: T,
): T {
  return {
    ...message,
    id: randomBytes(12).toString("hex"),
    timestamp: Date.now(),
  };
}
