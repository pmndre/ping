import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findModel } from "../src/catalog.js";
import { PingServer } from "../src/server.js";
import type { ExecutionPlan, HardwareProfile } from "../src/types.js";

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

test("PingServer serves Pine-compatible /v1/models, /props, /ping/status, SSE /ping/events, and streaming completions", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-srv-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const script = writeMockOpenAiBackend(tmpDir);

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
  const model = findModel("lamq", "tiny", "qwen4-35b-a3b");
  const mockPlan: ExecutionPlan = {
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "tiny",
    variant: model.variant,
    model,
    context: 32768,
    routerMode: "stock",
    device: "mlx",
    reason: "test",
    allowFallback: false,
  };

  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => {
    releasePrepare = resolve;
  });

  const server = new PingServer(
    { port: 0, host: "127.0.0.1", modelId: "qwen4-35b-a3b" },
    {
      prepareBackend: async ({ setPhase, setProgress }) => {
        setPhase("downloading");
        setProgress({
          phase: "downloading",
          label: model.repo,
          bytesDone: 500,
          bytesTotal: 1000,
          filesDone: 1,
          filesTotal: 2,
          speedBps: 100,
          etaSec: 5,
          percent: 50,
        });
        await prepareGate;
        setProgress(undefined);
        return {
          plan: mockPlan,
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

  // While downloading, /health returns 503, / serves the live HTML dashboard, and /ping/status reports progress.
  const webRes = await fetch(`${url}/`);
  assert.equal(webRes.status, 200);
  assert.match(webRes.headers.get("content-type") ?? "", /text\/html/);
  const webHtml = await webRes.text();
  assert.match(webHtml, /EventSource\("\/ping\/events"\)/);

  const hLoading = await fetch(`${url}/health`);
  assert.equal(hLoading.status, 503);

  const sLoading = (await (await fetch(`${url}/ping/status`)).json()) as any;
  assert.equal(sLoading.phase, "downloading");
  assert.equal(sLoading.progress.percent, 50);

  // Open SSE event stream before ready.
  const sseController = new AbortController();
  t.after(() => sseController.abort());
  const sseRes = await fetch(`${url}/ping/events`, { signal: sseController.signal });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body!.getReader();
  const firstChunk = new TextDecoder().decode((await sseReader.read()).value);
  assert.match(firstChunk, /event: status/);

  // Release download and wait for ready.
  releasePrepare();
  await ready;

  const hReady = await fetch(`${url}/health`);
  assert.equal(hReady.status, 200);

  // Verify Pine's lookAt() contract: GET /v1/models + GET /props
  const modelsBody = (await (await fetch(`${url}/v1/models`)).json()) as any;
  assert.equal(modelsBody.data.length, 1);
  assert.equal(modelsBody.data[0].id, "qwen4-35b-a3b");
  assert.equal(modelsBody.data[0].max_model_len, 32768);
  assert.equal(modelsBody.data[0].meta.state, "loaded");

  const propsBody = (await (await fetch(`${url}/props`)).json()) as any;
  assert.equal(propsBody.default_generation_settings.n_ctx, 32768);
  assert.equal(propsBody.chat_template_caps.supports_reasoning_effort, true);
  assert.deepEqual(propsBody.chat_template_caps.reasoning_effort_levels, [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  // Verify Pine-conformant models.json endpoint
  const pineCfg = (await (await fetch(`${url}/ping/pine-config`)).json()) as any;
  assert.equal(pineCfg.providers.ping.api, "openai-completions");
  assert.equal(pineCfg.providers.ping.baseUrl, `${url}/v1`);
  assert.equal(pineCfg.providers.ping.apiKey, "none");
  assert.equal(pineCfg.providers.ping.models[0].id, "qwen4-35b-a3b");
  assert.equal(pineCfg.providers.ping.models[0].contextWindow, 32768);
  assert.equal(pineCfg.providers.ping.models[0].reasoning, true);
  assert.equal(pineCfg.providers.ping.models[0].thinkingLevelMap.off, "none");
  assert.equal(pineCfg.providers.ping.models[0].compat.thinkingFormat, "openai");

  // Non-streaming completion
  const compRes = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen4-35b-a3b", messages: [{ role: "user", content: "ping" }] }),
  });
  assert.equal(compRes.status, 200);
  const compJson = (await compRes.json()) as any;
  assert.equal(compJson.choices[0].message.content, "pong");

  // Streaming SSE completion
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
  const model = findModel("lamq", "medium", "qwen4-35b-a3b");
  const mockPlan: ExecutionPlan = {
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "medium",
    variant: model.variant,
    model,
    context: 65536,
    device: "mlx",
    reason: "test",
    allowFallback: false,
  };

  const server = new PingServer(
    { port: 0, host: "127.0.0.1", modelId: "qwen4-35b-a3b" },
    {
      prepareBackend: async () => ({
        plan: mockPlan,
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

  // Fire two overlapping requests simultaneously; first also hits 2 transient 503s.
  const [r1, r2] = await Promise.all([send("first"), send("second")]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.choices[0].message.content, "echo:first");
  assert.equal(r2.body.choices[0].message.content, "echo:second");

  // Status should report tracked request activity accurately.
  const statusRes = (await (await fetch(`${url}/ping/status`)).json()) as any;
  assert.equal(statusRes.activity.active, 0);
  assert.equal(statusRes.activity.queued, 0);
  assert.equal(statusRes.activity.total, 2);
  assert.equal(statusRes.activity.recent.length, 2);
  assert.equal(statusRes.activity.recent[0].state, "done");
  assert.equal(statusRes.activity.recent[0].statusCode, 200);
  assert.equal(statusRes.activity.recent[0].path, "/v1/chat/completions");
});
