import assert from "node:assert/strict";
import test from "node:test";
import type { PingStatus } from "../src/types.js";
import { clipAnsi, TerminalUI } from "../src/ui.js";

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

function createMockTty(columns: number) {
  const writes: string[] = [];
  const stream = {
    isTTY: true,
    columns,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { stream, writes };
}

test("clipAnsi never exceeds maxCols visible characters and closes SGR", () => {
  const colored = "\x1b[36m" + "a".repeat(120) + "\x1b[0m";
  const clipped = clipAnsi(colored, 40);
  const visible = clipped.replace(ANSI_RE, "");
  assert.equal(visible.length, 40);
  assert.ok(visible.endsWith("…"));
  assert.ok(clipped.endsWith("\x1b[0m"));
});

test("TerminalUI never wraps lines past terminal columns and stops ticking when ready", async () => {
  for (const cols of [55, 80, 95]) {
    const { stream, writes } = createMockTty(cols);
    const ui = new TerminalUI(stream);
    const baseStatus: PingStatus = {
      ok: true,
      ready: false,
      phase: "downloading",
      version: "0.1.0",
      pid: 1234,
      host: "127.0.0.1",
      port: 7464,
      url: "http://127.0.0.1:7464",
      modelId: "qwen4-35b-a3b",
      engine: "lamq",
      device: "mlx",
      label: "Qwen4-35B-A3B LAMQ 11.8 GB",
      peakRamGb: 11.8,
      startedAt: new Date().toISOString(),
      restarts: 0,
      hardware: {
        platform: "darwin",
        arch: "arm64",
        cpuModel: "Apple M4 Pro",
        cpuCores: 14,
        totalRamGb: 24,
        freeRamGb: 12,
        freeDiskGb: 50.7,
        gpu: { vendor: "apple", name: "Apple M4 Pro", vramGb: 18, unifiedMemory: true },
      },
      progress: {
        phase: "downloading",
        label: "Downloading model",
        bytesDone: 1003 * 1024 * 1024,
        bytesTotal: Math.round(18.4 * 1024 * 1024 * 1024),
        percent: 5.3,
        speedBps: 539 * 1024,
        etaSec: 9 * 3600 + 25 * 60,
        filesDone: 57,
        filesTotal: 98,
        currentFile: "very_long_subdirectory_name/layer_03_packed.safetensors",
      },
    };

    ui.update(baseStatus);
    ui.update({ ...baseStatus, progress: { ...baseStatus.progress!, percent: 5.4 } });
    ui.update({ ...baseStatus, progress: { ...baseStatus.progress!, percent: 5.5 } });

    // Every rendered line must stay strictly below `cols` so the cursor never wraps.
    for (const chunk of writes) {
      for (const rawLine of chunk.split("\n")) {
        const visible = rawLine.replace(ANSI_RE, "").replace(/\r/g, "");
        assert.ok(
          visible.length <= cols - 1,
          `Line exceeded ${cols - 1} cols (got ${visible.length}): ${JSON.stringify(visible)}`,
        );
      }
    }

    // Transition to ready: spinner timer must stop so no extra frames are written.
    ui.update({ ...baseStatus, ready: true, phase: "ready", progress: undefined });
    const countAtReady = writes.length;
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(writes.length, countAtReady, "Spinner kept redrawing after ready");

    ui.finish();
  }
});
