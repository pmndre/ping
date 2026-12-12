import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  type ModelFamilyId,
  type ModelSpec,
  type SavedConfig,
  type SavedModelEntry,
} from "./types.js";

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

function parseValidHost(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseValidPort(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isInteger(val)) return undefined;
  return val >= 1 && val <= 65535 ? val : undefined;
}

/** Convert a wildcard bind address into a locally connectable host for HTTP clients. */
export function connectHostForBind(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === "0.0.0.0") return "127.0.0.1";
  if (trimmed === "::" || trimmed === "[::]") return "[::1]";
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

export function readSavedConfig(paths: PingPaths): SavedConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.configFile, "utf8")) as {
      host?: unknown;
      port?: unknown;
      models?: unknown;
      model?: unknown;
      variant?: unknown;
      engine?: SavedConfig["engine"];
      idleTimeoutMin?: unknown;
      macosOsReserveGb?: unknown;
      savedAt?: unknown;
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

    const host = parseValidHost(raw.host);
    const port = parseValidPort(raw.port);
    const idleTimeoutMin =
      typeof raw.idleTimeoutMin === "number" &&
      Number.isFinite(raw.idleTimeoutMin) &&
      raw.idleTimeoutMin >= 0
        ? raw.idleTimeoutMin
        : undefined;
    const macosOsReserveGb =
      typeof raw.macosOsReserveGb === "number" &&
      Number.isFinite(raw.macosOsReserveGb) &&
      raw.macosOsReserveGb >= 0
        ? raw.macosOsReserveGb
        : undefined;
    const savedAt = typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString();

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
        host,
        port,
        models,
        engine: raw.engine,
        idleTimeoutMin,
        macosOsReserveGb,
        savedAt,
      };
    }

    // Migrate legacy single-model config seamlessly.
    if (isFamilyId(raw.model) && typeof raw.variant === "string" && raw.variant.length > 0) {
      return {
        host,
        port,
        models: [{ family: raw.model, variant: raw.variant }],
        engine: raw.engine,
        idleTimeoutMin,
        macosOsReserveGb,
        savedAt,
      };
    }

    // Allow minimal user-edited config files (e.g. only `{ "host": "...", "port": ... }`).
    if (
      host !== undefined ||
      port !== undefined ||
      raw.engine !== undefined ||
      idleTimeoutMin !== undefined ||
      macosOsReserveGb !== undefined
    ) {
      return {
        host,
        port,
        models: [],
        engine: raw.engine,
        idleTimeoutMin,
        macosOsReserveGb,
        savedAt,
      };
    }
  } catch {}
  return null;
}

export function resolveBindConfig(paths: PingPaths): { host: string; port: number } {
  const saved = readSavedConfig(paths);
  return {
    host: saved?.host ?? DEFAULT_HOST,
    port: saved?.port ?? DEFAULT_PORT,
  };
}

/**
 * Ensure `config.json` exists with explicit `host` and `port` fields so other services
 * can reliably discover ping's bind address and port from one file.
 */
export function ensureSavedBindConfig(paths: PingPaths): { host: string; port: number } {
  const saved = readSavedConfig(paths);
  const host = saved?.host ?? DEFAULT_HOST;
  const port = saved?.port ?? DEFAULT_PORT;

  if (!saved || saved.host === undefined || saved.port === undefined) {
    writeSavedConfig(paths, {
      host,
      port,
      models: saved?.models ?? [],
      engine: saved?.engine,
      idleTimeoutMin: saved?.idleTimeoutMin,
      macosOsReserveGb: saved?.macosOsReserveGb,
      savedAt: saved?.savedAt ?? new Date().toISOString(),
    });
  }

  return { host, port };
}

export function writeSavedConfig(paths: PingPaths, config: SavedConfig): void {
  ensureDir(paths.home);
  const normalized: SavedConfig = {
    host: parseValidHost(config.host) ?? DEFAULT_HOST,
    port: parseValidPort(config.port) ?? DEFAULT_PORT,
    models: config.models,
    ...(config.engine !== undefined ? { engine: config.engine } : {}),
    ...(config.idleTimeoutMin !== undefined ? { idleTimeoutMin: config.idleTimeoutMin } : {}),
    ...(config.macosOsReserveGb !== undefined ? { macosOsReserveGb: config.macosOsReserveGb } : {}),
    savedAt: config.savedAt,
  };
  const tmp = `${paths.configFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n");
  fs.renameSync(tmp, paths.configFile);
}
