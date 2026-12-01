import type { AgentMessage } from "../../../agent/types/agent.types";
import type { InferenceOptions } from "../../../chat/shared/types/preferences.types";

export interface ChatPayload {
  model: string;
  messages: OllamaChatMessage[];
  stream: true;
  options: InferenceOptions;
}

export interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: string[];
}

export interface OllamaAgentPayload {
  model: string;
  messages: OllamaAgentMessage[];
  stream: true;
  options: InferenceOptions;
  tools: OllamaToolDefinition[];
}

export interface OllamaAgentMessage extends AgentMessage {
  images?: string[];
}

export interface OllamaToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<
        string,
        { type: "string"; description: string }
      >;
      required: string[];
      additionalProperties: false;
    };
  };
}
