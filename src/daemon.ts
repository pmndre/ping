import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, resolvePingPaths } from "./paths.js";
import { DEFAULT_HOST, DEFAULT_PORT, type PingStatus, type ServeOptions } from "./types.js";

export interface SavedDaemonState {
  pid: number;
  host: string;
  port: number;
  url: string;
  modelId: string;
  startedAt: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export function readDaemonState(home?: string): SavedDaemonState | null {
  const paths = resolvePingPaths(home);
  try {
    const raw = JSON.parse(fs.readFileSync(paths.stateFile, "utf8")) as SavedDaemonState;
    if (raw && typeof raw.pid === "number" && typeof raw.url === "string") {
      return raw;
    }
  } catch {}
  try {
    const pid = Number(fs.readFileSync(paths.pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      return {
        pid,
        host: DEFAULT_HOST,
        port: DEFAULT_PORT,
        url: `http://${DEFAULT_HOST}:${DEFAULT_PORT}`,
        modelId: "qwen4-35b-a3b",
        startedAt: "",
      };
    }
  } catch {}
  return null;
}

export async function queryRunningDaemon(
  home?: string,
  fallbackPort?: number,
  fallbackHost = DEFAULT_HOST,
): Promise<PingStatus | null> {
  const saved = readDaemonState(home);
  const candidates: string[] = [];
  if (saved && isPidAlive(saved.pid)) {
    candidates.push(saved.url);
  }
  const explicitUrl = `http://${fallbackHost}:${fallbackPort ?? DEFAULT_PORT}`;
  if (!candidates.includes(explicitUrl)) {
    candidates.push(explicitUrl);
  }

  for (const baseUrl of candidates) {
    try {
      const res = await fetch(`${baseUrl}/ping/status`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const body = (await res.json()) as PingStatus;
        if (body && typeof body.phase === "string" && typeof body.pid === "number") {
          return body;
        }
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function buildServeArgs(opts: ServeOptions): string[] {
  const args = ["serve"];
  if (opts.home) args.push("--home", opts.home);
  if (opts.host) args.push("--host", opts.host);
  if (opts.port !== undefined) args.push("--port", String(opts.port));
  if (opts.model && opts.model !== "auto") args.push("--model", opts.model);
  if (opts.variant && opts.variant !== "auto") args.push("--variant", opts.variant);
  if (opts.engine && opts.engine !== "auto") args.push("--engine", opts.engine);
  if (opts.tier && opts.tier !== "auto") args.push("--tier", opts.tier);
  if (opts.routerMode) args.push("--router-mode", opts.routerMode);
  if (opts.context !== undefined) args.push("--context", String(opts.context));
  if (opts.modelId) args.push("--model-id", opts.modelId);
  if (opts.onDemand) args.push("--on-demand");
  if (opts.idleTimeoutMin !== undefined) {
    args.push("--idle-timeout", String(opts.idleTimeoutMin));
  }
  if (opts.offline) args.push("--offline");
  args.push("--yes", "--quiet");
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Spawn `pingd serve` as a detached background daemon and wait until its HTTP status
 * endpoint is listening.
 */
export async function startBackgroundDaemon(
  opts: ServeOptions = {},
): Promise<{ alreadyRunning: boolean; status: PingStatus; logFile: string }> {
  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);

  const existing = await queryRunningDaemon(opts.home, opts.port, opts.host);
  if (existing) {
    return { alreadyRunning: true, status: existing, logFile: paths.logFile };
  }

  const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
  const logFd = fs.openSync(paths.logFile, "a");

  try {
    const child = spawn(process.execPath, [cliEntry, ...buildServeArgs(opts)], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      env: process.env,
    });
    child.unref();

    const targetHost = opts.host ?? DEFAULT_HOST;
    const targetPort = opts.port ?? DEFAULT_PORT;
    const statusUrl = `http://${targetHost}:${targetPort}/ping/status`;
    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
      try {
        const res = await fetch(statusUrl, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          const status = (await res.json()) as PingStatus;
          return { alreadyRunning: false, status, logFile: paths.logFile };
        }
      } catch {
        // Still binding.
      }
      if (child.pid && !isPidAlive(child.pid)) {
        const tail = readLogs(opts.home, 20).join("\n");
        throw new Error(`ping daemon exited immediately.${tail ? `\n${tail}` : ""}`);
      }
      await sleep(200);
    }

    throw new Error(`ping daemon did not answer on ${statusUrl} within 15s (check ${paths.logFile})`);
  } finally {
    fs.closeSync(logFd);
  }
}

export async function stopDaemon(
  home?: string,
  fallbackPort?: number,
): Promise<{ stopped: boolean; pid?: number }> {
  const paths = resolvePingPaths(home);
  const running = await queryRunningDaemon(home, fallbackPort);
  const saved = readDaemonState(home);
  const pid = running?.pid ?? (saved && isPidAlive(saved.pid) ? saved.pid : undefined);

  if (!pid) {
    try { fs.unlinkSync(paths.pidFile); } catch {}
    try { fs.unlinkSync(paths.stateFile); } catch {}
    return { stopped: false };
  }

  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {}
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(150);
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }

  try { fs.unlinkSync(paths.pidFile); } catch {}
  try { fs.unlinkSync(paths.stateFile); } catch {}
  return { stopped: true, pid };
}

export function readLogs(home?: string, maxLines = 80): string[] {
  const paths = resolvePingPaths(home);
  try {
    const content = fs.readFileSync(paths.logFile, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}
