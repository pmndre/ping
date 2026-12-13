import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ensureModelsForStart,
  findModel,
  PingServer,
  resolveModelSpecDir,
  resolvePingPaths,
  type HardwareProfile,
  type InstalledModelEntry,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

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

function installFakeQwenModel(homeDir: string): InstalledModelEntry {
  const paths = resolvePingPaths(homeDir);
  const model = findModel("lamq", "medium", "qwen4-35b-a3b");
  const modelDir = resolveModelSpecDir(paths, model);
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, "weights.bin"), "ok");
  fs.writeFileSync(
    path.join(modelDir, ".ping-verified.json"),
    JSON.stringify({ files: { "weights.bin": { size: 2 } } }),
  );
  return {
    id: "qwen4-35b-a3b",
    family: "qwen4-35b-a3b",
    variant: model.variant,
    model,
    dir: modelDir,
    context: model.defaultContext,
    recommended: true,
    isPrimaryForFamily: true,
  };
}

test("ensureModelsForStart skips setup when a model is already installed", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-start-existing-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  installFakeQwenModel(tmpDir);

  let setupCalls = 0;
  const res = await ensureModelsForStart(
    { home: tmpDir },
    {
      isInteractive: true,
      probeHardware: async () => mockHw,
      runFirstStartSetup: async () => {
        setupCalls++;
        return "ready";
      },
    },
  );

  assert.deepEqual(res, { action: "start", ranSetup: false });
  assert.equal(setupCalls, 0);
});

test("ensureModelsForStart runs setup on first start and transitions directly to idle PingServer", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-start-first-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let setupCalls = 0;
  const res = await ensureModelsForStart(
    { home: tmpDir },
    {
      isInteractive: true,
      probeHardware: async () => mockHw,
      runFirstStartSetup: async () => {
        setupCalls++;
        installFakeQwenModel(tmpDir);
        return "ready";
      },
    },
  );

  assert.deepEqual(res, { action: "start", ranSetup: true });
  assert.equal(setupCalls, 1);

  // Immediately boot PingServer against the newly populated home dir.
  const server = new PingServer(
    { home: tmpDir, host: "127.0.0.1", port: 0 },
    { probeHardware: async () => mockHw },
  );
  t.after(() => server.stop());

  const { url, ready } = await server.start();
  await ready;

  const status = (await (await fetch(`${url}/ping/status`)).json()) as {
    phase: string;
    ready: boolean;
    loaded: boolean;
    availableModels?: Array<{ id: string }>;
  };
  assert.equal(status.phase, "idle");
  assert.equal(status.ready, true);
  assert.equal(status.loaded, false);
  assert.equal(status.availableModels?.[0]?.id, "qwen4-35b-a3b");
});

test("ensureModelsForStart stops cleanly with exitCode 0 when setup is cancelled or empty", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-start-cancel-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cancelled = await ensureModelsForStart(
    { home: tmpDir },
    {
      isInteractive: true,
      probeHardware: async () => mockHw,
      runFirstStartSetup: async () => "cancelled",
    },
  );
  assert.deepEqual(cancelled, { action: "stop", exitCode: 0, reason: "cancelled" });

  const empty = await ensureModelsForStart(
    { home: tmpDir },
    {
      isInteractive: true,
      probeHardware: async () => mockHw,
      runFirstStartSetup: async () => "empty",
    },
  );
  assert.deepEqual(empty, { action: "stop", exitCode: 0, reason: "empty" });
});

test("ensureModelsForStart refuses interactive setup for non-TTY, --json, --quiet, and --offline", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-start-nonint-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let setupCalls = 0;
  const cases = [
    { opts: { home: tmpDir }, isInteractive: false, match: /interactive terminal/i },
    { opts: { home: tmpDir, json: true }, isInteractive: true, match: /pingd setup/i },
    { opts: { home: tmpDir, quiet: true }, isInteractive: true, match: /pingd setup/i },
    { opts: { home: tmpDir, offline: true }, isInteractive: true, match: /--offline/i },
  ];

  for (const c of cases) {
    const res = await ensureModelsForStart(c.opts, {
      isInteractive: c.isInteractive,
      probeHardware: async () => mockHw,
      runFirstStartSetup: async () => {
        setupCalls++;
        return "ready";
      },
    });
    assert.equal(res.action, "stop");
    assert.equal(res.exitCode, 1);
    assert.equal(res.reason, "missing");
    assert.match(res.error ?? "", c.match);
  }
  assert.equal(setupCalls, 0);
});

test("CLI exits cleanly without hanging on empty home in non-TTY, --json, and --offline modes", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-cli-first-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cliPath = path.join(repoRoot, "dist", "cli.js");

  await assert.rejects(
    () => execFileAsync(process.execPath, [cliPath, "serve", "--home", tmpDir], { windowsHide: true }),
    (err: any) => err.code === 1 && /No models installed yet/i.test(String(err.stderr)),
  );

  await assert.rejects(
    () => execFileAsync(process.execPath, [cliPath, "start", "--home", tmpDir, "--offline"], { windowsHide: true }),
    (err: any) => err.code === 1 && /--offline/i.test(String(err.stderr)),
  );

  await assert.rejects(
    () => execFileAsync(process.execPath, [cliPath, "serve", "--home", tmpDir, "--json"], { windowsHide: true }),
    (err: any) => {
      if (err.code !== 1) return false;
      const parsed = JSON.parse(String(err.stdout)) as { ok: boolean; error: string };
      return parsed.ok === false && /No models installed yet/i.test(parsed.error);
    },
  );

  const { stdout: helpOut } = await execFileAsync(process.execPath, [cliPath, "--help"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.match(helpOut, /runs setup on first start/i);
});
