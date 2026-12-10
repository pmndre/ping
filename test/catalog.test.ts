import assert from "node:assert/strict";
import test from "node:test";
import { selectPlan } from "../src/catalog.js";
import { buildLlamaLaunchSpec, selectLlamaAssetPatterns } from "../src/engine-llama.js";
import type { HardwareProfile } from "../src/types.js";

function hw(overrides: Partial<HardwareProfile>): HardwareProfile {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple M4",
    cpuCores: 10,
    totalRamGb: 16,
    freeRamGb: 8,
    freeDiskGb: 100,
    gpu: { vendor: "apple", name: "Apple M4", vramGb: 12, unifiedMemory: true },
    ...overrides,
  };
}

test("8 GB and 16 GB Apple Silicon Macs auto-select LAMQ 3.5 GB split", () => {
  for (const ram of [8, 16]) {
    const plan = selectPlan({ hardware: hw({ totalRamGb: ram }) });
    assert.equal(plan.engine, "lamq");
    assert.equal(plan.device, "mlx");
    assert.equal(plan.tier, "tiny");
    assert.equal(plan.model.peakRamGb, 3.5);
    assert.equal(plan.routerMode, "stock");
    assert.equal(plan.allowFallback, true);
  }
});

test("24 GB Apple Silicon Mac auto-selects LAMQ 11.8 GB and respects --tier tiny", () => {
  const mac24 = hw({ totalRamGb: 24 });
  const autoPlan = selectPlan({ hardware: mac24 });
  assert.equal(autoPlan.engine, "lamq");
  assert.equal(autoPlan.tier, "medium");
  assert.equal(autoPlan.model.peakRamGb, 11.8);
  assert.equal(autoPlan.routerMode, undefined);

  const tinyPlan = selectPlan({ hardware: mac24, tier: "tiny", routerMode: "fast" });
  assert.equal(tinyPlan.tier, "tiny");
  assert.equal(tinyPlan.routerMode, "fast");
});

test("64 GB Apple Silicon Mac auto-selects LAMQ 14.0 GB", () => {
  const plan = selectPlan({ hardware: hw({ totalRamGb: 64 }) });
  assert.equal(plan.engine, "lamq");
  assert.equal(plan.tier, "large");
  assert.equal(plan.model.peakRamGb, 14.0);
});

test("Linux NVIDIA selects LAMQ CUDA tiered by VRAM", () => {
  const gpu6 = selectPlan({
    hardware: hw({
      platform: "linux",
      arch: "x64",
      totalRamGb: 32,
      gpu: { vendor: "nvidia", name: "RTX 3060 Laptop", vramGb: 6, cudaVersion: "12.8" },
    }),
  });
  assert.equal(gpu6.engine, "lamq");
  assert.equal(gpu6.device, "cuda");
  assert.equal(gpu6.tier, "tiny");

  const gpu12 = selectPlan({
    hardware: hw({
      platform: "linux",
      arch: "x64",
      totalRamGb: 32,
      gpu: { vendor: "nvidia", name: "RTX 4070", vramGb: 12, cudaVersion: "12.8" },
    }),
  });
  assert.equal(gpu12.engine, "lamq");
  assert.equal(gpu12.tier, "small");

  const gpu24 = selectPlan({
    hardware: hw({
      platform: "linux",
      arch: "x64",
      totalRamGb: 64,
      gpu: { vendor: "nvidia", name: "RTX 4090", vramGb: 24, cudaVersion: "12.8" },
    }),
  });
  assert.equal(gpu24.engine, "lamq");
  assert.equal(gpu24.tier, "large");
});

test("Windows always auto-selects llama.cpp and rejects forced lamq", () => {
  const winNvidia = hw({
    platform: "win32",
    arch: "x64",
    totalRamGb: 32,
    gpu: { vendor: "nvidia", name: "RTX 4080", vramGb: 16, cudaVersion: "12.4", vulkan: true },
  });
  const plan = selectPlan({ hardware: winNvidia });
  assert.equal(plan.engine, "llama");
  assert.equal(plan.device, "cuda");
  assert.equal(plan.tier, "tiny"); // 16 GB VRAM fits tiny GGUF cleanly

  assert.throws(() => selectPlan({ hardware: winNvidia, engine: "lamq" }), /not supported/i);
});

test("AMD Vulkan enables GGML_VK_DISABLE_COOPMAT=1 stability guard", () => {
  const amdWin = hw({
    platform: "win32",
    arch: "x64",
    totalRamGb: 64,
    gpu: { vendor: "amd", name: "Radeon 8060S", vramGb: 32, vulkan: true },
  });
  const plan = selectPlan({ hardware: amdWin });
  assert.equal(plan.engine, "llama");
  assert.equal(plan.device, "vulkan");

  const launch = buildLlamaLaunchSpec({
    llamaBin: "C:\\ping\\llama-server.exe",
    modelDir: "C:\\ping\\models\\qwen4",
    modelId: "qwen4-35b-a3b",
    plan,
    hardware: amdWin,
    internalPort: 9999,
  });
  assert.equal(launch.env?.GGML_VK_DISABLE_COOPMAT, "1");
  assert.ok(launch.args.includes("--jinja"));
  assert.ok(launch.args.includes("per_layer_token_embd=CPU"));
});

test("llama.cpp release asset regexes match real b13146 filenames", () => {
  const realAssets = [
    "llama-b13146-bin-macos-arm64.tar.gz",
    "llama-b13146-bin-macos-x64.tar.gz",
    "llama-b13146-bin-win-cuda-12.4-x64.zip",
    "cudart-llama-bin-win-cuda-12.4-x64.zip",
    "llama-b13146-bin-win-vulkan-x64.zip",
    "llama-b13146-bin-win-cpu-x64.zip",
    "llama-b13146-bin-ubuntu-cuda-12.8-x64.tar.gz",
    "cudart-llama-b13146-bin-ubuntu-cuda-12.8-x64.tar.gz",
    "llama-b13146-bin-ubuntu-vulkan-x64.tar.gz",
    "llama-b13146-bin-ubuntu-x64.tar.gz",
  ];

  const cases: Array<[HardwareProfile, "mlx" | "cuda" | "vulkan" | "cpu", string]> = [
    [hw({ platform: "darwin", arch: "arm64" }), "mlx", "llama-b13146-bin-macos-arm64.tar.gz"],
    [hw({ platform: "darwin", arch: "x64" }), "cpu", "llama-b13146-bin-macos-x64.tar.gz"],
    [hw({ platform: "win32", arch: "x64" }), "cuda", "llama-b13146-bin-win-cuda-12.4-x64.zip"],
    [hw({ platform: "win32", arch: "x64" }), "vulkan", "llama-b13146-bin-win-vulkan-x64.zip"],
    [hw({ platform: "win32", arch: "x64" }), "cpu", "llama-b13146-bin-win-cpu-x64.zip"],
    [hw({ platform: "linux", arch: "x64" }), "cuda", "llama-b13146-bin-ubuntu-cuda-12.8-x64.tar.gz"],
    [hw({ platform: "linux", arch: "x64" }), "vulkan", "llama-b13146-bin-ubuntu-vulkan-x64.tar.gz"],
    [hw({ platform: "linux", arch: "x64" }), "cpu", "llama-b13146-bin-ubuntu-x64.tar.gz"],
  ];

  for (const [profile, device, expected] of cases) {
    const { primary } = selectLlamaAssetPatterns(profile, device);
    const matched = primary.map((re) => realAssets.find((n) => re.test(n))).find(Boolean);
    assert.equal(matched, expected, `Expected ${expected} for ${profile.platform}/${profile.arch}/${device}`);
  }
});
