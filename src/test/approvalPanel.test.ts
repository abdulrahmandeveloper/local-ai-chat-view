import * as assert from "node:assert/strict";
import { mountApprovalPanel } from "../chat/webview/components/ApprovalPanel";

class TestElement extends EventTarget {
  hidden = false;
  disabled = false;
  textContent = "";
}

function createPanel() {
  const operation = new TestElement();
  const path = new TestElement();
  const diff = new TestElement();
  const approve = new TestElement();
  const reject = new TestElement();
  const elements = new Map([
    ["#approval-operation", operation],
    ["#approval-path", path],
    ["#approval-diff", diff],
    ["#approve-button", approve],
    ["#reject-button", reject],
  ]);
  const root = Object.assign(new TestElement(), {
    querySelector: (selector: string) => elements.get(selector) ?? null,
  });
  const decisions: Array<{ approvalId: string; approved: boolean }> = [];
  const panel = mountApprovalPanel(root as unknown as HTMLElement, (approvalId, approved) => {
    decisions.push({ approvalId, approved });
  });
  return { panel, root, operation, path, diff, approve, reject, decisions };
}

const approval = {
  approvalId: "first",
  operation: "Edit file",
  toolName: "edit_file",
  targetPath: "example.ts",
  diff: "+ <example>",
};

suite("Approval panel", () => {
  test("renders the displayed approval and sends one decision per ID", () => {
    const { panel, root, operation, path, diff, approve, reject, decisions } =
      createPanel();
    panel.update(approval);

    assert.equal(root.hidden, false);
    assert.equal(operation.textContent, "Edit file requested by edit_file");
    assert.equal(path.textContent, approval.targetPath);
    assert.equal(diff.textContent, approval.diff);

    approve.dispatchEvent(new Event("click"));
    panel.update(approval);
    reject.dispatchEvent(new Event("click"));

    assert.equal(root.hidden, true);
    assert.equal(approve.disabled, true);
    assert.deepEqual(decisions, [{ approvalId: "first", approved: true }]);

    panel.update({ ...approval, approvalId: "second" });
    reject.dispatchEvent(new Event("click"));
    assert.deepEqual(decisions, [
      { approvalId: "first", approved: true },
      { approvalId: "second", approved: false },
    ]);
  });

  test("disposes listeners and accepts a pending approval in a new mount", () => {
    const previous = createPanel();
    previous.panel.update(approval);
    previous.panel.dispose();
    previous.reject.dispatchEvent(new Event("click"));
    assert.deepEqual(previous.decisions, []);

    const restored = createPanel();
    restored.panel.update(approval);
    restored.reject.dispatchEvent(new Event("click"));
    assert.deepEqual(restored.decisions, [{ approvalId: "first", approved: false }]);
  });
});
