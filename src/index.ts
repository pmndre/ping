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
  defaultPingHome,
  ensureDir,
  modelDirName,
  readSavedConfig,
  resolveModelDir,
  resolvePingPaths,
  writeSavedConfig,
} from "./paths.js";
export { buildPineModelsConfig, type PineModelsConfigOptions, type PineModelsJson } from "./pine-config.js";
export { runInteractiveSetup, type PickerChoice } from "./prompt.js";
export { clearPidState, PingServer, type PingServerHooks, writePidState } from "./server.js";
export { BackendSupervisor, findFreePort, type SupervisorOptions } from "./supervisor.js";
export { clipAnsi, formatBytes, formatEta, renderPlainProgress, renderWebDashboardHtml, TerminalUI } from "./ui.js";
export * from "./types.js";
