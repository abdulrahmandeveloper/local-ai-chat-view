import type { AttachmentReference } from "../../attachments/types/attachment.types";
import type { ExecutionPhase } from "../../chat/shared/types/execution.types";

export interface ToolCall {
  id?: string;
  type?: "function";
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  attachments?: AttachmentReference[];
  thinking?: string;
  tool_calls?: ToolCall[];
  name?: string;
  id?: string;
  timestamp?: number;
  model?: string;
  workspaceUri?: string;
  executionStatus?: ExecutionPhase;
}

export interface AgentToolStatus {
  requestId: string;
  iteration: number;
  toolName: string;
  targetPath: string;
  operation: string;
}

export interface PendingToolApproval extends AgentToolStatus {
  approvalId: string;
  diff: string;
}
