export type EngineKind = "lamq" | "llama";
export type EnginePreference = "auto" | EngineKind;
export type TierId = "tiny" | "small" | "medium" | "large";
export type TierPreference = "auto" | TierId;
export type RouterMode = "stock" | "balanced" | "fast";
export type GpuVendor = "apple" | "nvidia" | "amd" | "intel" | "none";

export interface GpuInfo {
  vendor: GpuVendor;
  name: string;
  vramGb: number;
  cudaVersion?: string;
  vulkan?: boolean;
  rocm?: boolean;
  unifiedMemory?: boolean;
}

export interface HardwareProfile {
  platform: NodeJS.Platform;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamGb: number;
  freeRamGb: number;
  freeDiskGb: number;
  gpu: GpuInfo;
}

export interface ModelSpec {
  id: string;
  engine: EngineKind;
  tier: TierId;
  /** Hugging Face repo ID, e.g. shinmegamiboson/Qwen4-35B-A3B-LookAtMyQuant-3.5-17.1GB */
  repo: string;
  /** Optional subfolder inside the HF repo (used by GGUF repos). */
  subpath?: string;
  /** Entry model filename inside subpath (for GGUF multi-part models, the 00001 part). */
  entryFile?: string;
  /** Human-readable label shown in CLI / Pine UI. */
  label: string;
  /** Approximate peak RAM/VRAM in GB. */
  peakRamGb: number;
  /** Approximate download & disk footprint in GB. */
  diskGb: number;
  /** Whether this tier uses LAMQ flash-offload split experts. */
  isSplit?: boolean;
  /** Recommended default context length for this tier. */
  defaultContext: number;
  /** Optional default router mode for LAMQ split models. */
  defaultRouterMode?: RouterMode;
}

export interface ExecutionPlan {
  engine: EngineKind;
  tier: TierId;
  model: ModelSpec;
  context: number;
  routerMode?: RouterMode;
  device: "mlx" | "cuda" | "vulkan" | "rocm" | "cpu";
  reason: string;
  /** If true and primary engine bootstrap fails, fall back to llama.cpp automatically. */
  allowFallback: boolean;
}

export type DaemonPhase =
  | "starting"
  | "probing"
  | "bootstrapping"
  | "downloading"
  | "loading"
  | "ready"
  | "idle"
  | "restarting"
  | "error"
  | "stopping";

export interface TransferProgress {
  phase: "bootstrapping" | "downloading";
  label: string;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  speedBps: number;
  etaSec: number | null;
  percent: number;
  currentFile?: string;
}

export interface PingStatus {
  ok: boolean;
  ready: boolean;
  phase: DaemonPhase;
  version: string;
  pid: number;
  host: string;
  port: number;
  url: string;
  modelId: string;
  engine?: EngineKind;
  device?: ExecutionPlan["device"];
  tier?: TierId;
  repo?: string;
  label?: string;
  context?: number;
  peakRamGb?: number;
  diskGb?: number;
  startedAt: string;
  readyAt?: string;
  restarts: number;
  lastError?: string;
  progress?: TransferProgress;
  hardware?: HardwareProfile;
}

export interface ServeOptions {
  home?: string;
  host?: string;
  port?: number;
  engine?: EnginePreference;
  tier?: TierPreference;
  routerMode?: RouterMode;
  context?: number;
  modelId?: string;
  idleTimeoutMin?: number;
  json?: boolean;
  quiet?: boolean;
  /** Skip checking/downloading if files already exist locally. */
  offline?: boolean;
}

export interface BackendLaunchSpec {
  engine: EngineKind;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  internalPort: number;
  healthPath: string;
  hasNativeProps: boolean;
}

export const DEFAULT_PORT = 7464;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_MODEL_ID = "qwen4-35b-a3b";
export const PACKAGE_VERSION = "0.1.0";
