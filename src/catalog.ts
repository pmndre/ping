import type {
  EngineKind,
  EnginePreference,
  ExecutionPlan,
  HardwareProfile,
  ModelFamilyId,
  ModelFamilyInfo,
  ModelFamilyPreference,
  ModelSpec,
  RouterMode,
  TierId,
  TierPreference,
} from "./types.js";

const INKLING_DRAFTER_REPO = "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-drafter";
const INKLING_DRAFTER_FILES = [
  "manifest.json",
  "config.json",
  "mtp_4bit.safetensors",
  "shortlist_freq_32k.npy",
] as const;

export const MODEL_FAMILIES: readonly ModelFamilyInfo[] = [
  {
    id: "inkling-2-mini",
    name: "Inkling-2-Mini",
    params: "26.4B MoE · 5.4B active",
    license: "Apache-2.0",
    tagline: "Fastest & nimble · 4-bit DSpark drafter · strong coding & reasoning",
    speedNote: "115–140 tok/s drafted · 1,500–1,784 tok/s prefill (M5 Max)",
    reasoningNote: "94–97.5% GSM8K · 85–95.7% HumanEval · 86.6% GPQA · 16/16 16k recall",
    drafterNote: "179 MB 4-bit DSpark drafter + continuous batching & prefix cache",
    defaultModelId: "inkling-2-mini",
  },
  {
    id: "qwen4-35b-a3b",
    name: "Qwen4-35B-A3B",
    params: "35B MoE · 3B active",
    license: "Apache-2.0",
    tagline: "Stronger agentic tool-use & factual knowledge · heavier disk & slower prefill",
    speedNote: "32–44 tok/s in RAM (+ native 3-bit MTP) · ~10 tok/s SSD split (M5 Max)",
    reasoningNote: "95.3% AIME 2025 · 86–87.9% GPQA Diamond · 69–72% LiveCodeBench v6",
    drafterNote: "374 MB native 3-bit MTP head auto-loaded on full builds",
    defaultModelId: "qwen4-35b-a3b",
  },
];

export function getModelFamily(id: ModelFamilyId): ModelFamilyInfo {
  const found = MODEL_FAMILIES.find((f) => f.id === id);
  if (!found) throw new Error(`Unknown model family: ${id}`);
  return found;
}

/**
 * Parse an incoming OpenAI `model` field into a catalog family + optional variant.
 * Accepts aliases (`inkling`, `qwen4`, `inkling-2-mini`, `qwen4-35b-a3b`),
 * provider-prefixed forms (`ping/qwen4-35b-a3b`), variant suffixes
 * (`inkling-2-mini:5.4gb`, `qwen4@14.0gb`), and exact catalog spec IDs.
 */
export function parseModelIdentifier(raw: string): { family: ModelFamilyId; variant?: string } | null {
  let norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm.startsWith("ping/")) {
    norm = norm.slice(5);
  }

  // Exact catalog ID match (e.g. "lamq-inkling-5.4gb").
  const exactSpec = MODEL_CATALOG.find((m) => m.id === norm);
  if (exactSpec) {
    return { family: exactSpec.family, variant: exactSpec.variant };
  }

  let base = norm;
  let variant: string | undefined;
  const sepIdx = norm.search(/[:@]/);
  if (sepIdx !== -1) {
    base = norm.slice(0, sepIdx).trim();
    const v = norm.slice(sepIdx + 1).trim();
    if (v) variant = v;
  }

  if (base === "inkling" || base === "inkling-2-mini" || base === "inkling2") {
    return { family: "inkling-2-mini", variant };
  }
  if (base === "qwen4" || base === "qwen4-35b-a3b" || base === "qwen") {
    return { family: "qwen4-35b-a3b", variant };
  }
  return null;
}

/**
 * Verified catalog for Inkling-2-Mini and Qwen4-35B-A3B across LookAtMyQuant (LAMQ)
 * and llama.cpp (Unsloth Dynamic GGUF). Numbers are drawn from LookAtMyQuant's published cards.
 */
export const MODEL_CATALOG: readonly ModelSpec[] = [
  // =========================================================================
  // Inkling-2-Mini — LookAtMyQuant (Apple Silicon MLX & Linux NVIDIA CUDA)
  // =========================================================================
  {
    id: "lamq-inkling-12.8gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "large",
    variant: "12.8gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-12.8GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 12.8 GB",
    shortLabel: "12.8 GB",
    summary: "BF16 teacher parity · highest fidelity",
    speedNote: "126/76 tok/s drafted (math/code) · 1,556 tok/s prefill (M5 Max)",
    reasoningNote: "96.0% GSM8K · 95.7% HumanEval · 16/16 16k recall · 0.008 KL",
    peakRamGb: 13.5,
    diskGb: 12.74,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-inkling-11.2gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "large",
    variant: "11.2gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-11.2GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 11.2 GB",
    shortLabel: "11.2 GB",
    summary: "Highest benchmark average (96.3%)",
    speedNote: "117/88 tok/s drafted (math/code) · 1,540 tok/s prefill (M5 Max)",
    reasoningNote: "97.5% GSM8K · 95.1% HumanEval · 0.013 KL",
    peakRamGb: 12.0,
    diskGb: 11.16,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-inkling-8.9gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "medium",
    variant: "8.9gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-8.9GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 8.9 GB",
    shortLabel: "8.9 GB",
    summary: "Best speed + reasoning balance · fastest prefill & drafted decode",
    speedNote: "140/96 tok/s drafted (math/code) · 1,784 tok/s prefill (M5 Max)",
    reasoningNote: "96.5% GSM8K · 94.5% HumanEval · 15/16 16k recall · 0.028 KL",
    peakRamGb: 9.7,
    diskGb: 8.85,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-inkling-5.4gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "small",
    variant: "5.4gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-5.4GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 5.4 GB",
    shortLabel: "5.4 GB",
    summary: "Compact & snappy · best sub-2 bpp quality, fastest code decode",
    speedNote: "116/105 tok/s drafted (math/code) · 1,552 tok/s prefill (M5 Max)",
    reasoningNote: "93.5% GSM8K · 85.4% HumanEval · 0.086 KL",
    peakRamGb: 6.4,
    diskGb: 5.38,
    isSplit: false,
    defaultContext: 32768,
  },
  {
    id: "lamq-inkling-4.7gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "tiny",
    variant: "4.7gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-4.7GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 4.7 GB",
    shortLabel: "4.7 GB",
    summary: "Ultra-light all-in-RAM · fits 8–12 GB machines with drafter",
    speedNote: "126/100 tok/s drafted (math/code) · 1,497 tok/s prefill (M5 Max)",
    reasoningNote: "94.5% GSM8K · 78.0% HumanEval · 0.118 KL",
    peakRamGb: 5.8,
    diskGb: 4.72,
    isSplit: false,
    defaultContext: 32768,
  },
  {
    id: "lamq-inkling-3.9gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "tiny",
    variant: "3.9gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-3.9GB",
    drafterRepo: INKLING_DRAFTER_REPO,
    drafterFiles: INKLING_DRAFTER_FILES,
    drafterDiskGb: 0.18,
    label: "Inkling-2-Mini LAMQ 3.9 GB",
    shortLabel: "3.9 GB",
    summary: "Smallest all-in-RAM build · fits 8 GB Macs with drafter",
    speedNote: "118/96 tok/s drafted (math/code) · 1,353 tok/s prefill (M5 Max)",
    reasoningNote: "88.5% GSM8K · 70.7% HumanEval · 0.219 KL",
    peakRamGb: 4.9,
    diskGb: 3.85,
    isSplit: false,
    defaultContext: 32768,
  },
  {
    id: "lamq-inkling-3.9-5.6gb",
    family: "inkling-2-mini",
    engine: "lamq",
    tier: "tiny",
    variant: "3.9-5.6gb",
    repo: "shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-3.9-5.6GB",
    devices: ["mlx"],
    label: "Inkling-2-Mini LAMQ 3.9+5.6 GB flash split",
    shortLabel: "3.9+5.6 GB split",
    summary: "High quality in 3.9 GB RAM by streaming cold experts from SSD",
    speedNote: "~9–11 tok/s · streams cold experts from SSD (no drafter)",
    reasoningNote: "96.5% of BF16 macro-4 · 16/16 16k recall",
    peakRamGb: 3.9,
    diskGb: 9.46,
    isSplit: true,
    defaultContext: 32768,
  },

  // =========================================================================
  // Inkling-2-Mini — llama.cpp GGUF (Windows, Intel Mac, AMD/Intel/CPU)
  // =========================================================================
  {
    id: "llama-inkling-tiny",
    family: "inkling-2-mini",
    engine: "llama",
    tier: "tiny",
    variant: "ud-iq1_s",
    repo: "unsloth/Inkling-2-Mini-GGUF",
    subpath: "Mainline_Support",
    includeFiles: ["Inkling-2-Mini-UD-IQ1_S.gguf_file"],
    renameSuffix: [".gguf_file", ".gguf"],
    entryFile: "Inkling-2-Mini-UD-IQ1_S.gguf",
    label: "Inkling-2-Mini GGUF UD-IQ1_S",
    shortLabel: "UD-IQ1_S",
    summary: "Smallest GGUF build for 12–16 GB RAM",
    speedNote: "Fastest GGUF decode (llama-server)",
    reasoningNote: "Dynamic ~1.8 bpw Unsloth quant",
    peakRamGb: 9.0,
    diskGb: 7.76,
    defaultContext: 32768,
  },
  {
    id: "llama-inkling-small",
    family: "inkling-2-mini",
    engine: "llama",
    tier: "small",
    variant: "ud-q2_k_xl",
    repo: "unsloth/Inkling-2-Mini-GGUF",
    subpath: "Mainline_Support",
    includeFiles: ["Inkling-2-Mini-UD-Q2_K_XL.gguf_file"],
    renameSuffix: [".gguf_file", ".gguf"],
    entryFile: "Inkling-2-Mini-UD-Q2_K_XL.gguf",
    label: "Inkling-2-Mini GGUF UD-Q2_K_XL",
    shortLabel: "UD-Q2_K_XL",
    summary: "Compact 2-bit Dynamic GGUF · good balance for 16 GB machines",
    speedNote: "Fast decode (llama-server)",
    reasoningNote: "Dynamic ~2.7 bpw Unsloth quant",
    peakRamGb: 10.6,
    diskGb: 9.14,
    defaultContext: 32768,
  },
  {
    id: "llama-inkling-medium",
    family: "inkling-2-mini",
    engine: "llama",
    tier: "medium",
    variant: "ud-q3_k_xl",
    repo: "unsloth/Inkling-2-Mini-GGUF",
    subpath: "Mainline_Support",
    includeFiles: ["Inkling-2-Mini-UD-Q3_K_XL.gguf_file"],
    renameSuffix: [".gguf_file", ".gguf"],
    entryFile: "Inkling-2-Mini-UD-Q3_K_XL.gguf",
    label: "Inkling-2-Mini GGUF UD-Q3_K_XL",
    shortLabel: "UD-Q3_K_XL",
    summary: "Strong 3-bit Dynamic GGUF for 24+ GB RAM",
    speedNote: "Balanced speed (llama-server)",
    reasoningNote: "Dynamic ~3.7 bpw Unsloth quant · near-Q4 quality",
    peakRamGb: 15.2,
    diskGb: 13.63,
    defaultContext: 65536,
  },
  {
    id: "llama-inkling-large",
    family: "inkling-2-mini",
    engine: "llama",
    tier: "large",
    variant: "ud-q4_k_xl",
    repo: "unsloth/Inkling-2-Mini-GGUF",
    subpath: "Mainline_Support",
    includeFiles: ["Inkling-2-Mini-UD-Q4_K_XL.gguf_file"],
    renameSuffix: [".gguf_file", ".gguf"],
    entryFile: "Inkling-2-Mini-UD-Q4_K_XL.gguf",
    label: "Inkling-2-Mini GGUF UD-Q4_K_XL",
    shortLabel: "UD-Q4_K_XL",
    summary: "Full 4-bit Dynamic GGUF for 32+ GB RAM",
    speedNote: "High precision (llama-server)",
    reasoningNote: "Dynamic 4-bit Unsloth quant · teacher-grade accuracy",
    peakRamGb: 19.5,
    diskGb: 17.63,
    defaultContext: 65536,
  },

  // =========================================================================
  // Qwen4-35B-A3B — LookAtMyQuant v3 (Apple Silicon MLX & Linux NVIDIA CUDA)
  // =========================================================================
  {
    id: "lamq-qwen4-large",
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "large",
    variant: "14.0gb",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-14.0GB",
    label: "Qwen4-35B-A3B LAMQ 14.0 GB",
    shortLabel: "14.0 GB",
    summary: "Highest Qwen4 quality · matches BF16 (85.1% 3-task avg)",
    speedNote: "~32 tok/s + native 3-bit MTP (M5 Max)",
    reasoningNote: "95.3% AIME 2025 · 87.9% GPQA Diamond · 72.0% LiveCodeBench",
    peakRamGb: 14.0,
    diskGb: 21.94,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-qwen4-medium",
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "medium",
    variant: "11.8gb",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-11.8GB",
    label: "Qwen4-35B-A3B LAMQ 11.8 GB",
    shortLabel: "11.8 GB",
    summary: "Fastest all-in-RAM Qwen4 · strong tool-use & reasoning",
    speedNote: "~44 tok/s + native 3-bit MTP (M5 Max)",
    reasoningNote: "95.3% AIME 2025 · 86.0% GPQA Diamond · 69.1% LiveCodeBench",
    peakRamGb: 11.8,
    diskGb: 19.77,
    isSplit: false,
    defaultContext: 65536,
  },
  {
    id: "lamq-qwen4-small",
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "small",
    variant: "5.3-17.5gb",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-5.3-17.5GB",
    label: "Qwen4-35B-A3B LAMQ 5.3 GB split",
    shortLabel: "5.3 GB split",
    summary: "Full 14 GB quality in 5.3 GB RAM by streaming cold experts from SSD",
    speedNote: "~10–13 tok/s (SSD split, stock/fast router)",
    reasoningNote: "95.3% AIME 2025 · 87.9% GPQA Diamond · 72.0% LiveCodeBench",
    peakRamGb: 5.3,
    diskGb: 22.09,
    isSplit: true,
    defaultContext: 32768,
    defaultRouterMode: "stock",
  },
  {
    id: "lamq-qwen4-tiny",
    family: "qwen4-35b-a3b",
    engine: "lamq",
    tier: "tiny",
    variant: "3.5-17.1gb",
    repo: "shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-3.5-17.1GB",
    label: "Qwen4-35B-A3B LAMQ 3.5 GB split",
    shortLabel: "3.5 GB split",
    summary: "Full 11.8 GB quality in 3.5 GB RAM · runs on 8–16 GB machines",
    speedNote: "~10–13 tok/s (SSD split, stock/fast router)",
    reasoningNote: "95.3% AIME 2025 · 86.0% GPQA Diamond · 69.1% LiveCodeBench",
    peakRamGb: 3.5,
    diskGb: 19.93,
    isSplit: true,
    defaultContext: 32768,
    defaultRouterMode: "stock",
  },

  // =========================================================================
  // Qwen4-35B-A3B — llama.cpp GGUF (Windows, Intel Mac, AMD/Intel/CPU)
  // =========================================================================
  {
    id: "llama-qwen4-tiny",
    family: "qwen4-35b-a3b",
    engine: "llama",
    tier: "tiny",
    variant: "ud-iq1_s",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-IQ1_S",
    entryFile: "Qwen4-35B-A3B-UD-IQ1_S-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-IQ1_S",
    shortLabel: "UD-IQ1_S",
    summary: "Smallest Qwen4 GGUF for 16 GB RAM",
    speedNote: "Fastest Qwen4 GGUF decode (llama-server)",
    reasoningNote: "Unsloth Dynamic v3.1 ~1.8 bpw",
    peakRamGb: 10.5,
    diskGb: 21.27,
    defaultContext: 32768,
  },
  {
    id: "llama-qwen4-small",
    family: "qwen4-35b-a3b",
    engine: "llama",
    tier: "small",
    variant: "ud-iq2_xxs",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-IQ2_XXS",
    entryFile: "Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-IQ2_XXS",
    shortLabel: "UD-IQ2_XXS",
    summary: "Compact 2-bit Qwen4 GGUF for 16–24 GB RAM",
    speedNote: "Fast Qwen4 GGUF decode (llama-server)",
    reasoningNote: "Unsloth Dynamic v3.1 ~2.2 bpw",
    peakRamGb: 12.6,
    diskGb: 23.4,
    defaultContext: 32768,
  },
  {
    id: "llama-qwen4-medium",
    family: "qwen4-35b-a3b",
    engine: "llama",
    tier: "medium",
    variant: "ud-q2_k_xl",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-Q2_K_XL",
    entryFile: "Qwen4-35B-A3B-UD-Q2_K_XL-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-Q2_K_XL",
    shortLabel: "UD-Q2_K_XL",
    summary: "Balanced 2-bit XL Qwen4 GGUF for 24–32 GB RAM",
    speedNote: "Balanced decode (llama-server)",
    reasoningNote: "Unsloth Dynamic v3.1 Q2_K_XL",
    peakRamGb: 17.0,
    diskGb: 27.68,
    defaultContext: 65536,
  },
  {
    id: "llama-qwen4-large",
    family: "qwen4-35b-a3b",
    engine: "llama",
    tier: "large",
    variant: "ud-q3_k_xl",
    repo: "unsloth/Qwen4-35B-A3B-GGUF",
    subpath: "UD-Q3_K_XL",
    entryFile: "Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
    label: "Qwen4-35B-A3B GGUF UD-Q3_K_XL",
    shortLabel: "UD-Q3_K_XL",
    summary: "High-precision 3-bit XL Qwen4 GGUF for 32+ GB RAM",
    speedNote: "Highest quality GGUF (llama-server)",
    reasoningNote: "Unsloth Dynamic v3.1 Q3_K_XL",
    peakRamGb: 20.5,
    diskGb: 30.88,
    defaultContext: 65536,
  },
];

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

export function resolveEngineAndDevice(
  hardware: HardwareProfile,
  enginePref: EnginePreference = "auto",
): { engine: EngineKind; device: ExecutionPlan["device"]; reason: string; allowFallback: boolean } {
  const lamqCheck = supportsLamq(hardware);
  if (enginePref === "lamq") {
    if (!lamqCheck.supported || !lamqCheck.device) {
      throw new Error(
        `Engine "lamq" is not supported on this machine: ${lamqCheck.reason}. Use --engine llama or --engine auto.`,
      );
    }
    return { engine: "lamq", device: lamqCheck.device, reason: `Forced lamq on ${lamqCheck.reason}`, allowFallback: false };
  }
  if (enginePref === "llama") {
    const device = chooseLlamaDevice(hardware);
    return { engine: "llama", device, reason: `Forced llama.cpp (${device})`, allowFallback: false };
  }
  if (lamqCheck.supported && lamqCheck.device) {
    return {
      engine: "lamq",
      device: lamqCheck.device,
      reason: `Auto-selected LookAtMyQuant on ${lamqCheck.reason}`,
      allowFallback: true,
    };
  }
  const device = chooseLlamaDevice(hardware);
  return {
    engine: "llama",
    device,
    reason: `Auto-selected llama.cpp (${device}): ${lamqCheck.reason}`,
    allowFallback: false,
  };
}

function effectiveMemoryBudgetGb(hw: HardwareProfile, engine: EngineKind, device: ExecutionPlan["device"]): number {
  if (engine === "lamq" && device === "cuda") {
    return hw.gpu.vramGb;
  }
  if (engine === "llama" && hw.gpu.vendor === "nvidia" && hw.gpu.vramGb >= 12) {
    return hw.gpu.vramGb;
  }
  return hw.totalRamGb;
}

/** Maximum model peakRamGb that can comfortably run on this machine (leaving OS + KV headroom). */
export function maxComfortableRamGb(hw: HardwareProfile, engine: EngineKind, device: ExecutionPlan["device"]): number {
  const budget = effectiveMemoryBudgetGb(hw, engine, device);
  const usingDiscreteVram =
    (engine === "lamq" && device === "cuda") ||
    (engine === "llama" && hw.gpu.vendor === "nvidia" && hw.gpu.vramGb >= 12);
  if (usingDiscreteVram) {
    // Discrete VRAM doesn't share with OS; leave ~1.2 GB for KV + kernels.
    return Math.max(4, budget - 1.2);
  }
  if (device === "mlx" && hw.macosMemory?.customLimitActive) {
    // OS reserve is already carved out by iogpu.wired_limit_mb; leave ~1.2 GB for KV + Metal runtime.
    return Math.max(4, hw.macosMemory.gpuLimitGb - 1.2);
  }
  // Unified / system RAM: keep ~22% (at least 2.5 GB) free for OS, Pine, and KV cache.
  return Math.max(4, Math.min(budget * 0.78, budget - 2.5));
}

function pickRecommendedVariant(
  hw: HardwareProfile,
  family: ModelFamilyId,
  engine: EngineKind,
  device: ExecutionPlan["device"],
): string {
  const budget = effectiveMemoryBudgetGb(hw, engine, device);
  const customMlxGpuGb =
    device === "mlx" && hw.macosMemory?.customLimitActive ? hw.macosMemory.gpuLimitGb : null;

  if (family === "inkling-2-mini") {
    if (engine === "lamq") {
      if (device === "mlx") {
        if (customMlxGpuGb !== null) {
          // Dedicated wired GPU pool (OS reserve already subtracted); leave ~1.2–1.5 GB for KV + drafter.
          if (customMlxGpuGb < 6.8) return "3.9gb";
          if (customMlxGpuGb < 7.8) return "4.7gb";
          if (customMlxGpuGb < 11.2) return "5.4gb";
          if (customMlxGpuGb < 13.5) return "8.9gb";
          if (customMlxGpuGb < 15.0) return "11.2gb";
          return "12.8gb";
        }
        // Default macOS (~75% GPU cap): value speed + reasoning while preserving OS & KV headroom.
        if (budget <= 8) return "3.9gb";
        if (budget <= 12) return "5.4gb";
        if (budget <= 24) return "8.9gb";
        if (budget <= 32) return "11.2gb";
        return "12.8gb";
      }
      // Linux NVIDIA CUDA VRAM thresholds (includes ~1.5 GB headroom for KV + drafter).
      if (budget <= 7) return "3.9gb";
      if (budget <= 9) return "5.4gb";
      if (budget <= 13) return "8.9gb";
      if (budget <= 16) return "11.2gb";
      return "12.8gb";
    }
    // llama.cpp GGUF
    if (budget <= 14) return "ud-iq1_s";
    if (budget <= 20) return "ud-q2_k_xl";
    if (budget <= 30) return "ud-q3_k_xl";
    return "ud-q4_k_xl";
  }

  // qwen4-35b-a3b
  if (engine === "lamq") {
    if (device === "mlx") {
      if (customMlxGpuGb !== null) {
        // Dedicated wired GPU pool (OS reserve already subtracted):
        // >=13.2 GB fits full in-RAM 11.8gb; >=17.5 GB fits 14.0gb comfortably with KV cache.
        if (customMlxGpuGb < 13.2) return "3.5-17.1gb";
        if (customMlxGpuGb < 17.5) return "11.8gb";
        return "14.0gb";
      }
      if (budget <= 16) return "3.5-17.1gb";
      if (budget <= 32) return "11.8gb";
      return "14.0gb";
    }
    if (budget <= 6.5) return "3.5-17.1gb";
    if (budget <= 12.5) return "5.3-17.5gb";
    if (budget <= 18) return "11.8gb";
    return "14.0gb";
  }
  if (budget <= 16) return "ud-iq1_s";
  if (budget <= 26) return "ud-iq2_xxs";
  if (budget <= 40) return "ud-q2_k_xl";
  return "ud-q3_k_xl";
}

function variantForTier(family: ModelFamilyId, engine: EngineKind, tier: TierId): string {
  if (family === "inkling-2-mini" && engine === "lamq") {
    if (tier === "tiny") return "3.9gb";
    if (tier === "small") return "5.4gb";
    if (tier === "medium") return "8.9gb";
    return "12.8gb";
  }
  const found = MODEL_CATALOG.find((m) => m.family === family && m.engine === engine && m.tier === tier);
  if (!found) {
    throw new Error(`No ${engine} variant for ${family} at tier "${tier}"`);
  }
  return found.variant;
}

export function findModelByVariant(family: ModelFamilyId, engine: EngineKind, variant: string): ModelSpec {
  const norm = variant.trim().toLowerCase();
  const found = MODEL_CATALOG.find(
    (m) => m.family === family && m.engine === engine && (m.variant === norm || m.id === norm),
  );
  if (!found) {
    const valid = MODEL_CATALOG
      .filter((m) => m.family === family && m.engine === engine)
      .map((m) => m.variant)
      .join(", ");
    throw new Error(`Unknown variant "${variant}" for ${family} (${engine}). Available: ${valid}`);
  }
  return found;
}

export function findModel(engine: EngineKind, tier: TierId, family: ModelFamilyId = "inkling-2-mini"): ModelSpec {
  return findModelByVariant(family, engine, variantForTier(family, engine, tier));
}

export interface FamilyRecommendation {
  family: ModelFamilyId;
  reason: string;
}

/**
 * Make an educated hardware-aware model recommendation based on RAM/VRAM,
 * engine/accelerator, and free disk space:
 * - Prefer Qwen4-35B-A3B (stronger reasoning & agentic tool use) whenever an
 *   all-in-RAM/VRAM build fits comfortably on disk and in memory.
 * - Prefer Inkling-2-Mini (smaller footprint + 4-bit DSpark drafter on LAMQ)
 *   on tighter RAM/VRAM where Qwen4 would need SSD splitting or a crushed 1-bit
 *   GGUF quant, on low free disk space, or on modest CPU-only setups.
 */
export function pickRecommendedFamily(
  hw: HardwareProfile,
  engine: EngineKind,
  device: ExecutionPlan["device"],
): FamilyRecommendation {
  const maxRam = maxComfortableRamGb(hw, engine, device);
  const qwen4 = findModelByVariant(
    "qwen4-35b-a3b",
    engine,
    pickRecommendedVariant(hw, "qwen4-35b-a3b", engine, device),
  );
  const inkling = findModelByVariant(
    "inkling-2-mini",
    engine,
    pickRecommendedVariant(hw, "inkling-2-mini", engine, device),
  );

  const qwen4DiskNeed = qwen4.diskGb + 2;
  const inklingDiskNeed = inkling.diskGb + (inkling.drafterDiskGb ?? 0) + 2;
  const hasDiskInfo = hw.freeDiskGb > 0;
  const qwen4FitsDisk = !hasDiskInfo || hw.freeDiskGb >= qwen4DiskNeed;
  const inklingFitsDisk = !hasDiskInfo || hw.freeDiskGb >= inklingDiskNeed;

  if (!qwen4FitsDisk && inklingFitsDisk) {
    return {
      family: "inkling-2-mini",
      reason: `fits ${hw.freeDiskGb} GB free disk (Qwen4 needs ~${Math.ceil(qwen4.diskGb)} GB)`,
    };
  }

  if (engine === "lamq") {
    const memUnit =
      device === "cuda"
        ? `${hw.gpu.vramGb} GB VRAM`
        : hw.macosMemory?.customLimitActive
          ? `${hw.macosMemory.gpuLimitGb} GB GPU RAM (${hw.macosMemory.osReserveGb} GB left for macOS)`
          : `${hw.totalRamGb} GB unified RAM`;
    if (!qwen4.isSplit && qwen4.peakRamGb <= maxRam) {
      return {
        family: "qwen4-35b-a3b",
        reason: `full in-RAM Qwen4 (${qwen4.shortLabel}) fits comfortably in ${memUnit}`,
      };
    }
    return {
      family: "inkling-2-mini",
      reason: `fits in ${memUnit} with DSpark drafter (Qwen4 would need SSD splitting)`,
    };
  }

  const hasGpuAccel = device !== "cpu";
  if (qwen4.tier !== "tiny" && qwen4.peakRamGb <= maxRam) {
    if (hasGpuAccel || hw.totalRamGb >= 32) {
      const memDesc =
        hw.gpu.vendor === "nvidia" && hw.gpu.vramGb >= 12
          ? `${hw.gpu.vramGb} GB VRAM`
          : `${hw.totalRamGb} GB RAM`;
      return {
        family: "qwen4-35b-a3b",
        reason: `stronger reasoning model; ${qwen4.shortLabel} fits comfortably in ${memDesc} (${device})`,
      };
    }
  }

  return {
    family: "inkling-2-mini",
    reason:
      device === "cpu"
        ? `lighter footprint and higher-precision quant (${inkling.shortLabel}) on CPU-only hardware`
        : `higher-precision quant (${inkling.shortLabel}) fits comfortably without cramping memory`,
  };
}

export interface FittingFamilyOption {
  family: ModelFamilyInfo;
  recommended: boolean;
  recommendationReason?: string;
  recommendedVariant: ModelSpec;
  fittingCount: number;
}

export interface FittingVariantOption {
  model: ModelSpec;
  recommended: boolean;
}

/**
 * Return all model families ordered with the hardware-recommended family first.
 */
export function listFittingFamilies(
  hardware: HardwareProfile,
  enginePref: EnginePreference = "auto",
): FittingFamilyOption[] {
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const recPick = pickRecommendedFamily(hardware, engine, device);
  const ordered = [
    getModelFamily(recPick.family),
    ...MODEL_FAMILIES.filter((f) => f.id !== recPick.family),
  ];

  return ordered.map((family) => {
    const variants = listFittingVariants(hardware, family.id, enginePref);
    const rec = variants[0]?.model ?? findModelByVariant(family.id, engine, pickRecommendedVariant(hardware, family.id, engine, device));
    const isRec = family.id === recPick.family;
    return {
      family,
      recommended: isRec,
      recommendationReason: isRec ? recPick.reason : undefined,
      recommendedVariant: rec,
      fittingCount: variants.length,
    };
  });
}

/**
 * Return all variants for `family` that fit the machine's RAM/VRAM, with the
 * recommended variant always placed first.
 */
export function listFittingVariants(
  hardware: HardwareProfile,
  family: ModelFamilyId,
  enginePref: EnginePreference = "auto",
): FittingVariantOption[] {
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const maxRam = maxComfortableRamGb(hardware, engine, device);
  const recVariant = pickRecommendedVariant(hardware, family, engine, device);

  const compatible = MODEL_CATALOG.filter((m) => {
    if (m.family !== family || m.engine !== engine) return false;
    if (m.devices && (device === "mlx" || device === "cuda") && !m.devices.includes(device)) return false;
    return true;
  });

  let fitting = compatible.filter((m) => m.peakRamGb <= maxRam || m.variant === recVariant);
  if (fitting.length === 0 && compatible.length > 0) {
    // Always expose at least the smallest variant even on ultra-tight hardware.
    fitting = [[...compatible].sort((a, b) => a.peakRamGb - b.peakRamGb)[0]!];
  }

  // Put recommended first, then highest quality/RAM non-split variants, then SSD splits.
  const sorted = [...fitting].sort((a, b) => {
    if (a.variant === recVariant) return -1;
    if (b.variant === recVariant) return 1;
    const aSplit = a.isSplit ? 1 : 0;
    const bSplit = b.isSplit ? 1 : 0;
    if (aSplit !== bSplit) return aSplit - bSplit;
    return b.peakRamGb - a.peakRamGb;
  });

  return sorted.map((model) => ({
    model,
    recommended: model.variant === recVariant,
  }));
}

export interface SelectPlanInput {
  hardware: HardwareProfile;
  model?: ModelFamilyPreference;
  variant?: string;
  engine?: EnginePreference;
  tier?: TierPreference;
  context?: number;
  routerMode?: RouterMode;
}

export function selectPlan(input: SelectPlanInput): ExecutionPlan {
  const { hardware } = input;
  const enginePref = input.engine ?? "auto";
  const tierPref = input.tier ?? "auto";

  const { engine, device, reason: engineReason, allowFallback } = resolveEngineAndDevice(hardware, enginePref);
  const autoRec = pickRecommendedFamily(hardware, engine, device);
  const family: ModelFamilyId = input.model && input.model !== "auto" ? input.model : autoRec.family;
  const reason =
    input.model && input.model !== "auto"
      ? engineReason
      : `${engineReason}; recommended ${autoRec.family} (${autoRec.reason})`;

  let modelSpec: ModelSpec;
  if (input.variant && input.variant !== "auto") {
    modelSpec = findModelByVariant(family, engine, input.variant);
    if (modelSpec.devices && (device === "mlx" || device === "cuda") && !modelSpec.devices.includes(device)) {
      throw new Error(`Variant "${modelSpec.variant}" is only available on ${modelSpec.devices.join("/")}, not ${device}.`);
    }
  } else if (tierPref !== "auto") {
    modelSpec = findModelByVariant(family, engine, variantForTier(family, engine, tierPref));
  } else {
    modelSpec = findModelByVariant(family, engine, pickRecommendedVariant(hardware, family, engine, device));
  }

  const context = input.context ?? modelSpec.defaultContext;
  const routerMode = modelSpec.isSplit && family === "qwen4-35b-a3b"
    ? (input.routerMode ?? modelSpec.defaultRouterMode ?? "stock")
    : undefined;

  return {
    family,
    engine,
    tier: modelSpec.tier,
    variant: modelSpec.variant,
    model: modelSpec,
    context,
    routerMode,
    device,
    reason,
    allowFallback,
  };
}
