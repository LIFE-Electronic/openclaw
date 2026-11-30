/** A single revisioned proposal belongs to a single native session. */
export type PlanState = {
  version: 1;
  phase: "off" | "planning" | "review" | "approved";
  revision: number;
  plan_id: string | null;
  proposal: string | null;
  steps: string[];
  execution_id: string | null;
};

export type PlanAction = {
  action: "enter" | "revise" | "approve" | "cancel";
  revision: number;
  plan_id: string | null;
};

export const executionKeyPrefix = "wolper-plan-";

export function initialPlan(): PlanState {
  return {
    version: 1,
    phase: "off",
    revision: 0,
    plan_id: null,
    proposal: null,
    steps: [],
    execution_id: null,
  };
}

export function isPlanning(state: PlanState): boolean {
  return state.phase === "planning" || state.phase === "review";
}

const researchTools = new Set([
  "read",
  "web_search",
  "memory_search",
  "memory_get",
  "update_plan",
  "submit_plan",
]);

/** Keep a planning turn read-only even if another client makes a decision mid-turn. */
export function blocksPlanningTool(state: PlanState, name: string, protectedRun: boolean): boolean {
  return (protectedRun || isPlanning(state)) && !researchTools.has(name);
}

export class PlanConflict extends Error {}

export function changePlan(state: PlanState, input: PlanAction, newId: () => string): PlanState {
  if (
    input.action === "approve" &&
    state.phase === "approved" &&
    state.plan_id === input.plan_id &&
    state.revision === input.revision + 1
  ) {
    return state;
  }
  if (state.revision !== input.revision || state.plan_id !== input.plan_id) {
    throw new PlanConflict("The plan has changed. Review its current revision.");
  }
  const revision = state.revision + 1;
  switch (input.action) {
    case "enter":
      if (!isPlanning(state)) {
        return { ...initialPlan(), phase: "planning", plan_id: newId(), revision };
      }
      break;
    case "revise":
      if (state.phase === "review") {
        return { ...state, phase: "planning", revision };
      }
      break;
    case "cancel":
      if (isPlanning(state)) {
        return { ...initialPlan(), revision };
      }
      break;
    case "approve":
      if (state.phase === "review" && state.plan_id) {
        return {
          ...state,
          phase: "approved",
          revision,
          execution_id: `${executionKeyPrefix}${state.plan_id}-${revision}`,
        };
      }
      break;
  }
  throw new PlanConflict("That action is unavailable in the current plan phase.");
}

/** The model may submit proposals. Only an owner action can approve one. */
export function submitPlan(
  state: PlanState,
  expected: number,
  proposal: string,
  steps: string[],
): PlanState {
  if (state.phase !== "planning" || state.revision !== expected) {
    throw new PlanConflict("The planning revision is no longer active.");
  }
  const cleanSteps = steps.map((step) => step.trim());
  if (
    !proposal.trim() ||
    proposal.length > 12000 ||
    !cleanSteps.length ||
    cleanSteps.length > 32 ||
    cleanSteps.some((step) => !step || step.length > 500)
  ) {
    throw new Error(
      "Supply a proposal up to 12000 characters and 1 to 32 steps of up to 500 characters.",
    );
  }
  return {
    ...state,
    phase: "review",
    revision: state.revision + 1,
    proposal: proposal.trim(),
    steps: cleanSteps,
  };
}
