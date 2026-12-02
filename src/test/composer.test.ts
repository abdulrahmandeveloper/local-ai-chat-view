import * as assert from "node:assert/strict";
import { mountComposer } from "../chat/webview/components/Composer";

class ComposerElement extends EventTarget {
  readonly style = { height: "", overflowY: "" };
  readonly classList = { toggle() {} };
  scrollHeight = 160;
  value = "";
  disabled = true;
  title = "";
  focused = false;
  setAttribute(): void {}
  replaceChildren(): void {}
  focus(): void {
    this.focused = true;
  }
}

suite("Composer", () => {
  test("preserves the draft on updates, routes shortcuts, and separates submit from stop", () => {
    const input = new ComposerElement();
    const send = new ComposerElement();
    const formEvents = new EventTarget();
    const form = Object.assign(formEvents, {
      querySelector: (selector: string) => selector === "#send-button" ? send : new ComposerElement(),
      ownerDocument: { createElementNS: () => new ComposerElement() },
      requestSubmit() {
        formEvents.dispatchEvent(new Event("submit", { cancelable: true }));
      },
    });
    const calls: string[] = [];
    let mentionOpen = true;
    const composer = mountComposer(
      form as unknown as HTMLFormElement,
      input as unknown as HTMLTextAreaElement,
      {
        onDraftChange: () => calls.push("draft changed"),
        onShortcut: () => mentionOpen,
        onSubmit: (draft) => calls.push(draft),
        onStop: () => calls.push("stop"),
      },
    );
    const ready = {
      ready: true, readOnly: false, generating: false, mode: "chat" as const,
      systemPrompt: "", numCtx: 4096, attachments: [],
      imageCapabilityMissing: false, agentToolsUnsupported: false,
    };
    const enter = () => input.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" }),
    );
    input.value = "  My draft  ";
    input.dispatchEvent(new Event("input"));
    composer.update(ready);
    assert.equal(input.value, "  My draft  ");
    assert.equal(input.style.height, "140px");
    enter();
    mentionOpen = false;
    enter();

    composer.update({ ...ready, generating: true });
    enter();
    send.dispatchEvent(new Event("click", { cancelable: true }));
    assert.equal(send.title, "Stop generation");
    composer.clear();
    composer.focus();
    assert.equal(input.value, "");
    assert.equal(input.focused, true);
    composer.dispose();
    send.dispatchEvent(new Event("click", { cancelable: true }));

    assert.deepEqual(calls, ["draft changed", "My draft", "stop"]);
  });
});
