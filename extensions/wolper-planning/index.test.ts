import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { SessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { describe, it, expect, vi } from "vitest";
import plugin from "./index.js";

const env = vi.hoisted(() => ({ entry: undefined as SessionEntry | undefined }));
vi.mock("openclaw/plugin-sdk/session-store-runtime", () => ({
  getSessionEntry: () => env.entry,
  patchSessionEntry: async ({
    update,
    fallbackEntry,
  }: {
    fallbackEntry?: SessionEntry;
    update: (entry: SessionEntry) => Partial<SessionEntry> | null;
  }) => {
    env.entry ??= fallbackEntry;
    if (!env.entry) return null;
    Object.assign(env.entry, await update(env.entry));
    return structuredClone(env.entry);
  },
}));

describe("bundled planning plugin", () => {
  it("persists one proposal and keeps the same running turn restricted after approval", async () => {
    env.entry = {
      sessionId: "session-1",
      updatedAt: 1,
      pluginExtensions: { unrelated: { existing: true } },
    };
    const api = {
      config: { session: { mainKey: "home" } },
      session: {
        state: { registerSessionExtension: vi.fn() },
        controls: { registerSessionAction: vi.fn() },
      },
      registerTrustedToolPolicy: vi.fn(),
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn(),
      logger: { info: vi.fn() },
      runContext: { setRunContext: vi.fn(), getRunContext: vi.fn() },
    };
    plugin.register(api as unknown as OpenClawPluginApi);
    expect(api.registerCommand.mock.calls[0][0].name).toBe("plan");
    const ctx = { sessionKey: "agent:main:planning", runId: "turn" };
    const transition = api.session.controls.registerSessionAction.mock.calls.find(
      ([a]) => a.id === "transition",
    )![0].handler;
    const action = (name: string, rev: number, id: string | null) =>
      transition({ ...ctx, payload: { action: name, revision: rev, plan_id: id } });
    const draft = (await action("enter", 0, null)).result;
    const hook = api.on.mock.calls.find(([name]) => name === "before_prompt_build")![1];
    expect(hook({}, ctx).prependSystemContext).toContain("submit_plan");
    expect(api.runContext.setRunContext).toHaveBeenCalled();
    const guard = api.registerTrustedToolPolicy.mock.calls[0][0].evaluate;
    expect(guard({ toolName: "write" }, ctx)?.block).toBe(true);
    expect(guard({ toolName: "read" }, ctx)).toBeUndefined();
    const tool = api.registerTool.mock.calls[0][0](ctx);
    await tool.execute("call", { proposal: "Change a file", steps: ["Read", "Write"] });
    const feedback = (await action("revise", draft.revision + 1, draft.plan_id)).result;
    expect(hook({}, ctx).prependSystemContext).toMatch(/requested changes/i);
    expect(guard({ toolName: "exec" }, { ...ctx, runId: "feedback" })?.block).toBe(true);
    const replacement = api.registerTool.mock.calls[0][0](ctx);
    await replacement.execute("revision", {
      proposal: "Change the revised file",
      steps: ["Read", "Write"],
    });
    const revision = feedback.revision + 1;
    expect(
      (
        await transition({
          ...ctx,
          sessionBusy: true,
          payload: { action: "approve", revision, plan_id: draft.plan_id },
        })
      ).ok,
    ).toBe(false);
    const approved = (await action("approve", revision, draft.plan_id)).result;
    expect(
      (
        await transition({
          ...ctx,
          sessionBusy: true,
          payload: { action: "approve", revision, plan_id: draft.plan_id },
        })
      ).result,
    ).toEqual(approved);
    expect(approved.phase).toBe("approved");
    const declared = api.session.state.registerSessionExtension.mock.calls[0][0];
    expect(declared.project({ ...ctx, state: approved }).execution_admitted).toBe(false);
    expect(
      declared.project({ ...ctx, state: approved, admittedExecutionKey: approved.execution_id })
        .execution_admitted,
    ).toBe(true);
    expect(approved.execution_id.startsWith(declared.approvedExecution.keyPrefix)).toBe(true);
    expect(declared.approvedExecution.currentKey(approved, ctx.sessionKey)).toBe(
      approved.execution_id,
    );
    expect(declared.approvedExecution.currentKey(draft, ctx.sessionKey)).toBeUndefined();
    expect((await action("approve", revision, draft.plan_id)).result).toEqual(approved);
    expect(env.entry.pluginExtensions?.unrelated).toEqual({ existing: true });
    api.runContext.getRunContext.mockReturnValue(true);
    expect(guard({ toolName: "write" }, ctx)?.block).toBe(true);
    api.runContext.getRunContext.mockReturnValue(undefined);
    expect(guard({ toolName: "write" }, { ...ctx, runId: "execution" })).toBeUndefined();
    expect(api.registerTool.mock.calls[0][0](ctx)).toBeNull();
    expect((await action("cancel", revision, draft.plan_id)).ok).toBe(false);
    const status = api.session.controls.registerSessionAction.mock.calls.find(
      ([a]) => a.id === "status",
    )![0].handler;
    // Previously saved Main proposals must be inert even before an operator clears them.
    for (const sessionKey of [
      "agent:main:main",
      "main",
      "global",
      "agent:ops:main",
      "agent:ops:home",
      "home",
    ]) {
      const main = { sessionKey, runId: "heartbeat" };
      env.entry.pluginExtensions!["wolper-planning"] = { plan: feedback };
      expect((await status(main)).ok, sessionKey).toBe(false);
      expect(declared.project({ ...main, state: feedback })).toBeUndefined();
      expect(declared.requiresManagedTools(feedback, sessionKey)).toBe(false);
      expect(declared.approvedExecution.currentKey(approved, sessionKey)).toBeUndefined();
      expect(hook({}, main)).toBeUndefined();
      expect(guard({ toolName: "exec" }, main)).toBeUndefined();
      expect(api.registerTool.mock.calls[0][0](main)).toBeNull();
      for (const name of ["enter", "approve", "revise", "cancel"]) {
        const result = await transition({
          ...main,
          payload: { action: name, revision: feedback.revision, plan_id: feedback.plan_id },
        });
        expect(result).toMatchObject({
          ok: false,
          code: "CONFLICT",
          error: expect.stringContaining("Main"),
        });
      }
    }
    env.entry = undefined;
    expect((await status(ctx)).result.phase).toBe("off");
    expect((await action("enter", 0, null)).result.phase).toBe("planning");
  });
});
