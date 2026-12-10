import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendSupervisor } from "../src/supervisor.js";

function writeMockBackendScript(dir: string): string {
  const script = path.join(dir, "mock-backend.mjs");
  fs.writeFileSync(
    script,
    `import http from "node:http";
const port = Number(process.argv[2]);
const srv = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", pid: process.pid }));
    return;
  }
  if (req.url === "/crash") {
    res.writeHead(200);
    res.end("bye");
    setTimeout(() => process.exit(1), 20);
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1", () => {
  console.log("mock listening on", port);
});
`,
  );
  return script;
}

test("BackendSupervisor boots, recovers from crashes, unloads on idle, and wakes on demand", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-sup-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const script = writeMockBackendScript(tmpDir);

  const states: string[] = [];
  const sup = new BackendSupervisor({
    idleTimeoutMs: 1200,
    readyTimeoutMs: 10_000,
    onStateChange: (s) => states.push(s),
    buildLaunchSpec: (internalPort) => ({
      engine: "lamq",
      command: process.execPath,
      args: [script, String(internalPort)],
      internalPort,
      healthPath: "/health",
      hasNativeProps: false,
    }),
  });
  t.after(() => sup.stop());

  const spec1 = await sup.ensureRunning();
  assert.equal(sup.isReady, true);
  const h1 = (await (await fetch(`http://127.0.0.1:${spec1.internalPort}/health`)).json()) as { pid: number };
  assert.ok(h1.pid > 0);

  // Trigger a crash and verify auto-restart.
  await fetch(`http://127.0.0.1:${spec1.internalPort}/crash`);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !(sup.restarts >= 1 && sup.isReady)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(sup.restarts, 1);
  assert.equal(sup.isReady, true);
  assert.ok(states.includes("restarting"));

  const spec2 = sup.currentSpec!;
  const h2 = (await (await fetch(`http://127.0.0.1:${spec2.internalPort}/health`)).json()) as { pid: number };
  assert.notEqual(h2.pid, h1.pid);

  // Wait for idle unload.
  const idleDeadline = Date.now() + 5000;
  while (Date.now() < idleDeadline && !sup.isIdle) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(sup.isIdle, true);

  // Wake transparently on next request.
  const spec3 = await sup.ensureRunning();
  assert.equal(sup.isReady, true);
  const h3 = (await (await fetch(`http://127.0.0.1:${spec3.internalPort}/health`)).json()) as { pid: number };
  assert.notEqual(h3.pid, h2.pid);
});
