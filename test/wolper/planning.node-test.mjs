import assert from "node:assert/strict";
import test from "node:test";
import {
  initialPlan,
  changePlan,
  submitPlan,
  blocksPlanningTool,
} from "../../extensions/wolper-planning/state.ts";

const first = "47aaa190-25a6-4bc5-be7e-ffc2947be79b";
const other = "c1238505-a95a-4c1f-84a7-7d829565676e";
function action(state, operation, overrides = {}) {
  return changePlan(
    state,
    { action: operation, revision: state.revision, plan_id: state.plan_id, ...overrides },
    () => first,
  );
}

test("review is durable, revision-bound and repeated approval names one execution", () => {
  const draft = action(initialPlan(), "enter");
  const submitted = submitPlan(draft, draft.revision, "Edit the sample file.", ["Inspect", "Edit"]);
  assert.equal(submitted.phase, "review");
  assert.throws(() =>
    submitPlan(submitted, submitted.revision, "Unrequested replacement", ["Replace"]),
  );
  const reopened = JSON.parse(JSON.stringify(submitted));
  const request = { action: "approve", revision: reopened.revision, plan_id: first };
  const approved = changePlan(reopened, request, () => other);
  assert.equal(approved.phase, "approved");
  assert.ok(approved.execution_id);
  assert.deepEqual(
    changePlan(approved, request, () => other),
    approved,
  );
  assert.throws(() => action(submitted, "approve", { plan_id: other }));
  assert.throws(() => action(draft, "approve"));
  const revised = action(submitted, "revise");
  assert.equal(revised.phase, "planning");
  assert.equal(revised.proposal, submitted.proposal);
  assert.throws(() => changePlan(revised, request, () => other));
  assert.throws(() => submitPlan(revised, draft.revision, "Stale proposal", ["Old"]));
  const cancelled = action(revised, "cancel");
  assert.equal(cancelled.phase, "off");
  assert.equal(cancelled.execution_id, null);
  assert.throws(() => changePlan(cancelled, request, () => other));
});

test("planning blocks mutations and unclassified tools even after a concurrent decision", () => {
  const draft = action(initialPlan(), "enter");
  const pending = submitPlan(draft, draft.revision, "A plan", ["One step"]);
  for (const state of [draft, pending]) {
    for (const name of [
      "write",
      "edit",
      "apply_patch",
      "exec",
      "browser",
      "cron",
      "sessions_spawn",
      "message",
      "mcp_read",
      "gateway",
      "tool_search",
      "code_execution",
    ]) {
      assert.equal(blocksPlanningTool(state, name, false), true, name);
    }
    for (const name of ["read", "web_search", "update_plan", "submit_plan"]) {
      assert.equal(blocksPlanningTool(state, name, false), false, name);
    }
  }
  const approved = action(pending, "approve");
  assert.equal(blocksPlanningTool(approved, "write", true), true);
  assert.equal(blocksPlanningTool(approved, "write", false), false);
  assert.equal(blocksPlanningTool(initialPlan(), "write", false), false);
  assert.throws(() => submitPlan(initialPlan(), 0, "model cannot enter", ["One"]));
  assert.throws(() => submitPlan(draft, draft.revision, " ", ["One"]));
  assert.throws(() => submitPlan(draft, draft.revision, "Proposal", []));
});
