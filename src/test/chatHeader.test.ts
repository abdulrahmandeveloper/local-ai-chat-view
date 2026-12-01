import * as assert from "node:assert/strict";
import { mountChatHeader } from "../chat/webview/components/ChatHeader";

class HeaderElement extends EventTarget {
  value = "";
  open = false;
  disabled = false;
  className = "";
  title = "";
  textContent = "";
  readonly attributes = new Map<string, string>();
  readonly options: Array<{ textContent: string; value: string }> = [];
  readonly ownerDocument = { createElement: () => ({ textContent: "", value: "" }) };

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  replaceChildren(): void {
    this.options.length = 0;
    this.value = "";
  }

  add(option: { textContent: string; value: string }): void {
    this.options.push(option);
  }
}

suite("Chat header", () => {
  test("renders selection and status, routes actions, and removes listeners", () => {
    const elements = new Map<string, HeaderElement>();
    function element(id: string): HeaderElement {
      let result = elements.get(id);
      if (!result) {
        result = new HeaderElement();
        elements.set(id, result);
      }
      return result;
    }
    const root = { querySelector: (selector: string) => element(selector.slice(1)) };
    const actions: string[] = [];
    const header = mountChatHeader(root as unknown as ParentNode, {
      onModelChange: (model) => actions.push(model),
      onModeChange: (mode) => actions.push(mode),
      onRefresh: () => actions.push("refresh"),
      onNewConversation: () => actions.push("new"),
      onTogglePanel: (panel) => actions.push(panel),
    });

    const models = ["first", "second"].map((name) => ({ name, size: 1, modifiedAt: "" }));
    assert.equal(header.setModels(models, "second"), "second");
    assert.equal(header.setModels(models, "missing"), "first");
    element("model-select").dispatchEvent(new Event("change"));
    header.setMode("agent");
    element("mode-select").dispatchEvent(new Event("change"));
    element("model-menu").open = true;
    element("refresh-button").dispatchEvent(new Event("click"));
    assert.equal(element("model-menu").open, false);
    element("sessions-toggle").dispatchEvent(new Event("click"));
    header.setPanelExpanded("sessions", true);
    assert.equal(element("sessions-toggle").attributes.get("aria-expanded"), "true");
    element("new-conversation-button").dispatchEvent(new Event("click"));

    header.setStatus("generating", "agent");
    assert.equal(element("connection-status").textContent, "Agent working...");
    header.setDisabled(true, false);
    assert.equal(element("model-select").disabled, true);
    assert.equal(element("new-conversation-button").disabled, true);

    header.dispose();
    element("refresh-button").dispatchEvent(new Event("click"));
    assert.deepEqual(actions, ["first", "agent", "refresh", "sessions", "new"]);
  });
});
