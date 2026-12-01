import { ChatPayload, ConversationMessage } from "../chat/types";

export interface OllamaModel {
  name: string;
  model: string;
  size: number;
  modified_at: string;
}

export interface OllamaChatChunk {
  message?: {
    role?: unknown;
    content?: unknown;
    thinking?: unknown;
  };
  done?: unknown;
  error?: unknown;
}

interface OllamaModelsResponse {
  models?: unknown;
}

export class OllamaService {
  private readonly baseUrl = "http://127.0.0.1:11434";

  async getModels(signal?: AbortSignal): Promise<OllamaModel[]> {
    const response = await fetch(`${this.baseUrl}/api/tags`, {
      method: "GET",
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      throw new Error(`Ollama returned HTTP ${response.status}.`);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("Ollama returned an invalid /api/tags response.");
    }

    if (!this.isRecord(data) || !Array.isArray(data.models)) {
      throw new Error("Ollama returned an invalid model list.");
    }

    const models: OllamaModel[] = [];
    for (const item of data.models) {
      if (
        this.isRecord(item) &&
        typeof item.name === "string" &&
        item.name.length > 0 &&
        typeof item.model === "string" &&
        typeof item.size === "number" &&
        typeof item.modified_at === "string"
      ) {
        models.push({
          name: item.name,
          model: item.model,
          size: item.size,
          modified_at: item.modified_at,
        });
      }
    }
    return models;
  }

  createChatPayload(
    model: string,
    messages: ConversationMessage[],
    options: {
      numCtx: number;
      temperature?: number;
      numPredict?: number;
      reasoningEffort?: "low" | "medium" | "high";
    },
  ): ChatPayload {
    const inference: ChatPayload["options"] = {
      num_ctx: options.numCtx,
    };
    if (options.temperature !== undefined) {
      inference.temperature = options.temperature;
    }
    if (options.numPredict !== undefined) {
      inference.num_predict = options.numPredict;
    }
    if (options.reasoningEffort !== undefined) {
      inference.think = options.reasoningEffort;
    }

    return {
      model,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      stream: true,
      options: inference,
    };
  }

  async chat(
    payload: ChatPayload,
    signal: AbortSignal,
    onChunk: (content: string, thinking: string) => void,
  ): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal,
        body: JSON.stringify(payload),
      });
    } catch (error) {
      if (signal.aborted) {
        throw new Error("Generation cancelled.");
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error("Ollama did not respond before the request timed out.");
      }
      throw new Error("Unable to connect to Ollama at 127.0.0.1:11434.");
    }

    if (!response.ok) {
      throw new Error(`Ollama returned HTTP ${response.status}.`);
    }
    if (!response.body) {
      throw new Error("Ollama returned an empty streaming response.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        this.processLine(line, onChunk);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      this.processLine(buffer, onChunk);
    }
  }

  private processLine(
    line: string,
    onChunk: (content: string, thinking: string) => void,
  ): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(trimmed);
    } catch {
      throw new Error("Ollama returned malformed streaming JSON.");
    }
    if (!this.isRecord(data)) {
      throw new Error("Ollama returned an invalid chat response.");
    }
    if (typeof data.error === "string" && data.error.length > 0) {
      throw new Error(data.error);
    }
    if (!this.isRecord(data.message)) {
      if (data.done === true) {
        return;
      }
      throw new Error("Ollama returned an invalid chat message.");
    }
    const content =
      typeof data.message.content === "string" ? data.message.content : "";
    const thinking =
      typeof data.message.thinking === "string" ? data.message.thinking : "";
    if (content || thinking) {
      onChunk(content, thinking);
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
  }
}
