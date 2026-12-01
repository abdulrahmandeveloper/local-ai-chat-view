import * as assert from "node:assert/strict";
import { isExtensionResponse } from "../chat/shared/protocol/validation/validateResponse";
import { mountInspectorPanel } from "../chat/webview/components/InspectorPanel";

class InspectorElement extends EventTarget {
  disabled = false;
  hidden = false;
  textContent = "";
}

suite("Inspector panel", () => {
  test("renders live inspector data and gates compaction actions", () => {
    const elements = new Map<string, InspectorElement>();
    function element(id: string): InspectorElement {
      let result = elements.get(id);
      if (!result) {
        result = new InspectorElement();
        elements.set(id, result);
      }
      return result;
    }
    const root = { open: false, querySelector: (selector: string) => element(selector.slice(1)) };
    const actions: string[] = [];
    const panel = mountInspectorPanel(root as unknown as HTMLDetailsElement, {
      onClose: () => actions.push("close"),
      onCompact: () => actions.push("compact"),
      onClearSummary: () => actions.push("clear"),
    });
    panel.update({
      phase: "generating-response",
      events: [{ id: 1, timestamp: "now", type: "stream", summary: "New chunk" }],
      metrics: {
        model: "local", contextLength: 4096, elapsedMs: 20,
        generatedTokensEstimated: true, iterations: 0, executedTools: 0,
      },
    });
    assert.match(element("inspector-timeline").textContent, /New chunk/);
    assert.match(element("inspector-metrics").textContent, /Selected model: local/);

    const compact = element("compact-context-button");
    const clear = element("clear-context-summary-button");
    panel.setContext(undefined, false);
    clear.dispatchEvent(new Event("click"));
    compact.dispatchEvent(new Event("click"));

    panel.setContext({ text: "<summary>", summarizedMessageCount: 4, updatedAt: 1 }, false);
    panel.setCompaction("progress", "Summarizing");
    assert.equal(element("context-memory-status").textContent, "Summarizing");
    assert.equal(compact.disabled, true);
    clear.dispatchEvent(new Event("click"));

    panel.setCompaction("succeeded", "Summary saved");
    assert.equal(element("context-summary-text").textContent, "<summary>");
    clear.dispatchEvent(new Event("click"));
    panel.dispose();
    compact.dispatchEvent(new Event("click"));
    assert.deepEqual(actions, ["compact", "clear"]);
  });

  test("accepts compaction progress through the response validator", () => {
    assert.equal(isExtensionResponse({
      type: "contextCompaction", state: "progress", message: "Summarizing",
    }), true);
    assert.equal(isExtensionResponse({
      type: "contextCompaction", state: "unknown", message: "Summarizing",
    }), false);
  });
});
