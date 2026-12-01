import * as assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mountSessionPanel } from "../chat/webview/components/SessionPanel";

class SessionElement extends EventTarget {
  readonly children: SessionElement[] = [];
  readonly classList = { add() {} };
  readonly ownerDocument = {
    createElement: () => new SessionElement(),
    createElementNS: () => new SessionElement(),
  };
  private readonly elements = new Map<string, SessionElement>();
  textContent = "";
  value = "";
  returnValue = "";
  open = false;
  disabled = false;
  hidden = false;
  className = "";

  querySelector(selector: string): SessionElement {
    let element = this.elements.get(selector);
    if (!element) {
      element = new SessionElement();
      this.elements.set(selector, element);
    }
    return element;
  }

  append(...elements: SessionElement[]): void {
    this.children.push(...elements);
  }

  replaceChildren(): void {
    this.children.length = 0;
  }

  setAttribute(): void {}
  focus(): void {}
  select(): void {}
  showModal(): void {
    this.open = true;
  }

  click(): void {
    this.dispatchEvent(new Event("click"));
  }
}

suite("Session panel", () => {
  test("keeps search and rename input across updates and routes actions by session ID", async () => {
    const root = new SessionElement();
    const dialog = new SessionElement();
    const banner = new SessionElement();
    const calls: string[] = [];
    const panel = mountSessionPanel(
      root as unknown as HTMLDetailsElement,
      dialog as unknown as HTMLDialogElement,
      banner as unknown as HTMLElement,
      {
        onClose: () => calls.push("close"),
        onNewConversation: () => calls.push("new"),
        onSearch: (query) => calls.push(`search:${query}`),
        onSelect: (id) => calls.push(`select:${id}`),
        onRename: (id, title) => calls.push(`rename:${id}:${title}`),
        onDelete: (id) => calls.push(`delete:${id}`),
      },
    );
    const now = Date.now();
    const entries = [
      { id: "alpha", title: "Alpha", createdAt: now, updatedAt: now },
      { id: "beta", title: "Beta", createdAt: now, updatedAt: now },
    ];
    const search = root.querySelector("#session-search");
    const list = root.querySelector("#session-list");
    panel.update(entries, "beta", false, false);

    search.value = "alp";
    search.dispatchEvent(new Event("input"));
    panel.update(entries, "beta", false, false);
    assert.equal(list.children.length, 2);
    assert.equal(search.value, "alp");

    const [entry, menu] = list.children[1].children;
    const [rename] = menu.children[1].children;
    entry.click();
    rename.click();
    const input = dialog.querySelector("#session-rename-input");
    input.value = " Edited ";
    panel.update([...entries], "beta", false, false);
    assert.equal(input.value, " Edited ");
    dialog.returnValue = "rename";
    dialog.dispatchEvent(new Event("close"));
    list.children[1].children[1].children[1].children[1].click();

    panel.dispose();
    await delay(220);
    assert.deepEqual(calls, ["select:alpha", "close", "rename:alpha:Edited", "delete:alpha"]);
  });
});
