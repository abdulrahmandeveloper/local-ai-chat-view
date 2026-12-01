import type { AttachmentReference } from "../../../attachments/types/attachment.types";
import type { ExecutionPhase } from "./execution.types";

export interface ConversationMessage {
  role: "system" | "user" | "assistant";
  content: string;
  attachments?: AttachmentReference[];
  thinking?: string;
  id?: string;
  timestamp?: number;
  model?: string;
  executionStatus?: ExecutionPhase;
}
