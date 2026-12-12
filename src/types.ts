export type EngineKind = "lamq" | "llama";
export type EnginePreference = "auto" | EngineKind;
export type ModelFamilyId = "inkling-2-mini" | "qwen4-35b-a3b";
export type ModelFamilyPreference = "auto" | ModelFamilyId;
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

export interface MacosMemoryInfo {
  /** Active or configured `iogpu.wired_limit_mb` value (0 = macOS default). */
  wiredLimitMb: number;
  /** Effective unified GPU memory available to ping (GB). */
  gpuLimitGb: number;
  /** RAM left for macOS and desktop apps (GB). */
  osReserveGb: number;
  /** True when a custom limit above macOS's default cap is active or selected. */
  customLimitActive: boolean;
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
  macosMemory?: MacosMemoryInfo;
}

export interface ModelFamilyInfo {
  id: ModelFamilyId;
  name: string;
  params: string;
  license: string;
  tagline: string;
  speedNote: string;
  reasoningNote: string;
  drafterNote: string;
  defaultModelId: string;
}

export interface ModelSpec {
  id: string;
  family: ModelFamilyId;
  engine: EngineKind;
  tier: TierId;
  /** Short variant identifier, e.g. "8.9gb", "5.4gb", "11.8gb", "3.5-17.1gb", "ud-q2_k_xl". */
  variant: string;
  /** Hugging Face repo ID, e.g. shinmegamiboson/Inkling-2-Mini-LookAtMyQuant-8.9GB */
  repo: string;
  /** Optional subfolder inside the HF repo (used by GGUF repos). */
  subpath?: string;
  /** Optional exact file list (relative to subpath) to fetch instead of the whole repo. */
  includeFiles?: readonly string[];
  /** Optional local filename suffix rewrite, e.g. [".gguf_file", ".gguf"]. */
  renameSuffix?: readonly [string, string];
  /** Entry model filename inside subpath (for GGUF models, the main or 00001 part). */
  entryFile?: string;
  /** Optional speculative drafter HF repo ID (e.g. 179 MB 4-bit DSpark for Inkling-2-Mini). */
  drafterRepo?: string;
  /** Specific files to fetch from drafterRepo. */
  drafterFiles?: readonly string[];
  /** Approximate drafter download size in GB. */
  drafterDiskGb?: number;
  /** Optional device restriction for LAMQ builds (e.g. MLX-only flash splits). */
  devices?: readonly ("mlx" | "cuda")[];
  /** Human-readable label shown in CLI / Pine UI. */
  label: string;
  /** Short variant title shown in interactive picker, e.g. "8.9 GB". */
  shortLabel: string;
  /** One-line summary of this variant's tradeoff. */
  summary: string;
  /** Published speed / throughput numbers from LookAtMyQuant or llama.cpp. */
  speedNote: string;
  /** Published reasoning / coding quality numbers from LookAtMyQuant. */
  reasoningNote: string;
  /** Approximate peak RAM / VRAM usage in GB (including drafter if attached). */
  peakRamGb: number;
  /** Approximate disk footprint in GB (model weights only). */
  diskGb: number;
  /** True for disk-streaming split checkpoints (LAMQ). */
  isSplit?: boolean;
  /** Default context window length in tokens. */
  defaultContext: number;
  /** Default router mode for split checkpoints. */
  defaultRouterMode?: RouterMode;
}

export interface ExecutionPlan {
  family: ModelFamilyId;
  engine: EngineKind;
  tier: TierId;
  variant: string;
  model: ModelSpec;
  context: number;
  routerMode?: RouterMode;
  device: "mlx" | "cuda" | "rocm" | "vulkan" | "cpu";
  reason: string;
  /** True when engine was auto-selected as LAMQ and can fall back to llama.cpp if bootstrap fails. */
  allowFallback: boolean;
}

export interface SavedModelEntry {
  family: ModelFamilyId;
  variant: string;
}

export interface SavedConfig {
  /** Bind address read on startup (default: 127.0.0.1). */
  host?: string;
  /** Port read on startup (default: 7464). */
  port?: number;
  models: SavedModelEntry[];
  engine?: EnginePreference;
  idleTimeoutMin?: number;
  /** Apple Silicon only: minimum GB of unified RAM reserved for macOS & apps (undefined = macOS default). */
  macosOsReserveGb?: number;
  savedAt: string;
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

export type RequestState = "queued" | "loading" | "retrying" | "active" | "done" | "aborted" | "error";

export interface TrackedRequest {
  id: number;
  method: string;
  path: string;
  client: string;
  model?: string;
  stream?: boolean;
  state: RequestState;
  statusCode?: number;
  startedAt: string;
  durationMs?: number;
}

export interface ServerActivity {
  active: number;
  queued: number;
  total: number;
  recent: TrackedRequest[];
}

export interface AvailableModelInfo {
  id: string;
  family: ModelFamilyId;
  variant: string;
  label: string;
  context: number;
  recommended: boolean;
  loaded: boolean;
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
  loaded: boolean;
  idleTimeoutMin?: number;
  availableModels?: AvailableModelInfo[];
  family?: ModelFamilyId;
  variant?: string;
  engine?: EngineKind;
  device?: ExecutionPlan["device"];
  tier?: TierId;
  repo?: string;
  label?: string;
  drafter?: string;
  context?: number;
  peakRamGb?: number;
  diskGb?: number;
  startedAt: string;
  readyAt?: string;
  restarts: number;
  lastError?: string;
  progress?: TransferProgress;
  hardware?: HardwareProfile;
  activity?: ServerActivity;
}

export interface ServeOptions {
  home?: string;
  host?: string;
  port?: number;
  model?: ModelFamilyPreference;
  variant?: string;
  engine?: EnginePreference;
  tier?: TierPreference;
  routerMode?: RouterMode;
  context?: number;
  modelId?: string;
  idleTimeoutMin?: number;
  /** Optional millisecond idle timeout override (mainly for programmatic/test use). */
  idleTimeoutMs?: number;
  json?: boolean;
  quiet?: boolean;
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
  /** True when the backend natively serves llama.cpp-style /props. */
  hasNativeProps: boolean;
}

export const DEFAULT_PORT = 7464;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_MODEL_FAMILY: ModelFamilyId = "inkling-2-mini";
export const DEFAULT_MODEL_ID = "inkling-2-mini";
export const DEFAULT_IDLE_TIMEOUT_MIN = 15;
export const PACKAGE_VERSION = "0.1.2";
