import type { PendingToolApproval } from "../../../agent/types/agent.types";

type ApprovalView = Pick<
  PendingToolApproval,
  "approvalId" | "operation" | "toolName" | "targetPath" | "diff"
>;

export function mountApprovalPanel(
  root: HTMLElement,
  onDecision: (approvalId: string, approved: boolean) => void,
) {
  function required<T extends HTMLElement>(selector: string): T {
    const element = root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing approval panel element: ${selector}`);
    }
    return element;
  }

  const operation = required<HTMLElement>("#approval-operation");
  const path = required<HTMLElement>("#approval-path");
  const diff = required<HTMLElement>("#approval-diff");
  const approveButton = required<HTMLButtonElement>("#approve-button");
  const rejectButton = required<HTMLButtonElement>("#reject-button");
  const decidedIds = new Set<string>();
  let displayedId: string | undefined;

  function setVisible(visible: boolean): void {
    root.hidden = !visible;
    approveButton.disabled = !visible;
    rejectButton.disabled = !visible;
  }

  function decide(approved: boolean): void {
    if (displayedId === undefined) {
      return;
    }
    const approvalId = displayedId;
    displayedId = undefined;
    decidedIds.add(approvalId);
    setVisible(false);
    onDecision(approvalId, approved);
  }

  const approve = () => decide(true);
  const reject = () => decide(false);
  approveButton.addEventListener("click", approve);
  rejectButton.addEventListener("click", reject);
  setVisible(false);

  return {
    update(approval: ApprovalView | null): void {
      if (!approval || decidedIds.has(approval.approvalId)) {
        displayedId = undefined;
        setVisible(false);
        return;
      }
      displayedId = approval.approvalId;
      operation.textContent = `${approval.operation} requested by ${approval.toolName}`;
      path.textContent = approval.targetPath;
      diff.textContent = approval.diff;
      setVisible(true);
    },

    dispose(): void {
      approveButton.removeEventListener("click", approve);
      rejectButton.removeEventListener("click", reject);
      displayedId = undefined;
      decidedIds.clear();
      setVisible(false);
    },
  };
}
