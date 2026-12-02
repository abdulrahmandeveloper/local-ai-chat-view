import type { PendingToolApproval } from "../../../agent/types/agent.types";

interface PendingApproval {
  approval: PendingToolApproval;
  signal: AbortSignal;
  onAbort: () => void;
  resolve: (approved: boolean) => void;
}

export class ApprovalManager {
  private readonly pending = new Map<string, PendingApproval>();

  get current(): PendingToolApproval | undefined {
    return this.pending.values().next().value?.approval;
  }

  register(approval: PendingToolApproval, signal: AbortSignal): Promise<boolean> | undefined {
    if (signal.aborted || this.pending.has(approval.approvalId)) {
      return undefined;
    }

    return new Promise<boolean>((resolve) => {
      const onAbort = () => this.resolve(approval.approvalId, false);
      this.pending.set(approval.approvalId, { approval, signal, onAbort, resolve });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  resolve(approvalId: string, approved: boolean): PendingToolApproval | undefined {
    const pending = this.pending.get(approvalId);
    if (!pending) {
      return undefined;
    }

    this.pending.delete(approvalId);
    pending.signal.removeEventListener("abort", pending.onAbort);
    pending.resolve(approved);
    return pending.approval;
  }

  cancelRequest(requestId: string): void {
    for (const [approvalId, pending] of this.pending) {
      if (pending.approval.requestId === requestId) {
        this.resolve(approvalId, false);
      }
    }
  }
}
