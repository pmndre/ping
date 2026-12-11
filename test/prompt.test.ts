import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findModel } from "../src/catalog.js";
import { resolveModelSpecDir, resolvePingPaths } from "../src/paths.js";
import { runInteractiveSetup } from "../src/prompt.js";
import type { HardwareProfile } from "../src/types.js";

function createFakeTty(cols = 100, rows = 40) {
  const stdin = new EventEmitter() as EventEmitter & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (v: boolean) => void;
    resume: () => void;
    pause: () => void;
  };
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (v: boolean) => {
    stdin.isRaw = v;
  };
  stdin.resume = () => {};
  stdin.pause = () => {};

  const frames: string[] = [];
  let output = "";
  const stdout = {
    isTTY: true,
    columns: cols,
    rows,
    write: (chunk: string) => {
      output += chunk;
      frames.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;

  return {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout,
    send: (key: string) => stdin.emit("data", Buffer.from(key, "utf8")),
    getOutput: () => output,
    getFrames: () => frames,
  };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

const mac16: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M4",
  cpuCores: 10,
  totalRamGb: 16,
  freeRamGb: 8,
  freeDiskGb: 100,
  gpu: { vendor: "apple", name: "Apple M4", vramGb: 12, unifiedMemory: true },
};

const mac24: HardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M4 Pro",
  cpuCores: 14,
  totalRamGb: 24,
  freeRamGb: 12,
  freeDiskGb: 100,
  gpu: { vendor: "apple", name: "Apple M4 Pro", vramGb: 18, unifiedMemory: true },
};

const linuxCuda16: HardwareProfile = {
  platform: "linux",
  arch: "x64",
  cpuModel: "AMD Ryzen 9",
  cpuCores: 16,
  totalRamGb: 32,
  freeRamGb: 20,
  freeDiskGb: 120,
  gpu: { vendor: "nvidia", name: "RTX 4080", vramGb: 16, cudaVersion: "12.8" },
};

test("runInteractiveSetup pre-checks hardware-recommended pick on a fresh machine", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-fresh-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);

  // 24 GB Mac (default GPU limit) -> Qwen4 11.8gb pre-checked
  const tty24 = createFakeTty();
  const p24 = runInteractiveSetup({ hardware: mac24, paths, stdin: tty24.stdin, stdout: tty24.stdout });
  tty24.send("\r"); // Step 1: macOS default
  await tick();
  tty24.send("\r"); // Step 2: commit default selection
  const c24 = await p24;
  assert.ok(c24);
  assert.equal(c24.macosOsReserveGb, undefined);
  assert.equal(c24.selected.length, 1);
  assert.equal(c24.selected[0]!.family, "qwen4-35b-a3b");
  assert.equal(c24.selected[0]!.variant, "11.8gb");
  assert.equal(c24.toInstall.length, 1);
  assert.equal(c24.toRemove.length, 0);

  // 16 GB Mac (default GPU limit) -> Inkling 8.9gb pre-checked
  const tty16 = createFakeTty();
  const p16 = runInteractiveSetup({ hardware: mac16, paths, stdin: tty16.stdin, stdout: tty16.stdout });
  tty16.send("\r"); // Step 1: macOS default
  await tick();
  tty16.send("\r"); // Step 2: commit default selection
  const c16 = await p16;
  assert.ok(c16);
  assert.equal(c16.selected.length, 1);
  assert.equal(c16.selected[0]!.family, "inkling-2-mini");
  assert.equal(c16.selected[0]!.variant, "8.9gb");
});

test("runInteractiveSetup macOS memory step shifts Step 2 recommendations and skips on Linux", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-mem-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);

  // 16 GB Mac: select preset index 2 = "High (2 GB for OS)" -> 14 GB for ping -> Qwen4 11.8gb becomes #1!
  const tty16 = createFakeTty();
  const p16 = runInteractiveSetup({ hardware: mac16, paths, stdin: tty16.stdin, stdout: tty16.stdout });
  tty16.send("\x1b[B"); // Balanced (3 GB for OS)
  tty16.send("\x1b[B"); // High (2 GB for OS)
  tty16.send("\r"); // confirm memory limit
  await tick();
  tty16.send("\r"); // commit pre-checked #1 recommendation
  const c16 = await p16;
  assert.ok(c16);
  assert.equal(c16.macosOsReserveGb, 2);
  assert.equal(c16.selected[0]!.family, "qwen4-35b-a3b");
  assert.equal(c16.selected[0]!.variant, "11.8gb");
  assert.match(tty16.getOutput(), /iogpu\.wired_limit_mb=14336/);

  // Linux NVIDIA: skips macOS memory step completely (single Enter commits models).
  const ttyLinux = createFakeTty();
  const pLinux = runInteractiveSetup({ hardware: linuxCuda16, paths, stdin: ttyLinux.stdin, stdout: ttyLinux.stdout });
  ttyLinux.send("\r");
  const cLinux = await pLinux;
  assert.ok(cLinux);
  assert.equal(cLinux.macosOsReserveGb, undefined);
  assert.equal(cLinux.selected[0]!.family, "qwen4-35b-a3b");
  assert.doesNotMatch(ttyLinux.getOutput(), /macOS GPU memory/);
});

test("runInteractiveSetup supports multi-select install and unchecking installed/partial models for removal", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-multi-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);

  // Simulate Qwen4 11.8gb already installed (complete marker) and Qwen4 14.0gb partially downloaded (.part).
  const qwen11 = findModel("lamq", "medium", "qwen4-35b-a3b");
  const qwen14 = findModel("lamq", "large", "qwen4-35b-a3b");
  const dir11 = resolveModelSpecDir(paths, qwen11);
  const dir14 = resolveModelSpecDir(paths, qwen14);
  fs.mkdirSync(dir11, { recursive: true });
  fs.writeFileSync(path.join(dir11, "weights.bin"), "done");
  fs.writeFileSync(
    path.join(dir11, ".ping-verified.json"),
    JSON.stringify({ files: { "weights.bin": { size: 4 } } }),
  );
  fs.mkdirSync(dir14, { recursive: true });
  fs.writeFileSync(path.join(dir14, "weights.safetensors.part"), "partial");

  const tty = createFakeTty();
  const promise = runInteractiveSetup({ hardware: mac24, paths, stdin: tty.stdin, stdout: tty.stdout });

  // Step 1: keep macOS default
  tty.send("\r");
  await tick();

  // Step 2:
  // Item 0 = Qwen4 11.8gb (installed, pre-checked): leave checked
  // Move to item 1 = Qwen4 14.0gb (partial, pre-checked): uncheck with Space -> marked for removal!
  tty.send("\x1b[B");
  tty.send(" ");
  // Move down to Inkling 8.9gb (item 4 on 24 GB Mac: 4 Qwen4 variants then Inkling 8.9gb): check with Space!
  tty.send("\x1b[B");
  tty.send("\x1b[B");
  tty.send("\x1b[B");
  tty.send(" ");
  // Commit with Enter
  tty.send("\r");

  const commit = await promise;
  assert.ok(commit);
  assert.deepEqual(
    commit.selected.map((m) => `${m.family}:${m.variant}`),
    ["qwen4-35b-a3b:11.8gb", "inkling-2-mini:8.9gb"],
  );
  assert.deepEqual(
    commit.toInstall.map((m) => `${m.family}:${m.variant}`),
    ["inkling-2-mini:8.9gb"],
  );
  assert.deepEqual(
    commit.toRemove.map((m) => `${m.family}:${m.variant}`),
    ["qwen4-35b-a3b:14.0gb"],
  );
  assert.match(tty.getOutput(), /\[installed\]/);
  assert.match(tty.getOutput(), /\[remove partial\]/);
});

test("runInteractiveSetup returns null on Ctrl+C", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-cancel-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty();

  const promise = runInteractiveSetup({ hardware: mac24, paths, stdin: tty.stdin, stdout: tty.stdout });
  tty.send("\x03");

  const commit = await promise;
  assert.equal(commit, null);
});

test("runInteractiveSetup scrolls viewport cleanly on short terminals (18 rows)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-scroll-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty(90, 18);

  const promise = runInteractiveSetup({ hardware: mac24, paths, stdin: tty.stdin, stdout: tty.stdout });

  // Step 1: accept macOS default
  tty.send("\r");
  await tick();

  const step2StartIdx = tty.getFrames().length - 1;
  const firstFrame = tty.getFrames()[step2StartIdx]!;
  assert.match(firstFrame, /▼ \d+ more below/);
  assert.doesNotMatch(firstFrame, /▲ \d+ more above/);

  // Scroll down 6 times into Inkling variants.
  for (let i = 0; i < 6; i++) {
    tty.send("\x1b[B");
  }
  const scrolledFrame = tty.getFrames()[tty.getFrames().length - 1]!;
  assert.match(scrolledFrame, /▲ \d+ more above/);
  assert.match(scrolledFrame, /\[7\/11\]/);

  for (const frame of tty.getFrames().slice(step2StartIdx)) {
    const lineCount = (frame.match(/\n/g) ?? []).length;
    assert.ok(lineCount < 18, `Frame had ${lineCount} newlines in an 18-row terminal`);
  }

  tty.send("\r");
  const commit = await promise;
  assert.ok(commit);
});
