import type { AgentMessage, ToolCall } from "../agent/types/agent.types";
import type { ModelCapabilities } from "../attachments/types/attachment.types";
import type {
  ChatPayload,
  OllamaAgentPayload,
  OllamaChatMessage,
} from "../integrations/ollama/types/payload.types";

export interface OllamaModel {
  name: string;
  model: string;
  size: number;
  modified_at: string;
}

export interface OllamaRunningModel {
  name: string;
  size: number;
  sizeVram?: number;
}

export interface OllamaInferenceStats {
  totalDurationNs?: number;
  loadDurationNs?: number;
  promptEvalCount?: number;
  promptEvalDurationNs?: number;
  evalCount?: number;
  evalDurationNs?: number;
}

export interface OllamaChatChunk {
  message?: {
    role?: unknown;
    content?: unknown;
    thinking?: unknown;
    tool_calls?: unknown;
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
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000);
    const response = await fetch(`${this.baseUrl}/api/tags`, {
      method: "GET",
      redirect: "error",
      signal: requestSignal,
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

  async getRunningModels(signal?: AbortSignal): Promise<OllamaRunningModel[]> {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(3000)])
      : AbortSignal.timeout(3000);
    const response = await fetch(`${this.baseUrl}/api/ps`, {
      method: "GET",
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) {
      throw new Error(`Ollama returned HTTP ${response.status} for /api/ps.`);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("Ollama returned an invalid /api/ps response.");
    }
    if (!this.isRecord(data) || !Array.isArray(data.models)) {
      throw new Error("Ollama returned an invalid running model list.");
    }
    return data.models.flatMap((item): OllamaRunningModel[] => {
      if (
        !this.isRecord(item) ||
        typeof item.name !== "string" ||
        typeof item.size !== "number" ||
        !Number.isFinite(item.size)
      ) {
        return [];
      }
      return [{
        name: item.name,
        size: item.size,
        ...(typeof item.size_vram === "number" && Number.isFinite(item.size_vram)
          ? { sizeVram: item.size_vram }
          : {}),
      }];
    });
  }

  createChatPayload(
    model: string,
    messages: OllamaChatMessage[],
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
      messages,
      stream: true,
      options: inference,
    };
  }

  async getModelCapabilities(
    model: string,
    signal?: AbortSignal,
  ): Promise<ModelCapabilities> {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000);
    const response = await fetch(`${this.baseUrl}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: requestSignal,
      body: JSON.stringify({ name: model }),
    });
    if (!response.ok) {
      throw new Error(`Ollama returned HTTP ${response.status} for /api/show.`);
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Ollama returned an invalid /api/show response.");
    }
    if (!this.isRecord(value)) {
      throw new Error("Ollama returned an invalid model details response.");
    }
    if (!Array.isArray(value.capabilities)) {
      return { status: "unknown" };
    }
    const capabilities = new Set(
      value.capabilities.filter((item): item is string => typeof item === "string"),
    );
    return {
      status: "known",
      completion: capabilities.has("completion"),
      vision: capabilities.has("vision"),
      toolCalling: capabilities.has("tools"),
      thinking: capabilities.has("thinking"),
      embeddings: capabilities.has("embedding"),
    };
  }

  async chat(
    payload: ChatPayload | OllamaAgentPayload,
    signal: AbortSignal,
    onChunk: (content: string, thinking: string) => void,
    onObservation?: (rawChunk: string, stats?: OllamaInferenceStats) => void,
  ): Promise<AgentMessage> {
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
    let content = "";
    let thinking = "";
    let responseBytes = 0;
    const toolCalls = new Map<number, ToolCall>();
    let sawDone = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      responseBytes += value.byteLength;
      if (responseBytes > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("Ollama response exceeded the 2 MiB limit.");
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const chunk = this.processLine(line);
        if (!chunk) {continue;}
        if (chunk.done) {sawDone = true;}
        onObservation?.(line, chunk.stats);
        content += chunk.content;
        thinking += chunk.thinking;
        for (const [index, call] of chunk.toolCalls) {
          toolCalls.set(index, this.mergeToolCall(toolCalls.get(index), call));
        }
        if (chunk.content || chunk.thinking) {
          onChunk(chunk.content, chunk.thinking);
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const chunk = this.processLine(buffer);
      if (chunk) {
        if (chunk.done) {sawDone = true;}
        onObservation?.(buffer, chunk.stats);
        content += chunk.content;
        thinking += chunk.thinking;
        for (const [index, call] of chunk.toolCalls) {
          toolCalls.set(index, this.mergeToolCall(toolCalls.get(index), call));
        }
        if (chunk.content || chunk.thinking) {
          onChunk(chunk.content, chunk.thinking);
        }
      }
    }
    if (!sawDone) {
      throw new Error("Ollama ended the response before the stream completed.");
    }
    return {
      role: "assistant",
      content,
      ...(thinking ? { thinking } : {}),
      ...(toolCalls.size > 0
        ? { tool_calls: [...toolCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call) }
        : {}),
    };
  }

  private processLine(line: string): {
    content: string;
    thinking: string;
    done: boolean;
    toolCalls: Array<[number, ToolCall]>;
    stats?: OllamaInferenceStats;
  } | undefined {
    const trimmed = line.trim();
    if (!trimmed) {
      return undefined;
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
    const done = data.done === true;
    const stats = this.inferenceStats(data);
    if (!this.isRecord(data.message)) {
      if (done) {
        return { content: "", thinking: "", done, toolCalls: [], stats };
      }
      throw new Error("Ollama returned an invalid chat message.");
    }
    if (
      data.message.role !== undefined &&
      data.message.role !== "assistant"
    ) {
      throw new Error("Ollama returned a message with an invalid role.");
    }
    const content =
      typeof data.message.content === "string" ? data.message.content : "";
    const thinking =
      typeof data.message.thinking === "string" ? data.message.thinking : "";
    const toolCalls = this.parseToolCalls(data.message.tool_calls);
    return { content, thinking, done, toolCalls, stats };
  }

  private inferenceStats(value: Record<string, unknown>): OllamaInferenceStats | undefined {
    const stats: OllamaInferenceStats = {};
    const fields: Array<[keyof OllamaInferenceStats, string]> = [
      ["totalDurationNs", "total_duration"],
      ["loadDurationNs", "load_duration"],
      ["promptEvalCount", "prompt_eval_count"],
      ["promptEvalDurationNs", "prompt_eval_duration"],
      ["evalCount", "eval_count"],
      ["evalDurationNs", "eval_duration"],
    ];
    for (const [target, source] of fields) {
      const item = value[source];
      if (typeof item === "number" && Number.isFinite(item) && item >= 0) {
        stats[target] = item;
      }
    }
    return Object.keys(stats).length > 0 ? stats : undefined;
  }

  private parseToolCalls(value: unknown): Array<[number, ToolCall]> {
    if (value === undefined) {
      return [];
    }
    if (!Array.isArray(value)) {
      throw new Error("Ollama returned malformed tool calls.");
    }
    if (value.length > 8) {
      throw new Error("Ollama requested more than 8 tools in one response.");
    }
    return value.map((item, index) => {
      if (!this.isRecord(item) || !this.isRecord(item.function)) {
        throw new Error("Ollama returned a malformed tool call.");
      }
      const name = item.function.name;
      const args = item.function.arguments;
      if (typeof name !== "string" || name.length === 0 || !this.isRecord(args)) {
        throw new Error("Ollama returned invalid tool call arguments.");
      }
      if (item.type !== undefined && item.type !== "function") {
        throw new Error("Ollama returned an unsupported tool call type.");
      }
      if (item.id !== undefined && typeof item.id !== "string") {
        throw new Error("Ollama returned an invalid tool call identifier.");
      }
      return [
        index,
        {
          ...(typeof item.id === "string" ? { id: item.id } : {}),
          ...(item.type === "function" ? { type: item.type } : {}),
          function: { name, arguments: args },
        },
      ];
    });
  }

  private mergeToolCall(previous: ToolCall | undefined, next: ToolCall): ToolCall {
    if (!previous) {return next;}
    if (previous.function.name !== next.function.name) {
      throw new Error("Ollama streamed inconsistent tool call names.");
    }
    return {
      function: {
        name: next.function.name,
        arguments: {
          ...previous.function.arguments,
          ...next.function.arguments,
        },
      },
      ...(next.id || previous.id ? { id: next.id ?? previous.id } : {}),
      ...(next.type || previous.type ? { type: next.type ?? previous.type } : {}),
    };
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
  }
}
