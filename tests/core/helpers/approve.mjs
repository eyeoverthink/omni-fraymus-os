// An agent's write waits for the owner (core/gate.mjs). Tests that check what
// a tool itself refuses make the call, approve it as the owner, and make the
// same call again with the approval: so both the gate and the tool's own
// checks are exercised.
import { decideApproval } from "../../../core/approvals.mjs";

export async function callApproved(callTool, name, input, context) {
  try {
    return await callTool(name, input, context);
  } catch (error) {
    if (error.code !== "tool/approval-required" || !error.approvalId) throw error;
    decideApproval({ id: error.approvalId, actor: "operator", decision: "approved", reason: "approved in a test" });
    return callTool(name, input, { ...context, approvalId: error.approvalId });
  }
}
