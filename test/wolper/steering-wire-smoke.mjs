/** Verify the installed chat runner using a real gated tool and loopback model. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "steering-wire-"));
process.env.OPENCLAW_STATE_DIR = root;
const workspace = path.join(root, "workspace");
const token = "isolated-steering-fixture";
const sessionKey = "agent:main:main";
const runId = "steering-wire-run";
const correction = "Use currency marker EUR-421";
const params = { sessionKey, runId, clientMessageId: "wire-steer", message: correction };
const events = [];
let client,
  child,
  childClosed,
  modelRounds = 0,
  executions = 0,
  modelError,
  logs = "";
const toolStarted = Promise.withResolvers();
const release = Promise.withResolvers();
const completed = Promise.withResolvers();
const model = http.createServer(async (req, res) => {
  try {
    if (req.url === "/gate") {
      executions++;
      toolStarted.resolve();
      await release.promise;
      res.end("TOOL_RESULT_42");
      return;
    }
    if (req.method === "GET") {
      res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    modelRounds++;
    let delta, finish;
    if (modelRounds === 1) {
      const command = "curl --silent --fail http://127.0.0.1:" + model.address().port + "/gate";
      delta = {
        role: "assistant",
        content: "Reading the report.",
        tool_calls: [
          {
            index: 0,
            id: "gate",
            type: "function",
            function: { name: "exec", arguments: JSON.stringify({ command, yieldMs: 10000 }) },
          },
        ],
      };
      finish = "tool_calls";
    } else {
      assert.equal(modelRounds, 2);
      assert.match(JSON.stringify(messages.filter((m) => m.role === "tool")), /TOOL_RESULT_42/);
      assert.equal(
        messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(correction))
          .length,
        1,
      );
      delta = { role: "assistant", content: "The total is EUR-421." };
      finish = "stop";
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      ]
        .map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
        .join("") + "data: [DONE]\n\n",
    );
  } catch (error) {
    modelError = error;
    toolStarted.resolve();
    completed.resolve();
    res.writeHead(500);
    res.end("fixture failed");
  }
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const portReservation = http.createServer();
const port = await listen(portReservation);
await new Promise((resolve) => portReservation.close(resolve));
const cwd = process.env.OPENCLAW_PROBE_RUNTIME_ROOT ?? "/app";
const env = {
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  HOME: root,
  OPENCLAW_STATE_DIR: root,
  OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_GATEWAY_TOKEN: token,
};
try {
  const mockPort = await listen(model);
  await fs.mkdir(workspace);
  await fs.writeFile(
    env.OPENCLAW_CONFIG_PATH,
    JSON.stringify({
      gateway: {
        mode: "local",
        bind: "loopback",
        port,
        auth: { mode: "token", token },
        controlUi: { enabled: false },
      },
      tools: { profile: "full", exec: { host: "gateway", security: "full", ask: "off" } },
      agents: {
        defaults: {
          workspace,
          model: "diagnostic/fixture",
          thinkingDefault: "off",
          heartbeat: { every: "0m" },
          memorySearch: { enabled: false },
        },
      },
      models: {
        providers: {
          diagnostic: {
            baseUrl: "http://127.0.0.1:" + mockPort + "/v1",
            api: "openai-completions",
            apiKey: "fixture",
            models: [
              {
                id: "fixture",
                name: "Steering fixture",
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
  child = spawn(process.execPath, [path.join(cwd, "openclaw.mjs"), "gateway", "run"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  childClosed = once(child, "close");
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      logs = (logs + data).slice(-6000);
    });
  while (child.exitCode === null) {
    try {
      if ((await fetch("http://127.0.0.1:" + port + "/health")).ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(child.exitCode, null, logs);
  const hello = Promise.withResolvers();
  client = new GatewayClient({
    url: "ws://127.0.0.1:" + port,
    token,
    clientName: "cli",
    mode: "cli",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onHelloOk: hello.resolve,
    onConnectError: hello.reject,
    onEvent: (event) => {
      const p = event.payload;
      if (p?.runId !== runId) return;
      events.push(event);
      if (event.event === "chat" && ["final", "error", "aborted"].includes(p.state))
        completed.resolve();
    },
  });
  client.start();
  assert((await hello.promise).features.methods.includes("chat.steer"));
  await client.request("sessions.messages.subscribe", { key: sessionKey });
  await client.request("chat.send", {
    sessionKey,
    idempotencyKey: runId,
    message: "Read the report and give the total.",
  });
  await Promise.race([toolStarted.promise, completed.promise]);
  if (modelError) throw modelError;
  assert.equal(
    executions,
    1,
    JSON.stringify(events.map((e) => [e.event, e.payload.stream, e.payload.state])),
  );
  for (let i = 0; i < 2; i++)
    assert.equal((await client.request("chat.steer", params)).status, "pending");
  release.resolve();
  await completed.promise;
  if (modelError) throw modelError;
  const boundary = events.findIndex((e) => e.event === "agent" && e.payload.stream === "steer");
  assert(boundary >= 0, "missing committed steer event");
  const continuation = events
    .slice(boundary + 1)
    .find((e) => e.event === "chat" && e.payload.state === "final");
  assert.equal(continuation?.payload.afterSteerId, params.clientMessageId);
  assert.match(JSON.stringify(continuation.payload.message), /EUR-421/);
  assert.doesNotMatch(JSON.stringify(continuation.payload.message), /Reading the report/);
  assert.equal((await client.request("chat.steer", params)).status, "delivered");
  // The persisted companion may arrive after the next stream segment.
  const history = await client.request("chat.history", { sessionKey });
  assert(
    history.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.__openclaw?.afterSteerId === params.clientMessageId &&
        message.__openclaw.runId === runId,
    ),
  );
  assert.equal(executions, 1);
  assert.equal(modelRounds, 2);
  console.log(
    JSON.stringify({
      ok: true,
      toolExecutions: executions,
      modelRequests: modelRounds,
      sameRun: true,
      orderedContinuation: true,
    }),
  );
} finally {
  release.resolve();
  client?.stop();
  if (child && child.exitCode === null) child.kill("SIGTERM");
  if (childClosed) await childClosed;
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
