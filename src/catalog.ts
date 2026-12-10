import type {
  EngineKind,
  EnginePreference,
  ExecutionPlan,
  HardwareProfile,
  ModelSpec,
  RouterMode,
  TierId,
  TierPreference,
} from "./types.js";

/**
 * Verified Qwen4-35B-A3B model catalog for both LookAtMyQuant (LAMQ v3)
 * and llama.cpp (Unsloth Dynamic v3.1 GGUF).
 */
export const MODEL_CATALOG: readonly ModelSpec[] = [
  // LookAtMyQuant v3 lineup (Apple Silicon MLX & Linux NVIDIA CUDA)
  {
    id: "lamq-tiny",
    engine: "lamq",
    tier: "tiny",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-3.5-17.1GB",
    label: "Qwen4-35B-A3B LAMQ 3.5 GB split",
    peakRamGb: 3.5,
    diskGb: 19.93,
    isSplit: true,
    defaultContext: 32768,
    defaultRouterMode: "stock",
  },
  {
    id: "lamq-small",
    engine: "lamq",
    tier: "small",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-5.3-17.5GB",
    label: "Qwen4-35B-A3B LAMQ 5.3 GB split",
    peakRamGb: 5.3,
    diskGb: 22.09,
    isSplit: true,
    defaultContext: 32768,
    defaultRouterMode: "stock",
  },
  {
    id: "lamq-medium",
    engine: "lamq",
    tier: "medium",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-11.8GB",
    label: "Qwen4-35B-A3B LAMQ 11.8 GB",
    peakRamGb: 11.8,
    diskGb: 19.77,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-large",
    engine: "lamq",
    tier: "large",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-14.0GB",
    label: "Qwen4-35B-A3B LAMQ 14.0 GB",
    peakRamGb: 14.0,
    diskGb: 21.94,
    isSplit: false,
    defaultContext: 65536,
  },

  // llama.cpp cross-platform fallback lineup (Windows, Intel Mac, Linux AMD/Intel/CPU, or --engine llama)
  {
    id: "llama-tiny",
    engine: "llama",
    tier: "tiny",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-IQ1_S",
    entryFile: "Qwen4-35B-A3B-UD-IQ1_S-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-IQ1_S",
    peakRamGb: 10.5,
    diskGb: 21.27,
    defaultContext: 32768,
  },
  {
    id: "llama-small",
    engine: "llama",
    tier: "small",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-IQ2_XXS",
    entryFile: "Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-IQ2_XXS",
    peakRamGb: 12.6,
    diskGb: 23.4,
    defaultContext: 32768,
  },
  {
    id: "llama-medium",
    engine: "llama",
    tier: "medium",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-Q2_K_XL",
    entryFile: "Qwen4-35B-A3B-UD-Q2_K_XL-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-Q2_K_XL",
    peakRamGb: 17.0,
    diskGb: 27.68,
    defaultContext: 65536,
  },
  {
    id: "llama-large",
    engine: "llama",
    tier: "large",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-Q3_K_XL",
    entryFile: "Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-Q3_K_XL",
    peakRamGb: 20.5,
    diskGb: 30.88,
    defaultContext: 65536,
  },
];

export function findModel(engine: EngineKind, tier: TierId): ModelSpec {
  const found = MODEL_CATALOG.find((m) => m.engine === engine && m.tier === tier);
  if (!found) {
    throw new Error(`Unknown model combination: engine=${engine}, tier=${tier}`);
  }
  return found;
}

export function supportsLamq(hw: HardwareProfile): { supported: boolean; device?: "mlx" | "cuda"; reason: string } {
  if (hw.platform === "darwin" && hw.arch === "arm64") {
    return { supported: true, device: "mlx", reason: "Apple Silicon (MLX)" };
  }
  if (hw.platform === "linux" && hw.gpu.vendor === "nvidia" && hw.gpu.vramGb >= 4) {
    return {
      supported: true,
      device: "cuda",
      reason: `Linux NVIDIA CUDA (${hw.gpu.name}, ${hw.gpu.vramGb} GB VRAM)`,
    };
  }
  if (hw.platform === "win32") {
    return { supported: false, reason: "Windows uses native llama-server (LAMQ requires POSIX pread)" };
  }
  return { supported: false, reason: `${hw.platform}/${hw.arch} (${hw.gpu.name}) uses native llama-server` };
}

function chooseLlamaDevice(hw: HardwareProfile): ExecutionPlan["device"] {
  if (hw.platform === "darwin" && hw.arch === "arm64") return "mlx";
  if (hw.gpu.vendor === "nvidia") return "cuda";
  if (hw.gpu.vendor === "amd" && hw.gpu.rocm && hw.platform === "linux") return "rocm";
  if (hw.gpu.vulkan) return "vulkan";
  return "cpu";
}

function pickLamqTier(hw: HardwareProfile, device: "mlx" | "cuda"): TierId {
  if (device === "mlx") {
    // Keep plenty of unified-memory headroom for OS + browser + Pine.
    // On 16 GB or smaller Macs, 3.5 GB split avoids swapping completely.
    // On 24 GB Macs, 11.8 GB all-RAM fits in half of RAM and runs ~4x faster than split!
    if (hw.totalRamGb <= 16) return "tiny";
    if (hw.totalRamGb <= 32) return "medium";
    return "large";
  }
  // CUDA discrete GPU VRAM thresholds
  const vram = hw.gpu.vramGb;
  if (vram <= 6.5) return "tiny";
  if (vram <= 12.5) return "small";
  if (vram <= 18) return "medium";
  return "large";
}

function pickLlamaTier(hw: HardwareProfile): TierId {
  // Effective budget: VRAM if large discrete GPU, else system RAM.
  const budgetGb = hw.gpu.vendor === "nvidia" && hw.gpu.vramGb >= 12
    ? hw.gpu.vramGb
    : hw.totalRamGb;
  if (budgetGb <= 16) return "tiny";
  if (budgetGb <= 26) return "small";
  if (budgetGb <= 40) return "medium";
  return "large";
}

export interface SelectPlanInput {
  hardware: HardwareProfile;
  engine?: EnginePreference;
  tier?: TierPreference;
  context?: number;
  routerMode?: RouterMode;
}

export function selectPlan(input: SelectPlanInput): ExecutionPlan {
  const { hardware } = input;
  const enginePref = input.engine ?? "auto";
  const tierPref = input.tier ?? "auto";
  const lamqCheck = supportsLamq(hardware);

  let engine: EngineKind;
  let device: ExecutionPlan["device"];
  let reason: string;
  let allowFallback = false;

  if (enginePref === "lamq") {
    if (!lamqCheck.supported || !lamqCheck.device) {
      throw new Error(`Engine "lamq" is not supported on this machine: ${lamqCheck.reason}. Use --engine llama or --engine auto.`);
    }
    engine = "lamq";
    device = lamqCheck.device;
    reason = `Forced lamq on ${lamqCheck.reason}`;
  } else if (enginePref === "llama") {
    engine = "llama";
    device = chooseLlamaDevice(hardware);
    reason = `Forced llama.cpp (${device})`;
  } else if (lamqCheck.supported && lamqCheck.device) {
    engine = "lamq";
    device = lamqCheck.device;
    reason = `Auto-selected LookAtMyQuant on ${lamqCheck.reason}`;
    allowFallback = true;
  } else {
    engine = "llama";
    device = chooseLlamaDevice(hardware);
    reason = `Auto-selected llama.cpp (${device}): ${lamqCheck.reason}`;
  }

  const tier: TierId = tierPref !== "auto"
    ? tierPref
    : engine === "lamq"
      ? pickLamqTier(hardware, device as "mlx" | "cuda")
      : pickLlamaTier(hardware);

  const model = findModel(engine, tier);
  const context = input.context ?? model.defaultContext;
  const routerMode = model.isSplit ? (input.routerMode ?? model.defaultRouterMode ?? "stock") : undefined;

  return {
    engine,
    tier,
    model,
    context,
    routerMode,
    device,
    reason,
    allowFallback,
  };
}
