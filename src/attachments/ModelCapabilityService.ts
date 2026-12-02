import type { ModelCapabilities } from "./types/attachment.types";
import { OllamaModel, OllamaService } from "../integrations/ollama/OllamaService";

interface CachedCapability {
  identity: string;
  value?: ModelCapabilities;
  pending?: Promise<ModelCapabilities>;
}

export class ModelCapabilityService {
  private readonly cache = new Map<string, CachedCapability>();

  constructor(private readonly ollama: OllamaService) {}

  updateModels(models: OllamaModel[]): void {
    const identities = new Map(
      models.map((model) => [
        model.name,
        `${model.size}:${model.modified_at}`,
      ]),
    );
    for (const [name, cached] of this.cache) {
      if (identities.get(name) !== cached.identity) {
        this.cache.delete(name);
      }
    }
  }

  async get(
    model: OllamaModel,
    signal?: AbortSignal,
  ): Promise<ModelCapabilities> {
    const identity = `${model.size}:${model.modified_at}`;
    let cached = this.cache.get(model.name);
    if (!cached || cached.identity !== identity) {
      cached = { identity };
      this.cache.set(model.name, cached);
    }
    if (cached.value) {return cached.value;}
    if (!cached.pending) {
      cached.pending = this.ollama.getModelCapabilities(model.name, signal)
        .then((value) => {
          cached!.value = value;
          cached!.pending = undefined;
          return value;
        })
        .catch((error: unknown) => {
          cached!.pending = undefined;
          throw error;
        });
    }
    return cached.pending;
  }

  getCached(model: OllamaModel): ModelCapabilities {
    const identity = `${model.size}:${model.modified_at}`;
    const cached = this.cache.get(model.name);
    return cached?.identity === identity && cached.value
      ? cached.value
      : { status: "unknown" };
  }

  invalidate(): void {
    this.cache.clear();
  }
}
