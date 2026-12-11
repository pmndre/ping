import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listFittingFamilies, selectPlan } from "../src/catalog.js";
import {
  acquireMacosMemoryGuard,
  buildMacosMemoryPresets,
  computeWiredLimitMb,
  withMacosMemoryLimit,
} from "../src/memory-limit.js";
import type { HardwareProfile } from "../src/types.js";

function macHw(totalRamGb: number): HardwareProfile {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple M4 Pro",
    cpuCores: 14,
    totalRamGb,
    freeRamGb: totalRamGb / 2,
    freeDiskGb: 120,
    gpu: { vendor: "apple", name: "Apple M4 Pro", vramGb: totalRamGb * 0.75, unifiedMemory: true },
  };
}

test("buildMacosMemoryPresets returns default plus strictly higher GPU allocations across Mac RAM tiers", () => {
  for (const ram of [8, 16, 24, 32, 64]) {
    const presets = buildMacosMemoryPresets(ram);
    assert.ok(presets.length >= 2, `expected presets for ${ram} GB Mac`);
    assert.equal(presets[0]!.wiredLimitMb, 0);
    assert.equal(presets[0]!.osReserveGb, undefined);

    const defaultGpu = presets[0]!.gpuLimitGb;
    for (const custom of presets.slice(1)) {
      assert.ok(custom.osReserveGb !== undefined);
      assert.ok(custom.gpuLimitGb > defaultGpu, `preset ${custom.label} must exceed default GPU cap`);
      assert.equal(custom.wiredLimitMb, computeWiredLimitMb(ram, custom.osReserveGb!));
      assert.match(custom.summary, /for ping/);
      assert.match(custom.summary, /for macOS & apps/);
    }
  }
});

test("raising macOS GPU memory limit shifts model recommendations on 16 GB and 24 GB Macs", () => {
  // 16 GB Mac: default (~12 GB GPU) -> Inkling 8.9gb; leaving 2 GB for OS (14 GB GPU) -> Qwen4 11.8gb in-RAM!
  const mac16Default = withMacosMemoryLimit(macHw(16));
  const default16 = selectPlan({ hardware: mac16Default });
  assert.equal(default16.family, "inkling-2-mini");
  assert.equal(default16.variant, "8.9gb");

  const mac16High = withMacosMemoryLimit(macHw(16), { osReserveGb: 2 });
  assert.equal(mac16High.macosMemory?.customLimitActive, true);
  assert.equal(mac16High.macosMemory?.gpuLimitGb, 14);
  assert.equal(mac16High.macosMemory?.osReserveGb, 2);
  const raised16 = selectPlan({ hardware: mac16High });
  assert.equal(raised16.family, "qwen4-35b-a3b");
  assert.equal(raised16.variant, "11.8gb");
  assert.equal(raised16.model.isSplit, false);

  const inkling16 = selectPlan({ hardware: mac16High, model: "inkling-2-mini" });
  assert.equal(inkling16.variant, "11.2gb");

  // 24 GB Mac: default (~18 GB GPU) -> Qwen4 11.8gb; leaving 4 GB for OS (20 GB GPU) -> Qwen4 14.0gb + Inkling 12.8gb!
  const mac24Default = withMacosMemoryLimit(macHw(24));
  assert.equal(selectPlan({ hardware: mac24Default }).variant, "11.8gb");

  const mac24Balanced = withMacosMemoryLimit(macHw(24), { osReserveGb: 4 });
  assert.equal(mac24Balanced.macosMemory?.gpuLimitGb, 20);
  const families24 = listFittingFamilies(mac24Balanced);
  assert.equal(families24[0]!.family.id, "qwen4-35b-a3b");
  assert.equal(families24[0]!.recommendedVariant.variant, "14.0gb");
  assert.match(families24[0]!.recommendationReason ?? "", /20 GB GPU RAM/);

  const inkling24 = selectPlan({ hardware: mac24Balanced, model: "inkling-2-mini" });
  assert.equal(inkling24.variant, "12.8gb");
});

test("acquireMacosMemoryGuard applies sysctl on start and restores default on release AND on SIGKILL crash", async (t) => {
  if (process.platform === "win32") return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-memguard-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const logFile = path.join(tmpDir, "sysctl.log");
  const fakeSysctl = path.join(tmpDir, "fake-sysctl.sh");
  fs.writeFileSync(
    fakeSysctl,
    `#!/bin/sh\necho "$*" >> "${logFile}"\nexit 0\n`,
    { mode: 0o755 },
  );

  // 1. Clean acquire -> release restores previous limit (0).
  const guard = await acquireMacosMemoryGuard({
    totalRamGb: 24,
    osReserveGb: 4,
    _spawnCommand: "/usr/bin/env",
    _spawnPrefixArgs: [],
    _sysctlBin: fakeSysctl,
    _currentLimitMb: 0,
  });
  assert.equal(guard.applied, true);
  assert.equal(guard.targetLimitMb, 20480);
  assert.equal(guard.restoreLimitMb, 0);

  let log = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.deepEqual(log, ["-w iogpu.wired_limit_mb=20480"]);

  await guard.release();
  log = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.deepEqual(log, [
    "-w iogpu.wired_limit_mb=20480",
    "-w iogpu.wired_limit_mb=0",
  ]);

  // 2. Hard SIGKILL crash of the owning Node process still closes the pipe EOF and restores 0!
  fs.writeFileSync(logFile, "");
  const helperScript = path.join(tmpDir, "crash-holder.mjs");
  const modPath = path.resolve("dist/memory-limit.js");
  fs.writeFileSync(
    helperScript,
    `import { acquireMacosMemoryGuard } from ${JSON.stringify(modPath)};
const g = await acquireMacosMemoryGuard({
  totalRamGb: 24,
  osReserveGb: 2,
  _spawnCommand: "/usr/bin/env",
  _spawnPrefixArgs: [],
  _sysctlBin: ${JSON.stringify(fakeSysctl)},
  _currentLimitMb: 0,
});
if (!g.applied) process.exit(2);
console.log("HOLDER_READY");
setInterval(() => {}, 10_000);
`,
  );

  const holder = spawn(process.execPath, [helperScript], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("holder timed out")), 5000);
    holder.stdout.on("data", (c) => {
      out += c.toString();
      if (out.includes("HOLDER_READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    holder.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`holder exited early (${code})`));
    });
  });

  // Kill the holder with uncatchable SIGKILL!
  holder.kill("SIGKILL");
  await new Promise<void>((resolve) => holder.once("exit", () => resolve()));

  // Wait up to 2s for the pipe-EOF guard to run restore.
  const deadline = Date.now() + 2000;
  let crashLines: string[] = [];
  while (Date.now() < deadline) {
    crashLines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    if (crashLines.length >= 2) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.deepEqual(crashLines, [
    "-w iogpu.wired_limit_mb=22528",
    "-w iogpu.wired_limit_mb=0",
  ]);
});
