import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  connectHostForBind,
  DEFAULT_HOST,
  DEFAULT_PORT,
  ensureSavedBindConfig,
  findFreePort,
  findModel,
  PingServer,
  readSavedConfig,
  resolveBindConfig,
  resolvePingPaths,
  writeSavedConfig,
  type HardwareProfile,
  type InstalledModelEntry,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const mockHw: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M3",
  cpuCores: 8,
  totalRamGb: 24,
  freeRamGb: 16,
  freeDiskGb: 100,
  gpu: { vendor: "apple", name: "Apple M3", vramGb: 18, unifiedMemory: true },
};

test("ensureSavedBindConfig creates defaults and backfills legacy config.json without losing fields", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-cfg-defaults-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const paths = resolvePingPaths(tmpDir);
  const initial = ensureSavedBindConfig(paths);
  assert.deepEqual(initial, { host: DEFAULT_HOST, port: DEFAULT_PORT });

  const disk1 = JSON.parse(fs.readFileSync(paths.configFile, "utf8")) as Record<string, unknown>;
  assert.equal(disk1.host, DEFAULT_HOST);
  assert.equal(disk1.port, DEFAULT_PORT);
  assert.deepEqual(disk1.models, []);

  // Overwrite with a legacy config missing host/port and ensure backfill preserves everything.
  fs.writeFileSync(
    paths.configFile,
    JSON.stringify({
      models: [{ family: "qwen4-35b-a3b", variant: "11.8gb" }],
      engine: "lamq",
      idleTimeoutMin: 20,
      macosOsReserveGb: 4,
      savedAt: "2026-12-10T00:00:00.000Z",
    }),
  );
  const backfilled = ensureSavedBindConfig(paths);
  assert.deepEqual(backfilled, { host: DEFAULT_HOST, port: DEFAULT_PORT });

  const saved = readSavedConfig(paths);
  assert.equal(saved?.host, DEFAULT_HOST);
  assert.equal(saved?.port, DEFAULT_PORT);
  assert.equal(saved?.engine, "lamq");
  assert.equal(saved?.idleTimeoutMin, 20);
  assert.equal(saved?.macosOsReserveGb, 4);
  assert.deepEqual(saved?.models, [{ family: "qwen4-35b-a3b", variant: "11.8gb" }]);
});

test("PingServer reads bind host and port from config.json before starting", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-cfg-bind-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const paths = resolvePingPaths(tmpDir);
  const customPort = await findFreePort("127.0.0.1");

  // Minimal hand-written config.json containing only host and port.
  fs.writeFileSync(
    paths.configFile,
    JSON.stringify({ host: "127.0.0.1", port: customPort }, null, 2) + "\n",
  );

  assert.deepEqual(resolveBindConfig(paths), { host: "127.0.0.1", port: customPort });

  const qwenModel = findModel("lamq", "medium", "qwen4-35b-a3b");
  const entry: InstalledModelEntry = {
    id: "qwen4-35b-a3b",
    family: "qwen4-35b-a3b",
    variant: qwenModel.variant,
    model: qwenModel,
    dir: tmpDir,
    context: qwenModel.defaultContext,
    recommended: true,
    isPrimaryForFamily: true,
  };

  const server = new PingServer(
    { home: tmpDir },
    {
      probeHardware: async () => mockHw,
      listInstalledModels: () => [entry],
    },
  );
  t.after(() => server.stop());

  const started = await server.start();
  await started.ready;

  assert.equal(started.port, customPort);
  assert.equal(started.url, `http://127.0.0.1:${customPort}`);

  const statusRes = await fetch(`http://127.0.0.1:${customPort}/ping/status`);
  assert.equal(statusRes.status, 200);
  const status = (await statusRes.json()) as { host: string; port: number; url: string };
  assert.equal(status.host, "127.0.0.1");
  assert.equal(status.port, customPort);
  assert.equal(status.url, `http://127.0.0.1:${customPort}`);
});

test("connectHostForBind maps wildcard bind addresses to locally connectable hosts", () => {
  assert.equal(connectHostForBind("127.0.0.1"), "127.0.0.1");
  assert.equal(connectHostForBind("0.0.0.0"), "127.0.0.1");
  assert.equal(connectHostForBind("::"), "[::1]");
  assert.equal(connectHostForBind("::1"), "[::1]");
  assert.equal(connectHostForBind("[::1]"), "[::1]");
  assert.equal(connectHostForBind("192.168.1.50"), "192.168.1.50");
});

test("CLI rejects --port/-p/--host flags and reads bind address from config.json", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-cfg-cli-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cliPath = path.join(repoRoot, "dist", "cli.js");
  const paths = resolvePingPaths(tmpDir);
  writeSavedConfig(paths, {
    host: "0.0.0.0",
    port: 19464,
    models: [],
    savedAt: new Date().toISOString(),
  });

  for (const flagArgs of [["--port", "8080"], ["-p", "8080"], ["--host", "0.0.0.0"]]) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, ...flagArgs], { windowsHide: true }),
      (err: any) => err.code !== 0 && /Unknown option/i.test(String(err.stderr)),
    );
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "doctor", "--home", tmpDir, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  const report = JSON.parse(stdout) as { bind: { host: string; port: number }; configFile: string };
  assert.deepEqual(report.bind, { host: "0.0.0.0", port: 19464 });
  assert.equal(report.configFile, paths.configFile);
});
