export {
  findModel,
  findModelByVariant,
  getModelFamily,
  listFittingFamilies,
  listFittingVariants,
  maxComfortableRamGb,
  MODEL_CATALOG,
  MODEL_FAMILIES,
  parseModelIdentifier,
  pickRecommendedFamily,
  resolveEngineAndDevice,
  selectPlan,
  supportsLamq,
  type FamilyRecommendation,
  type FittingFamilyOption,
  type FittingVariantOption,
} from "./catalog.js";
export {
  isPidAlive,
  queryRunningDaemon,
  readDaemonState,
  readLogs,
  startBackgroundDaemon,
  stopDaemon,
} from "./daemon.js";
export { downloadFile, isModelCached, listHfFiles, pullHfModel, sha256File } from "./download.js";
export { buildLamqLaunchSpec, ensureLamqRuntime, ensureUv, lamqBinPath } from "./engine-lamq.js";
export {
  buildLlamaLaunchSpec,
  DEFAULT_LLAMA_TAG,
  ensureLlamaRuntime,
  selectLlamaAssetPatterns,
} from "./engine-llama.js";
export { getFreeDiskGb, probeHardware } from "./hardware.js";
export {
  getModelDiskState,
  listInstalledModels,
  pruneUnusedDrafters,
  removeModelFiles,
  type InstalledModelEntry,
  type ModelDiskState,
} from "./installed.js";
export {
  acquireMacosMemoryGuard,
  buildMacosMemoryPresets,
  buildPidWatchdogScript,
  buildPipeGuardScript,
  computeWiredLimitMb,
  getDefaultMacosGpuGb,
  MACOS_WIRED_LIMIT_KEY,
  readMacosWiredLimitMb,
  startDaemonMacosMemoryWatchdog,
  supportsMacosWiredLimit,
  withMacosMemoryLimit,
  type MacosMemoryGuard,
  type MacosMemoryPreset,
} from "./memory-limit.js";
export {
  connectHostForBind,
  defaultPingHome,
  ensureDir,
  ensureSavedBindConfig,
  modelDirName,
  readSavedConfig,
  resolveBindConfig,
  resolveModelDir,
  resolveModelSpecDir,
  resolvePingPaths,
  writeSavedConfig,
} from "./paths.js";
export { buildPineModelsConfig, type PineModelsConfigOptions, type PineModelsJson } from "./pine-config.js";
export { runInteractiveSetup, type SetupCommit } from "./prompt.js";
export { clearPidState, PingServer, type PingServerHooks, writePidState } from "./server.js";
export {
  ensureModelsForStart,
  type EnsureModelsDeps,
  type EnsureModelsResult,
  type SetupRunOutcome,
} from "./startup.js";
export { BackendSupervisor, findFreePort, type SupervisorOptions } from "./supervisor.js";
export { clipAnsi, formatBytes, formatEta, renderPlainProgress, renderWebDashboardHtml, TerminalUI } from "./ui.js";
export {
  DEFAULT_RELEASE_BASE_URL,
  GITHUB_REPO,
  parseSha256Sums,
  RELEASE_ARCHIVE_NAME,
  RELEASE_SUMS_NAME,
  resolveManagedAppDir,
  upgradePing,
  type ManagedInstallInfo,
  type UpgradeOptions,
  type UpgradeResult,
} from "./upgrade.js";
export * from "./types.js";
