import * as assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { WebviewRequest } from "../chat/shared/protocol/types/request.types";
import { mountAttachmentPicker } from "../chat/webview/components/AttachmentPicker";

class PickerElement extends EventTarget {
  readonly children: PickerElement[] = [];
  readonly classList = { toggle() {} };
  readonly ownerDocument = { createElement: () => new PickerElement() };
  private readonly elements = new Map<string, PickerElement>();
  value = "";
  selectionStart = 0;
  hidden = true;
  focused = false;

  querySelector(selector: string): PickerElement {
    let element = this.elements.get(selector);
    if (!element) {
      element = new PickerElement();
      this.elements.set(selector, element);
    }
    return element;
  }

  append(...elements: PickerElement[]): void {
    this.children.push(...elements);
  }

  replaceChildren(): void {
    this.children.length = 0;
  }

  setAttribute(): void {}
  setSelectionRange(start: number): void {
    this.selectionStart = start;
  }
  focus(): void {
    this.focused = true;
  }
}

suite("Attachment picker", () => {
  test("ignores stale suggestions and restores focus and caret on selection", async () => {
    const form = new PickerElement();
    const input = new PickerElement();
    const requests: WebviewRequest[] = [];
    let changes = 0;
    const picker = mountAttachmentPicker(
      form as unknown as HTMLFormElement,
      input as unknown as HTMLTextAreaElement,
      { onRequest: (request) => requests.push(request), onDraftChange: () => { changes += 1; } },
    );
    const menu = form.querySelector("#mention-menu");
    input.value = "Read @src next";
    input.selectionStart = "Read @src".length;
    picker.updateMentionSearch();
    const candidate = { path: "src/example.ts", kind: "file" } as const;
    picker.setSuggestions("previous", [candidate]);
    assert.equal(menu.hidden, true);
    picker.setSuggestions("src", [candidate]);
    assert.equal(menu.hidden, false);

    const enter = Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" });
    assert.equal(picker.handleKeydown(enter as unknown as KeyboardEvent), true);
    assert.equal(input.value, "Read  next");
    assert.equal(input.selectionStart, "Read ".length);
    assert.equal(input.focused, true);
    assert.equal(changes, 1);

    input.value = "@pending";
    input.selectionStart = input.value.length;
    picker.updateMentionSearch();
    picker.dispose();
    await delay(210);
    assert.deepEqual(requests, [{ type: "attachWorkspacePath", candidate }]);
  });
});
