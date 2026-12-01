import type { ContextAllocation, ContextSummary } from "../../shared/types/context.types";
import type { InspectorPayload, InspectorSnapshot } from "../../shared/types/inspector.types";
import type { ExtensionResponse } from "../../shared/protocol/types/response.types";
import { formatBytes, formatDuration } from "../utilities/formatMetrics";

type CompactionState = Extract<ExtensionResponse, { type: "contextCompaction" }>["state"];

interface InspectorActions {
  onClose(): void;
  onCompact(): void;
  onClearSummary(): void;
}

export function mountInspectorPanel(root: HTMLDetailsElement, actions: InspectorActions) {
  function required<T extends HTMLElement>(id: string): T {
    const element = root.querySelector<T>(`#${id}`);
    if (!element) {
      throw new Error(`Missing inspector element: ${id}`);
    }
    return element;
  }

  const inspectorContent = required("inspector-content");
  const inspectorMetrics = required("inspector-metrics");
  const inspectorTimeline = required("inspector-timeline");
  const allocationElement = required("context-allocation");
  const memoryStatus = required("context-memory-status");
  const summaryDetails = required("context-summary-details");
  const summaryText = required("context-summary-text");
  const compact = required<HTMLButtonElement>("compact-context-button");
  const clear = required<HTMLButtonElement>("clear-context-summary-button");
  const close = required<HTMLButtonElement>("inspector-close");
  let contextBlocked = true;
  let compactionRunning = false;
  let summaryAvailable = false;

  function updateControls(): void {
    compact.disabled = contextBlocked || compactionRunning;
    clear.disabled = compact.disabled || !summaryAvailable;
  }

  const onCompact = () => {
    if (!compact.disabled) {
      actions.onCompact();
    }
  };
  const onClear = () => {
    if (!clear.disabled) {
      actions.onClearSummary();
    }
  };
  close.addEventListener("click", actions.onClose);
  compact.addEventListener("click", onCompact);
  clear.addEventListener("click", onClear);
  updateControls();

  function renderAllocation(allocation?: ContextAllocation): void {
    if (!allocation) {
      allocationElement.textContent = "No context allocation yet.";
      return;
    }
    allocationElement.textContent = [
      `Estimated input: ${allocation.estimatedInputTokens} / ${allocation.availableInputTokens} tokens`,
      `Utilization: ${(allocation.utilization * 100).toFixed(1)}%`,
      `Remaining input: ${allocation.remainingTokens} tokens`,
      `Reserved output: ${allocation.reservedOutputTokens} tokens`,
      `Excluded messages: ${allocation.excludedMessageCount}`,
    ].join("\n");
  }

  function renderInspector(inspector: InspectorSnapshot): void {
    const { events } = inspector;
    if (inspector.request) {
      inspectorContent.textContent = JSON.stringify(inspector.request, null, 2);
    }
    const metrics = inspector.metrics;
    if (metrics) {
      const estimatedIsFinal =
        inspector.phase === "completed" ||
        inspector.phase === "cancelled" ||
        inspector.phase === "failed";
      const tokenLabel = metrics.generatedTokensEstimated
        ? estimatedIsFinal
          ? "Generated tokens (estimated; final stats unavailable)"
          : "Generated tokens (estimated live)"
        : "Generated tokens (final)";
      const speedLabel = metrics.generatedTokensEstimated
        ? estimatedIsFinal
          ? "Generation speed (estimated; final stats unavailable)"
          : "Generation speed (estimated live)"
        : "Generation speed (final)";
      const rows = [
        `State: ${inspector.phase}`,
        `Selected model: ${metrics.model || "Unavailable"}`,
        `Model size: ${formatBytes(metrics.modelSizeBytes)}`,
        `Loaded model size: ${formatBytes(metrics.loadedModelSizeBytes)}`,
        `CPU/GPU placement: ${metrics.modelPlacement ?? "Unavailable"}`,
        `Allocated context length: ${metrics.contextLength || "Unavailable"}`,
        `Elapsed request duration: ${formatDuration(metrics.elapsedMs)}`,
        `Ollama total inference duration: ${formatDuration(metrics.totalInferenceMs)}`,
        `${tokenLabel}: ${metrics.generatedTokens ?? "Unavailable"}`,
        `${speedLabel}: ${
          metrics.generationTokensPerSecond === undefined
            ? "Unavailable"
            : `${metrics.generationTokensPerSecond.toFixed(2)} tokens/s`
        }`,
        `Prompt evaluation duration: ${formatDuration(metrics.promptEvaluationMs)}`,
        `Prompt evaluation speed: ${
          metrics.promptTokensPerSecond === undefined
            ? "Unavailable"
            : `${metrics.promptTokensPerSecond.toFixed(2)} tokens/s`
        }`,
        `Model loading duration: ${formatDuration(metrics.modelLoadMs)}`,
        `Agent iterations: ${metrics.iterations}`,
        `Executed tools: ${metrics.executedTools}`,
        `Context utilization: ${
          metrics.contextUtilization === undefined
            ? "Unavailable"
            : `${(metrics.contextUtilization * 100).toFixed(1)}% (based on prompt token count)`
        }`,
      ];
      inspectorMetrics.textContent = rows.join("\n");
    }
    inspectorTimeline.textContent =
      events.length > 0
        ? events
            .map(
              (item) =>
                `${item.timestamp}${item.iteration === undefined ? "" : ` · iteration ${item.iteration}`} · ${item.type}: ${item.summary}` +
                (item.details === undefined
                  ? ""
                  : `\n${JSON.stringify(item.details, null, 2)}`),
            )
            .join("\n\n")
        : "No execution events yet.";
    renderAllocation(inspector.contextAllocation);
  }

  return {
    get open(): boolean {
      return root.open;
    },
    setOpen(open: boolean): void {
      root.open = open;
    },
    update: renderInspector,
    showRequest(request: InspectorPayload): void {
      inspectorContent.textContent = JSON.stringify(request, null, 2);
    },
    showRestoredRequest(): void {
      inspectorContent.textContent = "The exact request payload was not persisted.";
      inspectorMetrics.textContent = "No request metrics yet.";
    },
    showEmpty(activeElsewhere: boolean): void {
      inspectorContent.textContent = activeElsewhere
        ? "The previous execution was active in another window."
        : "No request submitted yet.";
      inspectorMetrics.textContent = activeElsewhere
        ? "Metrics unavailable until this session becomes writable."
        : "No request metrics yet.";
      inspectorTimeline.textContent = activeElsewhere
        ? "Execution is active in another VS Code window."
        : "No execution events yet.";
      renderAllocation();
    },
    setContext(summary: ContextSummary | undefined, blocked: boolean): void {
      contextBlocked = blocked;
      const text = summary?.text ?? "";
      summaryAvailable = Boolean(text.trim());
      summaryDetails.hidden = !summaryAvailable;
      if (summaryText.textContent !== text) {
        summaryText.textContent = text;
      }
      updateControls();
    },
    setCompaction(state: CompactionState, message: string): void {
      compactionRunning = state === "started" || state === "progress";
      memoryStatus.textContent = message;
      updateControls();
    },
    resetCompaction(): void {
      compactionRunning = false;
      memoryStatus.textContent = "";
      updateControls();
    },
    dispose(): void {
      close.removeEventListener("click", actions.onClose);
      compact.removeEventListener("click", onCompact);
      clear.removeEventListener("click", onClear);
    },
  };
}
