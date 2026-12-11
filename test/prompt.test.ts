import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolvePingPaths } from "../src/paths.js";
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

test("runInteractiveSetup defaults to Inkling-2-Mini 8.9gb on Enter + Enter", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty();

  const promise = runInteractiveSetup({
    hardware: mac24,
    paths,
    stdin: tty.stdin,
    stdout: tty.stdout,
  });

  // Step 1: Enter selects recommended Inkling-2-Mini
  tty.send("\r");
  await new Promise((r) => setImmediate(r));
  // Step 2: Enter selects recommended 8.9gb
  tty.send("\r");

  const choice = await promise;
  assert.ok(choice);
  assert.equal(choice.family, "inkling-2-mini");
  assert.equal(choice.variant, "8.9gb");
  assert.match(tty.getOutput(), /\(recommended\)/);
  assert.match(tty.getOutput(), /Inkling-2-Mini/);
});

test("runInteractiveSetup supports Esc back to Step 1 and arrow navigation to Qwen4", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-back-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty();

  const promise = runInteractiveSetup({
    hardware: mac24,
    paths,
    stdin: tty.stdin,
    stdout: tty.stdout,
  });

  // Select Inkling-2-Mini, then press Esc to return to Step 1
  tty.send("\r");
  await new Promise((r) => setImmediate(r));
  tty.send("\x1b");
  await new Promise((r) => setImmediate(r));
  // Move down to Qwen4-35B-A3B and press Enter
  tty.send("\x1b[B");
  tty.send("\r");
  await new Promise((r) => setImmediate(r));
  // Select recommended Qwen4 variant (11.8gb)
  tty.send("\r");

  const choice = await promise;
  assert.ok(choice);
  assert.equal(choice.family, "qwen4-35b-a3b");
  assert.equal(choice.variant, "11.8gb");
});

test("runInteractiveSetup returns null on Ctrl+C", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-cancel-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty();

  const promise = runInteractiveSetup({
    hardware: mac24,
    paths,
    stdin: tty.stdin,
    stdout: tty.stdout,
  });
  tty.send("\x03");

  const choice = await promise;
  assert.equal(choice, null);
});

test("runInteractiveSetup scrolls viewport cleanly on short terminals (18 rows)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-prompt-scroll-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const paths = resolvePingPaths(tmpDir);
  const tty = createFakeTty(90, 18);

  const promise = runInteractiveSetup({
    hardware: mac24,
    paths,
    stdin: tty.stdin,
    stdout: tty.stdout,
  });

  // Step 1 -> select Inkling-2-Mini (7 variants won't fit in 18 rows)
  tty.send("\r");
  await new Promise((r) => setImmediate(r));

  const firstStep2Frame = tty.getFrames()[tty.getFrames().length - 1]!;
  assert.match(firstStep2Frame, /▼ \d+ more below/);
  assert.doesNotMatch(firstStep2Frame, /▲ \d+ more above/);

  // Every rendered frame must fit strictly inside 18 rows so ANSI cursor-up never drifts.
  for (const frame of tty.getFrames()) {
    const lineCount = (frame.match(/\n/g) ?? []).length;
    assert.ok(lineCount < 18, `Frame had ${lineCount} newlines in an 18-row terminal`);
  }

  // Scroll down 5 times to reach item #6 (3.9gb) and verify top scroll indicator appears.
  for (let i = 0; i < 5; i++) {
    tty.send("\x1b[B");
  }
  const scrolledFrame = tty.getFrames()[tty.getFrames().length - 1]!;
  assert.match(scrolledFrame, /▲ \d+ more above/);
  assert.match(scrolledFrame, /\[6\/7\]/);
  assert.match(scrolledFrame, /3\.9 GB/);

  tty.send("\r");
  const choice = await promise;
  assert.ok(choice);
  assert.equal(choice.family, "inkling-2-mini");
  assert.equal(choice.variant, "3.9gb");
});
