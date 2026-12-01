export interface ConversationMessage {
  role: "system" | "user" | "assistant";
  content: string;
  thinking?: string;
}

export interface InferenceOptions {
  num_ctx: number;
  temperature?: number;
  num_predict?: number;
  think?: "low" | "medium" | "high";
}

export interface ChatPayload {
  model: string;
  messages: ConversationMessage[];
  stream: true;
  options: InferenceOptions;
}

export type WebviewRequest =
  | { type: "getModels" }
  | { type: "chat"; requestId: string; payload: ChatPayload }
  | { type: "cancel"; requestId: string }
  | { type: "newConversation" };

export type ChatStatus =
  | "connecting"
  | "disconnected"
  | "ready"
  | "generating"
  | "error";

export type ExtensionResponse =
  | { type: "status"; status: ChatStatus; message?: string }
  | { type: "models"; models: Array<{ name: string; size: number; modifiedAt: string }> }
  | { type: "chatChunk"; requestId: string; content: string; thinking: string }
  | { type: "chatDone"; requestId: string }
  | { type: "chatError"; requestId: string; message: string }
  | { type: "chatCancelled"; requestId: string }
  | { type: "requestInspector"; requestId: string; payload: ChatPayload };
