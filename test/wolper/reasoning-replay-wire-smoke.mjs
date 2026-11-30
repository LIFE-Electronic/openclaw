/** Exercise the installed Responses client and its transcript on three isolated local turns. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "responses-replay-"));
const session = randomUUID();
const model = "gpt-5.5";
const ciphertext = "gAAAAA-fixture-AI" + "za" + "Q".repeat(48) + "ABCD";
const damaged = "gAAAAA-fixture…ABCD";
let calls = 0;
let failure;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/responses");
    let bytes = "";
    for await (const part of req) bytes += part;
    const { input, model: requested } = JSON.parse(bytes);
    assert.equal(requested, model);
    const round = ++calls;
    const history = input.filter((item) => item.type === "reasoning");
    if (round > 1) {
      assert.equal(history.find((item) => item.id === "rs_1")?.encrypted_content, ciphertext);
      assert(JSON.stringify(input).includes("fixture answer 1"));
    }
    if (round === 3) {
      assert(!history.some((item) => item.id === "rs_2" || item.encrypted_content === damaged));
      assert(JSON.stringify(input).includes("fixture answer 2"));
    }
    assert(round <= 3);
    const reason = {
      type: "reasoning",
      id: "rs_" + round,
      summary: [],
      encrypted_content: ciphertext,
    };
    const part = { type: "output_text", text: "fixture answer " + round, annotations: [] };
    const message = {
      type: "message",
      id: "msg_" + round,
      role: "assistant",
      status: "completed",
      content: [part],
    };
    const response = {
      object: "response",
      id: "resp_" + round,
      model,
      status: "completed",
      created_at: Math.floor(Date.now() / 1000),
      output: [reason, message],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    };
    const events = [
      { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...reason, encrypted_content: null },
      },
      { type: "response.output_item.done", output_index: 0, item: reason },
      { type: "response.output_item.added", output_index: 1, item: { ...message, content: [] } },
      {
        type: "response.content_part.added",
        output_index: 1,
        content_index: 0,
        part: { ...part, text: "" },
      },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: part.text },
      { type: "response.output_item.done", output_index: 1, item: message },
      { type: "response.completed", response },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      events
        .map(
          (e, sequence_number) =>
            "event: " + e.type + "\ndata: " + JSON.stringify({ ...e, sequence_number }) + "\n\n",
        )
        .join(""),
    );
  } catch (error) {
    failure = error;
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: { code: "invalid_encrypted_content", message: "Invalid fixture replay" },
      }),
    );
  }
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  const config = path.join(root, "openclaw.json");
  await fs.writeFile(
    config,
    JSON.stringify({
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: {
        defaults: {
          workspace,
          model: { primary: "bluehouse-openai/" + model },
          thinkingDefault: "high",
          skipBootstrap: true,
        },
      },
      models: {
        providers: {
          "bluehouse-openai": {
            api: "openai-responses",
            apiKey: "fixture-only",
            request: { allowPrivateNetwork: true },
            baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
            models: [
              {
                id: model,
                name: "Fixture",
                reasoning: true,
                input: ["text"],
                contextWindow: 64000,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
    }),
  );
  const cli = path.join(process.env.OPENCLAW_PROBE_RUNTIME_ROOT ?? "/app", "openclaw.mjs");
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_AGENT_DIR: path.join(root, "agents/main/agent"),
    PI_CODING_AGENT_DIR: path.join(root, "agents/main/agent"),
  };
  async function turn(n) {
    const { stdout } = await exec(
      process.execPath,
      [
        cli,
        "agent",
        "--local",
        "--agent",
        "main",
        "--session-id",
        session,
        "--message",
        "Fixture turn " + n,
        "--json",
      ],
      { env, maxBuffer: 8 * 1024 * 1024 },
    ).catch((error) => {
      throw failure ?? error;
    });
    if (failure) throw failure;
    assert.equal(calls, n);
    assert(stdout.includes("fixture answer " + n));
  }
  await turn(1);
  await turn(2);
  // The sessions directory also contains maintenance records. Only the
  // transcript of the session explicitly selected by the CLI belongs to this fixture.
  const file = path.join(root, "agents/main/sessions", session + ".jsonl");
  const rows = (await fs.readFile(file, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  // Simulate one legacy row in this disposable fixture. Opening a new CLI process
  // then proves reload and replay without modifying durable user conversations.
  let seen = 0;
  for (const row of rows) {
    for (const block of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (block.type !== "thinking" || !block.thinkingSignature) continue;
      const item = JSON.parse(block.thinkingSignature);
      assert.equal(item.encrypted_content, ciphertext);
      if (item.id === "rs_2") {
        item.encrypted_content = damaged;
        block.thinkingSignature = JSON.stringify(item);
      }
      seen++;
    }
  }
  assert.equal(seen, 2);
  await fs.writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  await turn(3);
  assert((await fs.readFile(file, "utf8")).includes(damaged));
  console.log(
    JSON.stringify({
      ok: true,
      provider: "bluehouse-openai",
      turns: calls,
      ciphertextPreserved: true,
      damagedItemSkipped: true,
      visibleHistoryPreserved: true,
      storedHistoryPreserved: true,
    }),
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { force: true, recursive: true });
}
