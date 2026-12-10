import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PingPaths {
  home: string;
  runtimeDir: string;
  uvDir: string;
  lamqDir: string;
  llamaDir: string;
  modelsDir: string;
  cacheDir: string;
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
    runtimeDir,
    uvDir: path.join(runtimeDir, "uv"),
    lamqDir: path.join(runtimeDir, "lamq"),
    llamaDir: path.join(runtimeDir, "llama"),
    modelsDir: path.join(home, "models"),
    cacheDir: path.join(home, "cache"),
    pidFile: path.join(home, "ping.pid"),
    stateFile: path.join(home, "state.json"),
    logFile: path.join(home, "ping.log"),
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function modelDirName(repo: string, subpath?: string): string {
  const base = repo.replace(/[^A-Za-z0-9._-]+/g, "__");
  return subpath ? `${base}__${subpath.replace(/[^A-Za-z0-9._-]+/g, "_")}` : base;
}

export function resolveModelDir(paths: PingPaths, repo: string, subpath?: string): string {
  return path.join(paths.modelsDir, modelDirName(repo, subpath));
}
