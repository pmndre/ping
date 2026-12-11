import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelFamilyId, ModelSpec, SavedConfig, SavedModelEntry } from "./types.js";

export interface PingPaths {
  home: string;
  appDir: string;
  binDir: string;
  runtimeDir: string;
  nodeDir: string;
  uvDir: string;
  lamqDir: string;
  llamaDir: string;
  modelsDir: string;
  cacheDir: string;
  configFile: string;
  pidFile: string;
  stateFile: string;
  logFile: string;
}

export function defaultPingHome(platform: NodeJS.Platform = process.platform): string {
  const envHome = process.env.PING_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) return path.join(localAppData, "ping");
  }
  return path.join(os.homedir(), ".ping");
}

export function resolvePingPaths(customHome?: string): PingPaths {
  const home = customHome ? path.resolve(customHome) : defaultPingHome();
  const runtimeDir = path.join(home, "runtime");
  return {
    home,
    appDir: path.join(home, "app"),
    binDir: path.join(home, "bin"),
    runtimeDir,
    nodeDir: path.join(runtimeDir, "node"),
    uvDir: path.join(runtimeDir, "uv"),
    lamqDir: path.join(runtimeDir, "lamq"),
    llamaDir: path.join(runtimeDir, "llama"),
    modelsDir: path.join(home, "models"),
    cacheDir: path.join(home, "cache"),
    configFile: path.join(home, "config.json"),
    pidFile: path.join(home, "ping.pid"),
    stateFile: path.join(home, "state.json"),
    logFile: path.join(home, "ping.log"),
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function modelDirName(repo: string, subpath?: string, variant?: string): string {
  const base = repo.replace(/[^A-Za-z0-9._-]+/g, "__");
  const suffix = subpath
    ? variant
      ? `${subpath}__${variant}`
      : subpath
    : undefined;
  return suffix ? `${base}__${suffix.replace(/[^A-Za-z0-9._-]+/g, "_")}` : base;
}

export function resolveModelDir(
  paths: PingPaths,
  repo: string,
  subpath?: string,
  variant?: string,
): string {
  return path.join(paths.modelsDir, modelDirName(repo, subpath, variant));
}

export function resolveModelSpecDir(
  paths: PingPaths,
  model: Pick<ModelSpec, "repo" | "subpath" | "includeFiles" | "variant">,
): string {
  return resolveModelDir(
    paths,
    model.repo,
    model.subpath,
    model.includeFiles ? model.variant : undefined,
  );
}

function isFamilyId(val: unknown): val is ModelFamilyId {
  return val === "inkling-2-mini" || val === "qwen4-35b-a3b";
}

export function readSavedConfig(paths: PingPaths): SavedConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.configFile, "utf8")) as {
      models?: unknown;
      model?: unknown;
      variant?: unknown;
      engine?: SavedConfig["engine"];
      idleTimeoutMin?: unknown;
      macosOsReserveGb?: unknown;
      savedAt?: unknown;
    };
    if (!raw || typeof raw !== "object") return null;

    const macosOsReserveGb =
      typeof raw.macosOsReserveGb === "number" &&
      Number.isFinite(raw.macosOsReserveGb) &&
      raw.macosOsReserveGb >= 0
        ? raw.macosOsReserveGb
        : undefined;

    if (Array.isArray(raw.models)) {
      const models: SavedModelEntry[] = [];
      for (const item of raw.models) {
        if (
          item &&
          typeof item === "object" &&
          isFamilyId((item as SavedModelEntry).family) &&
          typeof (item as SavedModelEntry).variant === "string" &&
          (item as SavedModelEntry).variant.length > 0
        ) {
          models.push({
            family: (item as SavedModelEntry).family,
            variant: (item as SavedModelEntry).variant,
          });
        }
      }
      return {
        models,
        engine: raw.engine,
        idleTimeoutMin: typeof raw.idleTimeoutMin === "number" ? raw.idleTimeoutMin : undefined,
        macosOsReserveGb,
        savedAt: typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString(),
      };
    }

    // Migrate legacy single-model config seamlessly.
    if (isFamilyId(raw.model) && typeof raw.variant === "string" && raw.variant.length > 0) {
      return {
        models: [{ family: raw.model, variant: raw.variant }],
        engine: raw.engine,
        macosOsReserveGb,
        savedAt: typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString(),
      };
    }
  } catch {}
  return null;
}

export function writeSavedConfig(paths: PingPaths, config: SavedConfig): void {
  ensureDir(paths.home);
  const tmp = `${paths.configFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  fs.renameSync(tmp, paths.configFile);
}
