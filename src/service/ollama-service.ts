export interface OllamaModel {
  name: string;
  model: string;
  size: number;
  modified_at: string;
}

interface OllamaModelsResponse {
  models: OllamaModel[];
}

export class OllamaService {
  private readonly baseUrl = "http://127.0.0.1:11434";

  async getModels(): Promise<OllamaModel[]> {
    const response = await fetch(`${this.baseUrl}/api/tags`, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      throw new Error(`Ollama API error: ${response.status}`);
    }

    const data = (await response.json()) as OllamaModelsResponse;

    return data.models;
  }
}
