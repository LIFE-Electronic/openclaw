import { randomUUID } from "node:crypto";
import { definePluginEntry, jsonResult } from "openclaw/plugin-sdk/core";
import { normalizeMainKey, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import {
  getSessionEntry,
  patchSessionEntry,
  type SessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { Type } from "typebox";
import {
  blocksPlanningTool,
  changePlan,
  executionKeyPrefix,
  initialPlan,
  isPlanning,
  PlanConflict,
  submitPlan,
  type PlanAction,
  type PlanState,
} from "./state.js";

const id = "wolper-planning";
const namespace = "plan";

/** Corrupt or newer persisted policy must fail closed instead of granting tools. */
function decode(value: unknown): PlanState {
  if (value === undefined) return initialPlan();
  const state = value as Partial<PlanState> | null;
  if (
    !state ||
    state.version !== 1 ||
    !["off", "planning", "review", "approved"].includes(state.phase ?? "") ||
    !Number.isSafeInteger(state.revision) ||
    !Array.isArray(state.steps)
  )
    throw new Error("Invalid persisted Plan mode state");
  return state as PlanState;
}

function read(entry?: SessionEntry): PlanState {
  return decode(entry?.pluginExtensions?.[id]?.[namespace]);
}

async function change(
  sessionKey: string,
  update: (state: PlanState) => PlanState,
  allowCreate = false,
): Promise<PlanState> {
  const result = await patchSessionEntry({
    sessionKey,
    preserveActivity: true,
    ...(allowCreate ? { fallbackEntry: { sessionId: randomUUID(), updatedAt: Date.now() } } : {}),
    update(entry) {
      if (entry.acp || (entry.agentHarnessId && entry.agentHarnessId !== "openclaw")) {
        throw new PlanConflict("This session uses a runtime with independently managed tools.");
      }
      const before = read(entry);
      const next = update(before);
      if (next === before) return null;
      return {
        pluginExtensions: {
          ...entry.pluginExtensions,
          [id]: { ...entry.pluginExtensions?.[id], [namespace]: next },
        },
      };
    },
  });
  if (!result) throw new PlanConflict("This chat session is unavailable.");
  return read(result);
}

export default definePluginEntry({
  id,
  name: "BlueHouse Plan mode",
  description: "Research a task and review a revision before execution.",
  register(api) {
    // Main also owns heartbeat and notification work. Check the routing key, never the chat label.
    const mainKey = normalizeMainKey(api.config.session?.mainKey);
    function supportsPlanning(sessionKey: string | undefined): sessionKey is string {
      const key = sessionKey?.trim().toLowerCase();
      if (!key || key === "global") return false;
      const local = parseAgentSessionKey(key)?.rest ?? key;
      return local !== "main" && local !== mainKey;
    }
    const unavailable = {
      ok: false as const,
      code: "CONFLICT" as const,
      error: "Plan Mode is unavailable in the Main session. Open another chat to plan.",
    };
    api.registerCommand({
      name: "plan",
      description: "Plan a task in BlueHouse",
      acceptsArgs: false,
      handler: () => ({
        text: "Open this chat in BlueHouse to enter Plan mode and review the proposed work.",
      }),
    });
    api.session.state.registerSessionExtension({
      namespace,
      description: "Current proposal and decision",
      projectAbsent: true,
      project: ({ state, admittedExecutionKey, sessionKey }) => {
        if (!supportsPlanning(sessionKey)) return undefined;
        const plan = decode(state);
        return plan.phase === "approved"
          ? { ...plan, execution_admitted: plan.execution_id === admittedExecutionKey }
          : plan;
      },
      requiresManagedTools: (state, key) => supportsPlanning(key) && isPlanning(decode(state)),
      approvedExecution: {
        keyPrefix: executionKeyPrefix,
        currentKey: (state, key) =>
          supportsPlanning(key) ? (decode(state).execution_id ?? undefined) : undefined,
      },
    });
    api.session.controls.registerSessionAction({
      id: "status",
      description: "Discover Plan mode on an empty chat",
      requiredScopes: ["operator.read"],
      handler({ sessionKey }) {
        if (!sessionKey)
          return { ok: false, code: "CONFLICT", error: "A session key is required." };
        if (!supportsPlanning(sessionKey)) return unavailable;
        const entry = getSessionEntry({ sessionKey });
        const state = read(entry);
        return {
          result:
            state.phase === "approved"
              ? {
                  ...state,
                  execution_admitted:
                    entry?.pluginExtensions?.[id]?.["plan.admitted"] === state.execution_id,
                }
              : state,
        };
      },
    });
    api.session.controls.registerSessionAction({
      id: "transition",
      description: "Change the owner's planning decision",
      requiresIdleSession: true,
      changesSession: true,
      requiredScopes: ["operator.write"],
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["action", "revision", "plan_id"],
        properties: {
          action: { enum: ["enter", "revise", "cancel", "approve"] },
          revision: { type: "integer", minimum: 0 },
          plan_id: { type: ["string", "null"], maxLength: 128 },
        },
      },
      async handler({ sessionKey, payload, sessionBusy }) {
        if (!sessionKey)
          return { ok: false, error: "A session key is required.", code: "CONFLICT" };
        if (!supportsPlanning(sessionKey)) return unavailable;
        try {
          const action = payload as PlanAction;
          const next = await change(
            sessionKey,
            (state) => {
              const result = changePlan(state, action, randomUUID);
              if (sessionBusy && result !== state)
                throw new PlanConflict("Wait for the current run to finish.");
              return result;
            },
            action.action === "enter",
          );
          api.logger.info(
            `planning decision session=${sessionKey} phase=${next.phase} revision=${next.revision}`,
          );
          return { result: next };
        } catch (error) {
          if (error instanceof PlanConflict)
            return { ok: false, code: "CONFLICT", error: error.message };
          throw error;
        }
      },
    });
    api.on("before_prompt_build", (_event, ctx) => {
      if (!supportsPlanning(ctx.sessionKey)) return;
      const current = read(getSessionEntry({ sessionKey: ctx.sessionKey }));
      if (!isPlanning(current)) return;
      if (ctx.runId) api.runContext.setRunContext({ runId: ctx.runId, namespace, value: true });
      if (current.phase === "review")
        return {
          prependSystemContext:
            "A submitted proposal is awaiting the owner's decision. Answer questions using read-only tools. The owner can request changes, cancel or approve in BlueHouse.",
        };
      return {
        prependSystemContext: current.proposal
          ? "The owner requested changes to the submitted plan. Treat their feedback as revisions to the proposal. Keep the work pending and use submit_plan to present the revised proposal and ordered steps. Only the owner's approval of that revision permits execution."
          : "Plan mode is active. Research the request using read-only tools. Ask for clarification if needed. When ready, call submit_plan with the proposed work and ordered steps. End your turn after submitting. Only the user can approve execution in BlueHouse.",
      };
    });
    api.registerTrustedToolPolicy({
      id: "planning-tools",
      description: "Restrict planning turns to inspected research tools.",
      evaluate(event, ctx) {
        if (!supportsPlanning(ctx.sessionKey)) return;
        const state = read(getSessionEntry({ sessionKey: ctx.sessionKey }));
        const protectedRun = Boolean(
          ctx.runId && api.runContext.getRunContext({ runId: ctx.runId, namespace }),
        );
        if (blocksPlanningTool(state, event.toolName, protectedRun)) {
          return {
            block: true,
            blockReason:
              "Plan mode permits research only. The user must approve the proposal before execution.",
          };
        }
        return undefined;
      },
    });
    api.registerTool(
      (ctx) => {
        const sessionKey = ctx.sessionKey;
        if (!supportsPlanning(sessionKey)) return null;
        const state = read(getSessionEntry({ sessionKey }));
        if (state.phase !== "planning") return null;
        return {
          name: "submit_plan",
          label: "Submit plan",
          description: "Submit a proposed approach and ordered steps for the user's review.",
          parameters: Type.Object({
            proposal: Type.String({ minLength: 1, maxLength: 12000 }),
            steps: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), {
              minItems: 1,
              maxItems: 32,
            }),
          }),
          async execute(_callId, params) {
            const { proposal, steps } = params as { proposal: string; steps: string[] };
            const next = await change(sessionKey, (current) =>
              submitPlan(current, state.revision, proposal, steps),
            );
            api.logger.info(`planning proposal session=${sessionKey} revision=${next.revision}`);
            return jsonResult({
              phase: next.phase,
              revision: next.revision,
              message: "Proposal submitted. End this turn and wait for the user's decision.",
            });
          },
        };
      },
      { name: "submit_plan" },
    );
  },
});
