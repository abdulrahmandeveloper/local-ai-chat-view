import * as assert from "node:assert/strict";
import { ApprovalManager } from "../chat/host/approvals/ApprovalManager";

const approval = {
  requestId: "request-one",
  approvalId: "approval-one",
  iteration: 1,
  toolName: "edit_file",
  targetPath: "example.ts",
  operation: "Edit file",
  diff: "+ example",
};

suite("Approval manager", () => {
  test("tracks the pending approval and resolves an ID only once", async () => {
    const manager = new ApprovalManager();
    const controller = new AbortController();
    const decision = manager.register(approval, controller.signal);
    assert.ok(decision);
    assert.equal(manager.current, approval);
    assert.equal(manager.register(approval, controller.signal), undefined);
    assert.equal(manager.resolve("incorrect", true), undefined);

    assert.equal(manager.resolve(approval.approvalId, true), approval);
    assert.equal(manager.resolve(approval.approvalId, false), undefined);
    controller.abort();
    assert.equal(await decision, true);
    assert.equal(manager.current, undefined);
  });

  test("settles only the cancelled request and handles abort signals", async () => {
    const manager = new ApprovalManager();
    const first = new AbortController();
    const second = new AbortController();
    const other = { ...approval, requestId: "request-two", approvalId: "approval-two" };
    const firstDecision = manager.register(approval, first.signal);
    const secondDecision = manager.register(other, second.signal);
    manager.cancelRequest(approval.requestId);
    assert.equal(await firstDecision, false);
    assert.equal(manager.current, other);

    second.abort();
    assert.equal(await secondDecision, false);
    assert.equal(manager.current, undefined);
    assert.equal(manager.register(other, second.signal), undefined);
  });
});
