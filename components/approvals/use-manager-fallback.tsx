"use client";

import { useApproval } from "@/components/approvals/ask-manager-dialog";
import type { ActionResult } from "@/lib/actions";
import type { ApprovalKind, ApprovalRequest } from "@/lib/approvals/types";

/**
 * "Try it; if my role may not, ask a manager on the spot." Wraps an action that takes an
 * optional approval id: the first call goes without one; when the server answers
 * "Not allowed", the manager picks their name and types their PIN here, and the same
 * action runs again with the approval. Render `dialog` once in the component.
 */
export function useManagerFallback() {
  const approval = useApproval();

  function wrap<T>(
    call: (approvalId: string | null) => Promise<ActionResult<T>>,
    kind: ApprovalKind,
    request: ApprovalRequest,
  ): () => Promise<ActionResult<T>> {
    return async () => {
      const first = await call(null);
      if (first.ok || !/not allowed|permission/i.test(first.error)) return first;
      const granted = await approval.request(kind, request);
      if (!granted) return { ok: false, error: "A manager has to approve this. Ask them to type their PIN." };
      return call(granted.id);
    };
  }

  return { wrap, dialog: approval.dialog };
}
