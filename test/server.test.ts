import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findModel } from "../src/catalog.js";
import { isPidAlive } from "../src/daemon.js";
import type { InstalledModelEntry } from "../src/installed.js";
import { PingServer } from "../src/server.js";
import type { ExecutionPlan, HardwareProfile } from "../src/types.js";

const mockHw: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M4 Pro",
  cpuCores: 14,
  totalRamGb: 24,
  freeRamGb: 12,
  freeDiskGb: 100,
  gpu: { vendor: "apple", name: "Apple M4 Pro", vramGb: 18, unifiedMemory: true },
};

function makeInstalledEntry(
  family: "qwen4-35b-a3b" | "inkling-2-mini",
  tier: "tiny" | "small" | "medium" | "large",
  dir: string,
  recommended = false,
): InstalledModelEntry {
  const model = findModel("lamq", tier, family);
  return {
    id: family,
    family,
    variant: model.variant,
    model,
    dir,
    context: model.defaultContext,
    recommended,
    isPrimaryForFamily: true,
  };
}

function writeMockOpenAiBackend(dir: string): string {
  const script = path.join(dir, "mock-openai.mjs");
  fs.writeFileSync(
    script,
    `import http from "node:http";
const port = Number(process.argv[2]);
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write('data: {"id":"1","choices":[{"delta":{"reasoning_content":"think"}}]}\\n\\n');
        setTimeout(() => {
          if (res.writableEnded) return;
          res.write('data: {"id":"1","choices":[{"delta":{"content":"pong"}}]}\\n\\n');
          res.write("data: [DONE]\\n\\n");
          res.end();
        }, 30);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-1",
          model: body.model || "qwen4-35b-a3b",
          choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
        }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
`,
  );
  return script;
}

test("PingServer errors cleanly on startup when no models are installed", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-empty-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const server = new PingServer(
    { port: 0, host: "127.0.0.1", home: tmpDir },
    {
      probeHardware: async () => mockHw,
      listInstalledModels: () => [],
    },
  );
  t.after(() => server.stop());

  const { ready } = await server.start();
  await ready;

  const status = server.getStatus();
  assert.equal(status.phase, "error");
  assert.match(status.lastError ?? "", /pingd setup/i);
});

test("PingServer serves /v1/models, /props, /ping/endpoints, SSE /ping/events, and streaming completions on demand", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-srv-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const script = writeMockOpenAiBackend(tmpDir);
  const qwenEntry = makeInstalledEntry("qwen4-35b-a3b", "medium", tmpDir, true);

  const server = new PingServer(
    { port: 0, host: "127.0.0.1", home: tmpDir },
    {
      probeHardware: async () => mockHw,
      listInstalledModels: () => [qwenEntry],
      prepareBackend: async ({ target }) => {
        const plan: ExecutionPlan = {
          family: target.family,
          engine: "lamq",
          tier: "medium",
          variant: qwenEntry.variant,
          model: qwenEntry.model,
          context: 65536,
          device: "mlx",
          reason: "test",
          allowFallback: false,
        };
        return {
          plan,
          hardware: mockHw,
          buildLaunchSpec: (internalPort) => ({
            engine: "lamq",
            command: process.execPath,
            args: [script, String(internalPort)],
            internalPort,
            healthPath: "/health",
            hasNativeProps: false,
          }),
        };
      },
    },
  );
  t.after(() => server.stop());

  const { url, ready } = await server.start();
  await ready;

  // Starts idle with 0 models loaded, / serves dashboard, /health is 200.
  const webRes = await fetch(`${url}/`);
  assert.equal(webRes.status, 200);
  assert.match(webRes.headers.get("content-type") ?? "", /text\/html/);
  const webHtml = await webRes.text();
  assert.match(webHtml, /EventSource\("\/ping\/events"\)/);
  assert.match(webHtml, /\/ping\/endpoints/);

  const hReady = await fetch(`${url}/health`);
  assert.equal(hReady.status, 200);
  const hJson = (await hReady.json()) as any;
  assert.equal(hJson.loaded, false);

  // Open SSE event stream.
  const sseController = new AbortController();
  t.after(() => sseController.abort());
  const sseRes = await fetch(`${url}/ping/events`, { signal: sseController.signal });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body!.getReader();
  const firstChunk = new TextDecoder().decode((await sseReader.read()).value);
  assert.match(firstChunk, /event: status/);

  // Verify /v1/models + /props + /ping/endpoints
  const modelsBody = (await (await fetch(`${url}/v1/models`)).json()) as any;
  assert.equal(modelsBody.data.length, 1);
  assert.equal(modelsBody.data[0].id, "qwen4-35b-a3b");
  assert.equal(modelsBody.data[0].max_model_len, 65536);
  assert.equal(modelsBody.data[0].meta.state, "unloaded");

  const propsBody = (await (await fetch(`${url}/props`)).json()) as any;
  assert.equal(propsBody.default_generation_settings.n_ctx, 65536);
  assert.equal(propsBody.chat_template_caps.supports_reasoning_effort, true);

  const endpointsCfg = (await (await fetch(`${url}/ping/endpoints`)).json()) as any;
  assert.equal(endpointsCfg.providers.ping.api, "openai-completions");
  assert.equal(endpointsCfg.providers.ping.baseUrl, `${url}/v1`);
  assert.equal(endpointsCfg.providers.ping.models[0].id, "qwen4-35b-a3b");
  assert.equal(endpointsCfg.providers.ping.models[0].contextWindow, 65536);

  // Non-streaming completion triggers on-demand load
  const compRes = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen4-35b-a3b", messages: [{ role: "user", content: "ping" }] }),
  });
  assert.equal(compRes.status, 200);
  const compJson = (await compRes.json()) as any;
  assert.equal(compJson.choices[0].message.content, "pong");

  // Streaming SSE completion uses already-loaded backend
  const streamRes = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b",
      stream: true,
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  assert.equal(streamRes.status, 200);
  const streamText = await streamRes.text();
  assert.match(streamText, /"reasoning_content":"think"/);
  assert.match(streamText, /"content":"pong"/);
  assert.match(streamText, /\[DONE\]/);
});

test("PingServer queues overlapping single-stream LAMQ POSTs and retries transient 503 model-is-busy", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-queue-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const script = path.join(tmpDir, "mock-strict-lamq.mjs");
  fs.writeFileSync(
    script,
    `import http from "node:http";
const port = Number(process.argv[2]);
let inFlight = false;
let transientBusyRemaining = 2;
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (inFlight || transientBusyRemaining > 0) {
        if (transientBusyRemaining > 0) transientBusyRemaining--;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "model is busy", type: "server_overloaded", code: 503 }));
        return;
      }
      inFlight = true;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      setTimeout(() => {
        inFlight = false;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-q",
          choices: [{ index: 0, message: { role: "assistant", content: "echo:" + body.messages[0].content } }],
        }));
      }, 60);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
`,
  );

  const qwenEntry = makeInstalledEntry("qwen4-35b-a3b", "medium", tmpDir, true);
  const server = new PingServer(
    { port: 0, host: "127.0.0.1", home: tmpDir },
    {
      probeHardware: async () => mockHw,
      listInstalledModels: () => [qwenEntry],
      prepareBackend: async () => ({
        plan: {
          family: "qwen4-35b-a3b",
          engine: "lamq",
          tier: "medium",
          variant: qwenEntry.variant,
          model: qwenEntry.model,
          context: 65536,
          device: "mlx",
          reason: "test",
          allowFallback: false,
        },
        hardware: mockHw,
        buildLaunchSpec: (internalPort) => ({
          engine: "lamq",
          command: process.execPath,
          args: [script, String(internalPort)],
          internalPort,
          healthPath: "/health",
          hasNativeProps: false,
        }),
      }),
    },
  );
  t.after(() => server.stop());

  const { url, ready } = await server.start();
  await ready;

  const send = (content: string) =>
    fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen4-35b-a3b", messages: [{ role: "user", content }] }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  const [r1, r2] = await Promise.all([send("first"), send("second")]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.choices[0].message.content, "echo:first");
  assert.equal(r2.body.choices[0].message.content, "echo:second");

  const statusRes = (await (await fetch(`${url}/ping/status`)).json()) as any;
  assert.equal(statusRes.activity.active, 0);
  assert.equal(statusRes.activity.queued, 0);
  assert.equal(statusRes.activity.total, 2);
  assert.equal(statusRes.activity.recent[0].state, "done");
  assert.equal(statusRes.activity.recent[0].statusCode, 200);
});

test("PingServer scheduler loads on demand, retains active model, drains before switching, rejects uninstalled models, and unloads on idle", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-sched-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const eventLogFile = path.join(tmpDir, "events.log");
  const script = path.join(tmpDir, "mock-model-backend.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import http from "node:http";
const port = Number(process.argv[2]);
const family = process.argv[3];
const logFile = process.argv[4];
const log = (ev) => fs.appendFileSync(logFile, ev + "\\n");
log("start:" + family + ":" + process.pid);
process.on("SIGTERM", () => {
  log("stop:" + family + ":" + process.pid);
  process.exit(0);
});
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", family }));
    return;
  }
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const delay = body.messages?.[0]?.content === "slow" ? 180 : 20;
      log("req_start:" + family + ":" + body.messages?.[0]?.content);
      setTimeout(() => {
        log("req_done:" + family + ":" + body.messages?.[0]?.content);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "cmpl-" + family,
          model: family,
          choices: [{ index: 0, message: { role: "assistant", content: family + ":" + process.pid + ":" + body.messages?.[0]?.content } }],
        }));
      }, delay);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
`,
  );

  const qwenEntry = makeInstalledEntry("qwen4-35b-a3b", "medium", tmpDir, true);
  const inklingEntry = makeInstalledEntry("inkling-2-mini", "medium", tmpDir, false);
  const prepareCalls: string[] = [];

  const server = new PingServer(
    { port: 0, host: "127.0.0.1", home: tmpDir, idleTimeoutMs: 450 },
    {
      probeHardware: async () => mockHw,
      listInstalledModels: () => [qwenEntry, inklingEntry],
      prepareBackend: async ({ target }) => {
        prepareCalls.push(target.family);
        const model = findModel("lamq", "medium", target.family);
        const plan: ExecutionPlan = {
          family: target.family,
          engine: "lamq",
          tier: "medium",
          variant: model.variant,
          model,
          context: model.defaultContext,
          device: "mlx",
          reason: "test",
          allowFallback: false,
        };
        return {
          plan,
          hardware: mockHw,
          buildLaunchSpec: (internalPort) => ({
            engine: "lamq",
            command: process.execPath,
            args: [script, String(internalPort), target.family, eventLogFile],
            internalPort,
            healthPath: "/health",
            hasNativeProps: false,
          }),
        };
      },
    },
  );
  t.after(() => server.stop());

  const { url, ready } = await server.start();
  await ready;

  // 1. Starts idle with nothing loaded and both installed models advertised.
  const initialStatus = (await (await fetch(`${url}/ping/status`)).json()) as any;
  assert.equal(initialStatus.phase, "idle");
  assert.equal(initialStatus.ready, true);
  assert.equal(initialStatus.loaded, false);
  assert.equal(prepareCalls.length, 0);

  const endpointsCfg = (await (await fetch(`${url}/ping/endpoints`)).json()) as any;
  assert.equal(endpointsCfg.providers.ping.models.length, 2);

  const chat = (model: string, content: string) =>
    fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content }] }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  // 2. First request for inkling loads inkling on demand.
  const ink1 = await chat("inkling-2-mini", "first");
  assert.equal(ink1.status, 200);
  const inkPid = (ink1.body.choices[0].message.content as string).split(":")[1]!;

  // 3. Second request for inkling retains the exact same loaded process.
  const ink2 = await chat("inkling-2-mini", "second");
  assert.equal(ink2.status, 200);
  assert.equal(ink2.body.choices[0].message.content, `inkling-2-mini:${inkPid}:second`);
  assert.deepEqual(prepareCalls, ["inkling-2-mini"]);

  // 4. Overlapping switch: start slow inkling request, then request qwen4 mid-flight.
  const slowInkPromise = chat("inkling-2-mini", "slow");
  await new Promise((r) => setTimeout(r, 45));
  const qwen1Promise = chat("qwen4-35b-a3b", "after-switch");

  const [slowInk, qwen1] = await Promise.all([slowInkPromise, qwen1Promise]);
  assert.equal(slowInk.status, 200);
  assert.equal(slowInk.body.choices[0].message.content, `inkling-2-mini:${inkPid}:slow`);
  assert.equal(qwen1.status, 200);
  const qwenPid = (qwen1.body.choices[0].message.content as string).split(":")[1]!;

  const events = fs.readFileSync(eventLogFile, "utf8").trim().split(/\r?\n/);
  const inkDoneIdx = events.indexOf("req_done:inkling-2-mini:slow");
  const qwenStartIdx = events.indexOf(`start:qwen4-35b-a3b:${qwenPid}`);
  if (process.platform === "win32") {
    // Windows terminates child processes without delivering POSIX SIGTERM handlers.
    assert.ok(inkDoneIdx >= 0 && qwenStartIdx > inkDoneIdx);
    assert.equal(isPidAlive(Number(inkPid)), false);
  } else {
    const inkStopIdx = events.indexOf(`stop:inkling-2-mini:${inkPid}`);
    assert.ok(inkDoneIdx >= 0 && inkStopIdx > inkDoneIdx && qwenStartIdx > inkStopIdx);
  }

  // 5. Second request for qwen4 retains the exact same loaded process.
  const qwen2 = await chat("qwen4-35b-a3b", "retained");
  assert.equal(qwen2.status, 200);
  assert.equal(qwen2.body.choices[0].message.content, `qwen4-35b-a3b:${qwenPid}:retained`);

  // 6. Uninstalled variant or unknown model returns 404 without disrupting qwen4.
  const missingVar = await chat("inkling-2-mini:3.9gb", "hi");
  assert.equal(missingVar.status, 404);
  const unknown = await chat("does-not-exist", "hi");
  assert.equal(unknown.status, 404);

  // 7. Idle timeout automatically unloads qwen4 back to idle.
  await new Promise((r) => setTimeout(r, 1500));
  const idleStatus = (await (await fetch(`${url}/ping/status`)).json()) as any;
  assert.equal(idleStatus.phase, "idle");
  assert.equal(idleStatus.loaded, false);
});
