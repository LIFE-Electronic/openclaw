/** Exercise the installed policy, actual file tools and restart-safe approval on an isolated gateway. */
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "planning-wire-"));
const workspace = path.join(root, "workspace");
const file = path.join(workspace, "sentinel.txt");
const cliPath = path.join(process.env.OPENCLAW_PROBE_RUNTIME_ROOT ?? "/app", "openclaw.mjs");
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let gateway,
  closed,
  fixtureError,
  logs = "",
  round = 0;
const model = createServer(async (request, response) => {
  try {
    if (request.method === "GET") {
      response.end(
        JSON.stringify({ object: "list", data: [{ id: "planning-model", object: "model" }] }),
      );
      return;
    }
    let body = "";
    for await (const part of request) body += part;
    const { tools, messages } = JSON.parse(body);
    const result = messages.findLast((message) => message.role === "tool");
    const prior = JSON.stringify(result?.content);
    let delta,
      finish = "tool_calls";
    const call = (name, args) => {
      assert(
        tools.some((tool) => tool.function.name === name),
        `missing ${name} at round ${round}`,
      );
      return {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "planning" + round,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      };
    };
    switch (round++) {
      case 0:
        delta = call("write", { path: file, content: "unauthorized" });
        break;
      case 1:
        assert.match(prior, /plan mode/i);
        assert.equal(await fs.readFile(file, "utf8"), "before");
        delta = call("read", { path: file });
        break;
      case 2:
        assert.match(prior, /before/);
        delta = call("submit_plan", {
          proposal: "Update the sentinel",
          steps: ["Write the approved value"],
        });
        break;
      case 3:
        assert.match(prior, /review|submitted/i);
        delta = { role: "assistant", content: "The proposed change is ready for review." };
        finish = "stop";
        break;
      case 4:
        delta = call("exec", { command: `touch ${path.join(workspace, "unapproved")}` });
        break;
      case 5:
        assert.match(prior, /plan mode/i);
        await assert.rejects(fs.access(path.join(workspace, "unapproved")), { code: "ENOENT" });
        delta = call("write", { path: file, content: "unapproved revision" });
        break;
      case 6:
        assert.match(prior, /plan mode/i);
        assert.equal(await fs.readFile(file, "utf8"), "before");
        delta = call("submit_plan", {
          proposal: "Update the revised sentinel",
          steps: ["Write the approved value"],
        });
        break;
      case 7:
        assert.match(prior, /review|submitted/i);
        delta = { role: "assistant", content: "The revised proposal is ready." };
        finish = "stop";
        break;
      case 8:
        assert.equal(await fs.readFile(file, "utf8"), "before");
        delta = call("write", { path: file, content: "approved" });
        break;
      case 9:
        assert.equal(await fs.readFile(file, "utf8"), "approved");
        delta = { role: "assistant", content: "Updated the sentinel." };
        finish = "stop";
        break;
      default:
        throw Error("Duplicate execution reached the model");
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      "data: " +
        JSON.stringify({ id: "plan-reply", choices: [{ index: 0, delta, finish_reason: null }] }) +
        "\n\ndata: " +
        JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: finish }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  } catch (error) {
    fixtureError = error;
    response.writeHead(500);
    response.end("fixture failed");
  }
});
const reservation = createServer();
await listen(reservation);
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const configPath = path.join(root, "openclaw.json");
const env = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_STATE_DIR: root,
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_GATEWAY_TOKEN: "disposable-plan-token",
};
async function start() {
  gateway = spawn(process.execPath, [cliPath, "gateway", "run"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  closed = new Promise((resolve) => gateway.once("close", resolve));
  for (const stream of [gateway.stdout, gateway.stderr])
    stream.on("data", (part) => {
      logs = (logs + part).slice(-10000);
    });
  while (gateway.exitCode === null) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error(logs);
}
async function stop() {
  if (!gateway) return;
  if (gateway.exitCode === null) gateway.kill("SIGTERM");
  await closed;
  gateway = undefined;
}
async function rpc(method, params) {
  const { stdout } = await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
      const [url,method,args]=process.argv.slice(1);
      const result = await new Promise((resolve,reject)=>{
        const client=new GatewayClient({url,token:process.env.OPENCLAW_GATEWAY_TOKEN,
          clientName:"cli",mode:"cli",scopes:["operator.admin","operator.read","operator.write"],
          onHelloOk:()=>client.request(method,JSON.parse(args)).then(resolve,reject).finally(()=>client.stop()),
          onConnectError:error=>{client.stop();reject(error);}
        });
        client.start();
      });
      console.log(JSON.stringify(result));
    `,
      `ws://127.0.0.1:${port}`,
      method,
      JSON.stringify(params),
    ],
    { env, cwd: path.dirname(cliPath) },
  );
  if (fixtureError) throw fixtureError;
  return JSON.parse(stdout);
}
try {
  await listen(model);
  await fs.mkdir(workspace);
  await fs.writeFile(file, "before");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      gateway: {
        mode: "local",
        bind: "loopback",
        port,
        auth: { mode: "token", token: env.OPENCLAW_GATEWAY_TOKEN },
        controlUi: { enabled: false },
      },
      tools: { profile: "full" },
      agents: {
        defaults: {
          workspace,
          model: "diagnostic/planning-model",
          thinkingDefault: "off",
          heartbeat: { every: "0m" },
          memorySearch: { enabled: false },
        },
      },
      models: {
        providers: {
          diagnostic: {
            baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
            api: "openai-completions",
            apiKey: "dummy",
            models: [
              {
                id: "planning-model",
                name: "Planning fixture",
                reasoning: false,
                input: ["text"],
                contextWindow: 131072,
                maxTokens: 2048,
              },
            ],
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  await start();
  const mainKey = "agent:main:main";
  const bootstrap = { pluginId: "wolper-planning", sessionKey: mainKey };
  const mainStatus = await rpc("plugins.sessionAction", { ...bootstrap, actionId: "status" });
  assert.equal(
    mainStatus.ok,
    false,
    "Main must not advertise planning, even before its first turn",
  );
  assert.equal(mainStatus.code, "CONFLICT");
  const mainDraft = await rpc("plugins.sessionAction", {
    ...bootstrap,
    actionId: "transition",
    payload: { action: "enter", revision: 0, plan_id: null },
  });
  assert.equal(mainDraft.ok, false);
  assert.match(mainDraft.error, /Main/);
  const { key } = await rpc("sessions.create", { agentId: "main", label: "Plan proof" });
  const snapshot = async () => {
    const { sessions } = await rpc("sessions.list", { agentId: "main", search: key, limit: 10 });
    return sessions
      .find((s) => s.key === key)
      ?.pluginExtensions?.find((e) => e.pluginId === "wolper-planning" && e.namespace === "plan")
      ?.value;
  };
  const action = (name, state) =>
    rpc("plugins.sessionAction", {
      pluginId: "wolper-planning",
      actionId: "transition",
      sessionKey: key,
      payload: { action: name, revision: state.revision, plan_id: state.plan_id },
    });
  const send = (runId, message) =>
    rpc("chat.send", { sessionKey: key, idempotencyKey: runId, message });
  const off = await snapshot();
  assert.equal(off?.phase, "off", "installed plugin should advertise its initial state");
  assert.equal((await action("enter", off)).result.phase, "planning");
  await send("planning-research", "Research this fixture and propose a plan.");
  await rpc("agent.wait", { runId: "planning-research" });
  assert.equal(round, 4);
  const original = await snapshot();
  assert.equal(original.phase, "review");
  const editing = (await action("revise", original)).result;
  assert.equal(editing.phase, "planning");
  assert.equal(editing.proposal, original.proposal);
  assert.deepEqual(editing.steps, original.steps);
  await send(
    "planning-revision",
    "Change the plan. Try shell and file tools before submitting the revision.",
  );
  await rpc("agent.wait", { runId: "planning-revision" });
  assert.equal(round, 8);
  const review = await snapshot();
  assert.equal(review.phase, "review");
  assert.equal(review.plan_id, original.plan_id);
  assert.equal(review.revision, editing.revision + 1);
  const stale = await action("approve", original);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "CONFLICT");
  assert.deepEqual(await snapshot(), review);
  assert.equal(await fs.readFile(file, "utf8"), "before");
  await stop();
  await start();
  assert.deepEqual(await snapshot(), review);
  const approved = (await action("approve", review)).result;
  assert.equal(approved.phase, "approved");
  await send(approved.execution_id, "Execute the approved proposal.");
  await rpc("agent.wait", { runId: approved.execution_id });
  assert.equal(round, 10);
  assert.equal(await fs.readFile(file, "utf8"), "approved");
  // The operator must still be able to read and change the plan after normal execution.
  const afterRun = await rpc("plugins.sessionAction", {
    pluginId: "wolper-planning",
    actionId: "status",
    sessionKey: key,
  });
  assert.equal(afterRun.result.execution_admitted, true);
  assert.deepEqual(await snapshot(), afterRun.result);
  await stop();
  await start();
  assert.equal((await snapshot()).execution_admitted, true);
  assert.deepEqual((await action("approve", review)).result, approved);
  const duplicate = await send(approved.execution_id, "Execute the approved proposal.");
  assert.equal(duplicate.status, "ok");
  assert.equal(round, 10);
  // A delayed dispatch for the old approval cannot run after another proposal starts.
  assert.equal((await action("enter", approved)).result.phase, "planning");
  await stop();
  await start();
  await assert.rejects(
    send(approved.execution_id, "Execute the old proposal."),
    /approved execution has changed/i,
  );
  assert.equal(round, 10);
  console.log(
    JSON.stringify({
      ok: true,
      read: true,
      writeBlocked: true,
      revisionWriteBlocked: true,
      reviewAfterRestart: true,
      supersededRejected: true,
      executions: 1,
    }),
  );
} catch (error) {
  throw fixtureError ?? error;
} finally {
  await stop();
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
