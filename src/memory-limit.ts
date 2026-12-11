import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { HardwareProfile, MacosMemoryInfo } from "./types.js";

const execFileAsync = promisify(execFile);

const SYSCTL_BIN = "/usr/sbin/sysctl";
export const MACOS_WIRED_LIMIT_KEY = "iogpu.wired_limit_mb";

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function supportsMacosWiredLimit(hw: Pick<HardwareProfile, "platform" | "arch" | "totalRamGb">): boolean {
  return hw.platform === "darwin" && hw.arch === "arm64" && hw.totalRamGb >= 8;
}

export function getDefaultMacosGpuGb(totalRamGb: number): number {
  return round1(totalRamGb * 0.75);
}

export function computeWiredLimitMb(totalRamGb: number, osReserveGb: number): number {
  const gpuGb = Math.max(4, totalRamGb - osReserveGb);
  return Math.round(gpuGb * 1024);
}

export interface MacosMemoryPreset {
  id: string;
  label: string;
  /** Minimum RAM reserved for macOS + apps (undefined = macOS default cap). */
  osReserveGb?: number;
  gpuLimitGb: number;
  wiredLimitMb: number;
  summary: string;
}

/**
 * Build practical Apple Silicon GPU memory presets based on total unified RAM.
 * Every custom preset guarantees strictly more GPU memory than macOS's ~75% default.
 */
export function buildMacosMemoryPresets(totalRamGb: number): MacosMemoryPreset[] {
  const defaultGpuGb = getDefaultMacosGpuGb(totalRamGb);
  const defaultOsGb = round1(Math.max(0, totalRamGb - defaultGpuGb));

  const presets: MacosMemoryPreset[] = [
    {
      id: "default",
      label: "macOS default",
      osReserveGb: undefined,
      gpuLimitGb: defaultGpuGb,
      wiredLimitMb: 0,
      summary: `~${defaultGpuGb} GB for ping · ~${defaultOsGb} GB for macOS & apps (no sudo)`,
    },
  ];

  const candidates: Array<{ id: string; name: string; osReserveGb: number; note: string }> = [
    { id: "balanced-6", name: "Balanced", osReserveGb: 6, note: "comfortable multitasking" },
    { id: "balanced-4", name: "Balanced", osReserveGb: 4, note: "good for daily apps + Pine" },
    { id: "balanced-3", name: "Balanced", osReserveGb: 3, note: "light apps + Pine" },
    { id: "high-2", name: "High", osReserveGb: 2, note: "dedicated AI session" },
    { id: "max-1.5", name: "Max", osReserveGb: 1.5, note: "tight for other apps" },
  ];

  const chosenReserves: number[] =
    totalRamGb >= 48
      ? [6, 4, 2]
      : totalRamGb >= 24
        ? [4, 2, 1.5]
        : totalRamGb >= 16
          ? [3, 2, 1.5]
          : [2, 1.5];

  for (const reserve of chosenReserves) {
    const gpuGb = round1(totalRamGb - reserve);
    if (gpuGb <= defaultGpuGb + 0.4 || gpuGb < 4) continue;
    const match = candidates.find((c) => c.osReserveGb === reserve);
    const mb = computeWiredLimitMb(totalRamGb, reserve);
    presets.push({
      id: match?.id ?? `reserve-${reserve}`,
      label: `${match?.name ?? "Custom"} (${reserve} GB for OS)`,
      osReserveGb: reserve,
      gpuLimitGb: gpuGb,
      wiredLimitMb: mb,
      summary: `${gpuGb} GB for ping · ${reserve} GB for macOS & apps (${match?.note ?? "custom"})`,
    });
  }

  return presets;
}

/**
 * Read the current `iogpu.wired_limit_mb` kernel value on Apple Silicon.
 * Returns 0 for macOS default, >0 for a custom MB cap, or null if unsupported/unavailable.
 */
export async function readMacosWiredLimitMb(): Promise<number | null> {
  if (process.platform !== "darwin" || process.arch !== "arm64") return null;
  try {
    const { stdout } = await execFileAsync(SYSCTL_BIN, ["-n", MACOS_WIRED_LIMIT_KEY], {
      timeout: 3000,
    });
    const parsed = Number(stdout.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
    return null;
  } catch {
    return null;
  }
}

/**
 * Return a copy of `hw` with `macosMemory` and `gpu.vramGb` updated to reflect
 * either an explicitly selected `osReserveGb` or the live kernel `wired_limit_mb`.
 */
export function withMacosMemoryLimit(
  hw: HardwareProfile,
  opts: {
    osReserveGb?: number;
    activeWiredLimitMb?: number | null;
  } = {},
): HardwareProfile {
  if (!supportsMacosWiredLimit(hw)) return hw;

  const defaultGpuGb = getDefaultMacosGpuGb(hw.totalRamGb);
  const defaultOsGb = round1(Math.max(0, hw.totalRamGb - defaultGpuGb));

  let info: MacosMemoryInfo;
  if (opts.osReserveGb !== undefined && Number.isFinite(opts.osReserveGb) && opts.osReserveGb >= 0) {
    const osReserveGb = round1(Math.min(hw.totalRamGb - 4, Math.max(0.5, opts.osReserveGb)));
    const wiredLimitMb = computeWiredLimitMb(hw.totalRamGb, osReserveGb);
    const gpuLimitGb = round1(wiredLimitMb / 1024);
    info = {
      wiredLimitMb,
      gpuLimitGb,
      osReserveGb,
      customLimitActive: gpuLimitGb > defaultGpuGb + 0.1,
    };
  } else if (
    opts.activeWiredLimitMb !== undefined &&
    opts.activeWiredLimitMb !== null &&
    opts.activeWiredLimitMb > 0
  ) {
    const gpuLimitGb = round1(Math.min(hw.totalRamGb, opts.activeWiredLimitMb / 1024));
    const osReserveGb = round1(Math.max(0, hw.totalRamGb - gpuLimitGb));
    info = {
      wiredLimitMb: Math.round(opts.activeWiredLimitMb),
      gpuLimitGb,
      osReserveGb,
      customLimitActive: gpuLimitGb > defaultGpuGb + 0.1,
    };
  } else {
    info = {
      wiredLimitMb: 0,
      gpuLimitGb: defaultGpuGb,
      osReserveGb: defaultOsGb,
      customLimitActive: false,
    };
  }

  return {
    ...hw,
    gpu: {
      ...hw.gpu,
      vramGb: info.gpuLimitGb,
    },
    macosMemory: info,
  };
}

/**
 * Build the tiny POSIX shell script run as root by `acquireMacosMemoryGuard`.
 *
 * How crash-safe restoration works:
 * - Raises `iogpu.wired_limit_mb` to `targetLimitMb`, prints `PING_WIRED_READY`.
 * - Blocks on `read _eof` reading from its stdin pipe (0% CPU).
 * - Whenever `pingd` exits cleanly, throws an uncaught exception, or dies from
 *   `SIGKILL` / crash, the kernel closes the pipe EOF immediately. `read` returns
 *   and the `trap` restores `iogpu.wired_limit_mb` to `restoreLimitMb` (usually 0)
 *   using the guard's existing root privileges (immune to sudo ticket expiry).
 */
export function buildPipeGuardScript(
  targetLimitMb: number,
  restoreLimitMb: number,
  sysctlBin = SYSCTL_BIN,
): string {
  const target = Math.max(0, Math.round(targetLimitMb));
  const restore = Math.max(0, Math.round(restoreLimitMb));
  return [
    `restore() { ${sysctlBin} -w ${MACOS_WIRED_LIMIT_KEY}=${restore} >/dev/null 2>&1 || true; }`,
    `if ! ${sysctlBin} -w ${MACOS_WIRED_LIMIT_KEY}=${target} >/dev/null; then exit 1; fi`,
    `trap 'restore; exit 0' EXIT INT TERM HUP`,
    `printf 'PING_WIRED_READY\\n'`,
    `IFS= read -r _ping_eof || true`,
  ].join("; ");
}

/**
 * Build the detached PID-watchdog script used by `pingd start` (background daemon).
 * Applies the limit immediately, then backgrounds a tiny root watcher that polls
 * `kill -0 <daemonPid>` once per second and restores `restoreLimitMb` as soon as
 * the daemon exits or crashes.
 */
export function buildPidWatchdogScript(
  targetLimitMb: number,
  restoreLimitMb: number,
  daemonPid: number,
  sysctlBin = SYSCTL_BIN,
): string {
  const target = Math.max(0, Math.round(targetLimitMb));
  const restore = Math.max(0, Math.round(restoreLimitMb));
  const pid = Math.max(1, Math.round(daemonPid));
  const inner = [
    `restore() { ${sysctlBin} -w ${MACOS_WIRED_LIMIT_KEY}=${restore} >/dev/null 2>&1 || true; }`,
    `trap 'restore; exit 0' EXIT INT TERM HUP`,
    `while kill -0 ${pid} 2>/dev/null; do sleep 1; done`,
  ].join("; ");
  return [
    `if ! ${sysctlBin} -w ${MACOS_WIRED_LIMIT_KEY}=${target} >/dev/null; then exit 1; fi`,
    `nohup /bin/sh -c '${inner}' </dev/null >/dev/null 2>&1 &`,
  ].join("; ");
}

export interface MacosMemoryGuard {
  applied: boolean;
  targetLimitMb: number;
  restoreLimitMb: number;
  gpuLimitGb: number;
  osReserveGb: number;
  command: string;
  error?: string;
  /** Release the guard and wait for `iogpu.wired_limit_mb` to be restored. */
  release: () => Promise<void>;
}

async function ensureSudoTicket(opts: {
  interactive: boolean;
  message?: string;
  stdout?: NodeJS.WriteStream;
}): Promise<boolean> {
  try {
    await execFileAsync("sudo", ["-n", "true"], { timeout: 3000 });
    return true;
  } catch {
    if (!opts.interactive) return false;
  }

  if (opts.message) {
    (opts.stdout ?? process.stdout).write(opts.message);
  }
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn("sudo", ["-v"], { stdio: "inherit" });
    child.once("exit", (c) => resolve(c));
    child.once("error", () => resolve(1));
  });
  return code === 0;
}

/**
 * Raise `iogpu.wired_limit_mb` for the lifetime of the current foreground `pingd`
 * process via a crash-safe pipe-bound root guard.
 *
 * When `release()` is called — OR if the `pingd` process crashes or receives SIGKILL —
 * the stdin pipe closes and the guard immediately restores `iogpu.wired_limit_mb`
 * back to its previous value (default `0`).
 */
export async function acquireMacosMemoryGuard(opts: {
  totalRamGb: number;
  osReserveGb: number;
  interactive?: boolean;
  stdout?: NodeJS.WriteStream;
  /** Internal testing overrides. */
  _spawnCommand?: string;
  _spawnPrefixArgs?: string[];
  _sysctlBin?: string;
  _currentLimitMb?: number;
}): Promise<MacosMemoryGuard> {
  const targetLimitMb = computeWiredLimitMb(opts.totalRamGb, opts.osReserveGb);
  const gpuLimitGb = round1(targetLimitMb / 1024);
  const osReserveGb = round1(Math.max(0, opts.totalRamGb - gpuLimitGb));
  const command = `sudo sysctl ${MACOS_WIRED_LIMIT_KEY}=${targetLimitMb}`;
  const noop = async () => {};

  const isMocked = Boolean(opts._spawnCommand);
  if (!isMocked && (process.platform !== "darwin" || process.arch !== "arm64")) {
    return {
      applied: false,
      targetLimitMb,
      restoreLimitMb: 0,
      gpuLimitGb,
      osReserveGb,
      command,
      release: noop,
    };
  }

  const currentLimitMb =
    opts._currentLimitMb !== undefined ? opts._currentLimitMb : ((await readMacosWiredLimitMb()) ?? 0);
  const restoreLimitMb = currentLimitMb;

  if (!isMocked) {
    const authed = await ensureSudoTicket({
      interactive: Boolean(opts.interactive),
      message: `Raising macOS GPU memory limit to ${gpuLimitGb} GB (${osReserveGb} GB left for macOS & apps; restores to default on exit):\n  ${command}\n`,
      stdout: opts.stdout,
    });
    if (!authed) {
      return {
        applied: false,
        targetLimitMb,
        restoreLimitMb,
        gpuLimitGb,
        osReserveGb,
        command,
        error: opts.interactive ? "sudo authentication cancelled" : "sudo password required (non-interactive mode)",
        release: noop,
      };
    }
  }

  const script = buildPipeGuardScript(targetLimitMb, restoreLimitMb, opts._sysctlBin ?? SYSCTL_BIN);
  const spawnCmd = opts._spawnCommand ?? "sudo";
  const spawnArgs = [...(opts._spawnPrefixArgs ?? ["-n"]), "/bin/sh", "-c", script];

  // Detach from the terminal's process group so Ctrl+C (SIGINT) hits `pingd`
  // first while our pipe close deterministically triggers the root restore.
  const child = spawn(spawnCmd, spawnArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  const ready = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      resolve({ ok: false, error: "timed out waiting for sysctl guard" });
    }, 6000);

    const onStdout = (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.includes("PING_WIRED_READY")) {
        clearTimeout(timer);
        cleanup();
        resolve({ ok: true });
      }
    };
    const onStderr = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    };
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      cleanup();
      resolve({ ok: false, error: stderrBuf.trim() || `guard exited with code ${code ?? "error"}` });
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      cleanup();
      resolve({ ok: false, error: err.message });
    };
    const cleanup = () => {
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });

  if (!ready.ok) {
    try {
      child.stdin?.end();
    } catch {}
    return {
      applied: false,
      targetLimitMb,
      restoreLimitMb,
      gpuLimitGb,
      osReserveGb,
      command,
      error: ready.error,
      release: noop,
    };
  }

  child.unref();

  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.ref();
      const timer = setTimeout(() => {
        child.unref();
        resolve();
      }, 2500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin?.end();
      } catch {}
    });
  };

  return {
    applied: true,
    targetLimitMb,
    restoreLimitMb,
    gpuLimitGb,
    osReserveGb,
    command,
    release,
  };
}

/**
 * Raise `iogpu.wired_limit_mb` for a detached background `pingd start` daemon
 * and spawn a tiny root watchdog that restores the previous value as soon as
 * `daemonPid` exits or crashes.
 */
export async function startDaemonMacosMemoryWatchdog(opts: {
  totalRamGb: number;
  osReserveGb: number;
  daemonPid: number;
  interactive?: boolean;
  stdout?: NodeJS.WriteStream;
}): Promise<{
  applied: boolean;
  targetLimitMb: number;
  restoreLimitMb: number;
  gpuLimitGb: number;
  osReserveGb: number;
  command: string;
  error?: string;
}> {
  const targetLimitMb = computeWiredLimitMb(opts.totalRamGb, opts.osReserveGb);
  const gpuLimitGb = round1(targetLimitMb / 1024);
  const osReserveGb = round1(Math.max(0, opts.totalRamGb - gpuLimitGb));
  const command = `sudo sysctl ${MACOS_WIRED_LIMIT_KEY}=${targetLimitMb}`;

  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return { applied: false, targetLimitMb, restoreLimitMb: 0, gpuLimitGb, osReserveGb, command };
  }

  const restoreLimitMb = (await readMacosWiredLimitMb()) ?? 0;
  const authed = await ensureSudoTicket({
    interactive: Boolean(opts.interactive),
    message: `Raising macOS GPU memory limit to ${gpuLimitGb} GB (${osReserveGb} GB left for macOS & apps; restores automatically when daemon stops or crashes):\n  ${command}\n`,
    stdout: opts.stdout,
  });
  if (!authed) {
    return {
      applied: false,
      targetLimitMb,
      restoreLimitMb,
      gpuLimitGb,
      osReserveGb,
      command,
      error: opts.interactive ? "sudo authentication cancelled" : "sudo password required (non-interactive mode)",
    };
  }

  const script = buildPidWatchdogScript(targetLimitMb, restoreLimitMb, opts.daemonPid);
  try {
    await execFileAsync("sudo", ["-n", "/bin/sh", "-c", script], { timeout: 6000 });
    return { applied: true, targetLimitMb, restoreLimitMb, gpuLimitGb, osReserveGb, command };
  } catch (err) {
    return {
      applied: false,
      targetLimitMb,
      restoreLimitMb,
      gpuLimitGb,
      osReserveGb,
      command,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
