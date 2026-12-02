import * as assert from "node:assert/strict";
import type { ActiveExecutionSnapshot } from "../chat/shared/protocol/types/snapshot.types";
import { mountTranscript } from "../chat/webview/components/Transcript";

const fakeDocument = {
  createElement: (tag: string) => new TranscriptElement(tag),
  createElementNS: (_namespace: string, tag: string) => new TranscriptElement(tag),
};

class TranscriptElement extends EventTarget {
  readonly children: TranscriptElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly ownerDocument = fakeDocument;
  parentElement: TranscriptElement | null = null;
  className = "";
  id = "";
  open = false;
  hidden = true;
  textContent = "";
  scrollTop = 100;
  scrollHeight = 1000;
  clientHeight = 300;

  constructor(private readonly tag: string) {
    super();
  }

  get nextSibling(): TranscriptElement | null {
    const siblings = this.parentElement?.children;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }

  setAttribute(): void {}

  querySelector(selector: string): TranscriptElement | null {
    for (const child of this.children) {
      const matches = selector.startsWith("#")
        ? child.id === selector.slice(1)
        : selector.startsWith(".")
          ? child.className.split(" ").includes(selector.slice(1))
          : child.tag === selector;
      if (matches) {
        return child;
      }
      const descendant = child.querySelector(selector);
      if (descendant) {
        return descendant;
      }
    }
    return null;
  }

  contains(child: TranscriptElement): boolean {
    return this.children.includes(child);
  }

  compareDocumentPosition(): number {
    return 4;
  }

  insertBefore(child: TranscriptElement, before: TranscriptElement | null): void {
    if (child === before) {
      return;
    }
    child.remove();
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, child);
    child.parentElement = this;
  }

  append(...children: TranscriptElement[]): void {
    for (const child of children) {
      this.insertBefore(child, null);
    }
  }

  prepend(child: TranscriptElement): void {
    this.insertBefore(child, this.children[0] ?? null);
  }

  replaceChildren(): void {
    for (const child of [...this.children]) {
      child.remove();
    }
  }

  remove(): void {
    if (this.parentElement) {
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
    }
  }
}

suite("Transcript", () => {
  test("batches stream updates and keeps the response and reasoning mounted across snapshots", () => {
    const list = new TranscriptElement("ol");
    const executionStatus = new TranscriptElement("li");
    executionStatus.id = "execution-status";
    for (const id of ["execution-state", "agent-status"]) {
      const element = new TranscriptElement("span");
      element.id = id;
      executionStatus.append(element);
    }
    list.append(executionStatus);
    const savedGlobals = Object.getOwnPropertyDescriptors(globalThis);
    const frames = new Map<number, () => void>();
    let frameId = 0;
    Object.assign(globalThis, {
      document: fakeDocument,
      Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
      requestAnimationFrame: (callback: () => void) => {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
    });
    const transcript = mountTranscript(list as unknown as HTMLOListElement, {
      getModelLabel: () => "",
      renderAttachments: () => { throw new Error("Unexpected attachments"); },
    });
    try {
      const history = [{ role: "user" as const, content: "Hi" }];
      const snapshot: ActiveExecutionSnapshot = {
        requestId: "request", active: true, mode: "chat", phase: "receiving-reasoning",
        streamedContent: "", streamedThinking: "First",
        inspector: { phase: "receiving-reasoning", events: [] },
      };
      transcript.restore(history, [], snapshot, false);
      const response = list.querySelector(".message--assistant");
      const reasoning = response?.querySelector(".message__reasoning");
      assert.ok(response && reasoning);
      reasoning.open = true;

      transcript.scheduleStream("request", "", "First then");
      transcript.scheduleStream("request", "", "First then next");
      assert.equal(frames.size, 1);
      frames.values().next().value?.();
      assert.equal(reasoning.querySelector("pre")?.textContent, "First then next");

      transcript.restore(history, [], { ...snapshot, streamedThinking: "Restored" }, false);
      assert.equal(list.querySelector(".message--assistant"), response);
      assert.equal(response.querySelector(".message__reasoning"), reasoning);
      assert.equal(reasoning.open, true);
      assert.equal(reasoning.querySelector("pre")?.textContent, "Restored");
      assert.equal(list.children.filter((item) => item.className.startsWith("message ")).length, 2);
      assert.equal(list.scrollTop, 100);

      transcript.finishStream();
      transcript.restore([
        ...history,
        { role: "assistant", id: "persisted-answer", content: "", thinking: "Restored" },
      ], [], { ...snapshot, active: false, phase: "completed" }, false);
      const completedReasoning = list.querySelector(".message__reasoning");
      assert.equal(completedReasoning?.open, true);
      assert.equal(list.children.filter((item) => item.className === "message message--assistant").length, 1);
    } finally {
      transcript.dispose();
      for (const key of ["document", "Node", "requestAnimationFrame", "cancelAnimationFrame"] as const) {
        const descriptor = savedGlobals[key];
        if (descriptor) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    }
  });
});
