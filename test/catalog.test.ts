import assert from "node:assert/strict";
import test from "node:test";
import { listFittingFamilies, listFittingVariants, selectPlan } from "../src/catalog.js";
import { buildLamqLaunchSpec } from "../src/engine-lamq.js";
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

test("Hardware-aware recommendation picks Inkling on tight RAM/disk and Qwen4 when all-in-RAM fits", () => {
  const mac8 = selectPlan({ hardware: hw({ totalRamGb: 8 }) });
  assert.equal(mac8.family, "inkling-2-mini");
  assert.equal(mac8.engine, "lamq");
  assert.equal(mac8.device, "mlx");
  assert.equal(mac8.variant, "3.9gb");
  assert.ok(mac8.model.drafterRepo);
  assert.equal(mac8.allowFallback, true);

  const mac16 = selectPlan({ hardware: hw({ totalRamGb: 16 }) });
  assert.equal(mac16.family, "inkling-2-mini");
  assert.equal(mac16.variant, "8.9gb");

  // 24+ GB Apple Silicon fits full all-in-RAM Qwen4 (no SSD split) comfortably.
  const mac24 = selectPlan({ hardware: hw({ totalRamGb: 24 }) });
  assert.equal(mac24.family, "qwen4-35b-a3b");
  assert.equal(mac24.variant, "11.8gb");

  const mac32 = selectPlan({ hardware: hw({ totalRamGb: 32 }) });
  assert.equal(mac32.family, "qwen4-35b-a3b");
  assert.equal(mac32.variant, "11.8gb");

  const mac64 = selectPlan({ hardware: hw({ totalRamGb: 64 }) });
  assert.equal(mac64.family, "qwen4-35b-a3b");
  assert.equal(mac64.variant, "14.0gb");

  // Low free disk space on 24 GB Mac falls back to recommending Inkling (~9 GB vs ~20 GB).
  const mac24TightDisk = selectPlan({ hardware: hw({ totalRamGb: 24, freeDiskGb: 14 }) });
  assert.equal(mac24TightDisk.family, "inkling-2-mini");
  assert.equal(mac24TightDisk.variant, "8.9gb");
  assert.match(mac24TightDisk.reason, /free disk/i);
});

test("Qwen4-35B-A3B selects expected LAMQ tiers when requested explicitly", () => {
  for (const ram of [8, 16]) {
    const plan = selectPlan({ hardware: hw({ totalRamGb: ram }), model: "qwen4-35b-a3b" });
    assert.equal(plan.family, "qwen4-35b-a3b");
    assert.equal(plan.engine, "lamq");
    assert.equal(plan.variant, "3.5-17.1gb");
    assert.equal(plan.routerMode, "stock");
  }

  const mac24 = hw({ totalRamGb: 24 });
  const autoPlan = selectPlan({ hardware: mac24, model: "qwen4-35b-a3b" });
  assert.equal(autoPlan.variant, "11.8gb");
  assert.equal(autoPlan.routerMode, undefined);

  const tinyPlan = selectPlan({ hardware: mac24, model: "qwen4-35b-a3b", tier: "tiny", routerMode: "fast" });
  assert.equal(tinyPlan.variant, "3.5-17.1gb");
  assert.equal(tinyPlan.routerMode, "fast");

  const mac64 = selectPlan({ hardware: hw({ totalRamGb: 64 }), model: "qwen4-35b-a3b" });
  assert.equal(mac64.variant, "14.0gb");
});

test("listFittingFamilies and listFittingVariants place recommended first and filter by RAM", () => {
  const mac8 = hw({ totalRamGb: 8 });
  const mac16 = hw({ totalRamGb: 16 });
  const mac24 = hw({ totalRamGb: 24 });

  const families16 = listFittingFamilies(mac16);
  assert.equal(families16.length, 2);
  assert.equal(families16[0]!.family.id, "inkling-2-mini");
  assert.equal(families16[0]!.recommended, true);
  assert.ok(families16[0]!.recommendationReason);
  assert.equal(families16[1]!.family.id, "qwen4-35b-a3b");
  assert.equal(families16[1]!.recommended, false);

  const families24 = listFittingFamilies(mac24);
  assert.equal(families24.length, 2);
  assert.equal(families24[0]!.family.id, "qwen4-35b-a3b");
  assert.equal(families24[0]!.recommended, true);
  assert.ok(families24[0]!.recommendationReason);
  assert.equal(families24[1]!.family.id, "inkling-2-mini");
  assert.equal(families24[1]!.recommended, false);

  const variants8 = listFittingVariants(mac8, "inkling-2-mini");
  assert.equal(variants8[0]!.recommended, true);
  assert.equal(variants8[0]!.model.variant, "3.9gb");
  // 12.8 GB build should NOT fit on an 8 GB Mac.
  assert.equal(variants8.some((v) => v.model.variant === "12.8gb"), false);

  const variants24 = listFittingVariants(mac24, "inkling-2-mini");
  assert.equal(variants24[0]!.recommended, true);
  assert.equal(variants24[0]!.model.variant, "8.9gb");
  assert.equal(variants24.length, 7); // all 7 MLX Inkling builds fit on 24 GB Mac
});

test("Linux NVIDIA selects LAMQ CUDA tiered by VRAM and omits MLX-only flash split", () => {
  const cuda6 = hw({
    platform: "linux",
    arch: "x64",
    totalRamGb: 32,
    gpu: { vendor: "nvidia", name: "RTX 3060 Laptop", vramGb: 6, cudaVersion: "12.8" },
  });
  const gpu6 = selectPlan({ hardware: cuda6 });
  assert.equal(gpu6.family, "inkling-2-mini");
  assert.equal(gpu6.engine, "lamq");
  assert.equal(gpu6.device, "cuda");
  assert.equal(gpu6.variant, "3.9gb");

  const cuda12 = hw({
    platform: "linux",
    arch: "x64",
    totalRamGb: 32,
    gpu: { vendor: "nvidia", name: "RTX 4070", vramGb: 12, cudaVersion: "12.8" },
  });
  const gpu12 = selectPlan({ hardware: cuda12 });
  assert.equal(gpu12.family, "inkling-2-mini");
  assert.equal(gpu12.variant, "8.9gb");
  const cudaVariants = listFittingVariants(cuda12, "inkling-2-mini");
  assert.equal(cudaVariants.some((v) => v.model.variant === "3.9-5.6gb"), false);

  const gpu16 = selectPlan({
    hardware: hw({
      platform: "linux",
      arch: "x64",
      totalRamGb: 32,
      gpu: { vendor: "nvidia", name: "RTX 4080", vramGb: 16, cudaVersion: "12.8" },
    }),
  });
  assert.equal(gpu16.family, "qwen4-35b-a3b");
  assert.equal(gpu16.variant, "11.8gb");

  const gpu24 = selectPlan({
    hardware: hw({
      platform: "linux",
      arch: "x64",
      totalRamGb: 64,
      gpu: { vendor: "nvidia", name: "RTX 4090", vramGb: 24, cudaVersion: "12.8" },
    }),
  });
  assert.equal(gpu24.family, "qwen4-35b-a3b");
  assert.equal(gpu24.variant, "14.0gb");
});

test("buildLamqLaunchSpec configures single-stream --drafter + fp16 for Inkling vs q8_0 for Qwen4", () => {
  const mac24 = hw({ totalRamGb: 24 });
  const inklingPlan = selectPlan({ hardware: mac24, model: "inkling-2-mini" });
  const inklingLaunch = buildLamqLaunchSpec({
    lamqBin: "/tmp/lamq",
    modelDir: "/tmp/inkling",
    drafterDir: "/tmp/drafter",
    modelId: "inkling-2-mini",
    plan: inklingPlan,
    internalPort: 9999,
  });
  assert.ok(inklingLaunch.args.includes("--drafter"));
  assert.ok(inklingLaunch.args.includes("/tmp/drafter"));
  assert.equal(inklingLaunch.args[inklingLaunch.args.indexOf("--max-batch") + 1], "1");
  assert.equal(inklingLaunch.args[inklingLaunch.args.indexOf("--prompt-cache") + 1], "1");
  assert.equal(inklingLaunch.args.includes("--global-kv"), false);

  const qwenPlan = selectPlan({ hardware: mac24, model: "qwen4-35b-a3b" });
  const qwenLaunch = buildLamqLaunchSpec({
    lamqBin: "/tmp/lamq",
    modelDir: "/tmp/qwen4",
    modelId: "qwen4-35b-a3b",
    plan: qwenPlan,
    internalPort: 9999,
  });
  const qKvIdx = qwenLaunch.args.indexOf("--global-kv");
  assert.equal(qwenLaunch.args[qKvIdx + 1], "q8_0");
  assert.ok(qwenLaunch.args.includes("--prompt-cache"));
});

test("Windows always auto-selects llama.cpp and rejects forced lamq", () => {
  const winNvidia16 = hw({
    platform: "win32",
    arch: "x64",
    totalRamGb: 32,
    gpu: { vendor: "nvidia", name: "RTX 4080", vramGb: 16, cudaVersion: "12.4", vulkan: true },
  });
  const plan16 = selectPlan({ hardware: winNvidia16 });
  assert.equal(plan16.family, "inkling-2-mini");
  assert.equal(plan16.engine, "llama");
  assert.equal(plan16.device, "cuda");
  assert.equal(plan16.variant, "ud-q2_k_xl");
  assert.deepEqual(plan16.model.renameSuffix, [".gguf_file", ".gguf"]);

  const winNvidia24 = hw({
    platform: "win32",
    arch: "x64",
    totalRamGb: 64,
    gpu: { vendor: "nvidia", name: "RTX 4090", vramGb: 24, cudaVersion: "12.4", vulkan: true },
  });
  const plan24 = selectPlan({ hardware: winNvidia24 });
  assert.equal(plan24.family, "qwen4-35b-a3b");
  assert.equal(plan24.engine, "llama");
  assert.equal(plan24.device, "cuda");
  assert.equal(plan24.variant, "ud-iq2_xxs");

  assert.throws(() => selectPlan({ hardware: winNvidia16, engine: "lamq" }), /not supported/i);
});

test("AMD Vulkan enables GGML_VK_DISABLE_COOPMAT=1 and only adds Qwen4 MoE offload for Qwen4", () => {
  const amdWin = hw({
    platform: "win32",
    arch: "x64",
    totalRamGb: 64,
    gpu: { vendor: "amd", name: "Radeon 8060S", vramGb: 32, vulkan: true },
  });

  const inklingPlan = selectPlan({ hardware: amdWin, model: "inkling-2-mini" });
  const inklingLaunch = buildLlamaLaunchSpec({
    llamaBin: "C:\\ping\\llama-server.exe",
    modelDir: "C:\\ping\\models\\inkling",
    modelId: "inkling-2-mini",
    plan: inklingPlan,
    hardware: amdWin,
    internalPort: 9999,
  });
  assert.equal(inklingLaunch.env?.GGML_VK_DISABLE_COOPMAT, "1");
  assert.ok(inklingLaunch.args.includes("--jinja"));
  assert.equal(inklingLaunch.args.includes("per_layer_token_embd=CPU"), false);

  const qwenPlan = selectPlan({ hardware: amdWin, model: "qwen4-35b-a3b" });
  const qwenLaunch = buildLlamaLaunchSpec({
    llamaBin: "C:\\ping\\llama-server.exe",
    modelDir: "C:\\ping\\models\\qwen4",
    modelId: "qwen4-35b-a3b",
    plan: qwenPlan,
    hardware: amdWin,
    internalPort: 9999,
  });
  assert.equal(qwenLaunch.env?.GGML_VK_DISABLE_COOPMAT, "1");
  assert.ok(qwenLaunch.args.includes("per_layer_token_embd=CPU"));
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
    "cudart-llama-bin-ubuntu-cuda-12.8-x64.tar.gz",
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
