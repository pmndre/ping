import { type ChildProcess, execFile, spawn } from "node:child_process";
import net from "node:net";
import type { BackendLaunchSpec } from "./types.js";

export interface SupervisorOptions {
  buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
  readyTimeoutMs?: number;
  maxRestartsInWindow?: number;
  restartWindowMs?: number;
  idleTimeoutMs?: number;
  onStateChange?: (state: "loading" | "ready" | "idle" | "restarting" | "error", detail?: string) => void;
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

export function findFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function killProcessTree(child: ChildProcess, graceMs = 4000): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.killed) return;

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  } else {
    try {
      child.kill("SIGTERM");
    } catch {}
  }

  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, graceMs);
  timer.unref();

  await Promise.race([exited, sleep(graceMs + 500)]);
  clearTimeout(timer);
}

/**
 * Supervises the local inference backend child process (LAMQ or llama-server):
 * - waits for `/health` readiness
 * - auto-restarts on unexpected crashes with exponential backoff
 * - optional idle unload & transparent wake-on-request
 */
export class BackendSupervisor {
  private readonly opts: SupervisorOptions;
  private child: ChildProcess | null = null;
  private spec: BackendLaunchSpec | null = null;
  private state: "stopped" | "loading" | "ready" | "idle" | "restarting" | "error" = "stopped";
  private stopping = false;
  private startPromise: Promise<BackendLaunchSpec> | null = null;
  private restartTimestamps: number[] = [];
  private restartCount = 0;
  private activeRequests = 0;
  private lastActivityAt = Date.now();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly logRing: string[] = [];

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
  }

  get currentSpec(): BackendLaunchSpec | null {
    return this.spec;
  }

  get restarts(): number {
    return this.restartCount;
  }

  get recentLogs(): string[] {
    return [...this.logRing];
  }

  get isReady(): boolean {
    return this.state === "ready" && this.child !== null && this.child.exitCode === null;
  }

  get isIdle(): boolean {
    return this.state === "idle";
  }

  beginRequest(): void {
    this.activeRequests++;
    this.lastActivityAt = Date.now();
  }

  endRequest(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.lastActivityAt = Date.now();
  }

  private pushLog(stream: "stdout" | "stderr", text: string): void {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line) continue;
      this.logRing.push(`[${stream}] ${line}`);
      if (this.logRing.length > 80) this.logRing.shift();
      this.opts.onLog?.(stream, line);
    }
  }

  private startIdleWatcher(): void {
    const idleMs = this.opts.idleTimeoutMs ?? 0;
    if (idleMs <= 0 || this.idleTimer) return;
    const interval = Math.min(15_000, Math.max(1000, Math.floor(idleMs / 4)));
    this.idleTimer = setInterval(() => {
      if (this.stopping || this.state !== "ready") return;
      if (this.activeRequests > 0) return;
      if (Date.now() - this.lastActivityAt >= idleMs) {
        void this.unloadForIdle();
      }
    }, interval);
    this.idleTimer.unref();
  }

  private async unloadForIdle(): Promise<void> {
    if (this.state !== "ready" || this.activeRequests > 0 || !this.child) return;
    this.state = "idle";
    this.opts.onStateChange?.("idle", "Unloaded after idle timeout");
    const proc = this.child;
    this.child = null;
    await killProcessTree(proc);
  }

  /** Start (or wake from idle) the backend and wait until `/health` returns 200. */
  async ensureRunning(): Promise<BackendLaunchSpec> {
    if (this.stopping) throw new Error("Supervisor is stopping");
    if (this.isReady && this.spec) return this.spec;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.launchOnce().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async launchOnce(): Promise<BackendLaunchSpec> {
    const port = await findFreePort("127.0.0.1");
    const spec = this.opts.buildLaunchSpec(port);
    this.spec = spec;
    this.state = "loading";
    this.opts.onStateChange?.("loading");

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    let earlyExitError: Error | null = null;
    child.stdout?.on("data", (d: Buffer) => this.pushLog("stdout", d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => this.pushLog("stderr", d.toString("utf8")));

    child.once("error", (err) => {
      earlyExitError = err;
    });

    child.once("exit", (code, signal) => {
      const wasCurrent = this.child === child;
      if (wasCurrent) this.child = null;
      const reason = `Backend exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      earlyExitError = new Error(reason);

      // Expected exit (shutdown or idle unload)
      if (this.stopping || this.state === "idle" || !wasCurrent) return;

      // Unexpected crash after startup: auto-restart with backoff.
      if (this.state === "ready") {
        void this.handleUnexpectedCrash(reason);
      }
    });

    await this.waitForHealth(spec, () => earlyExitError);

    if (this.stopping) {
      await killProcessTree(child);
      throw new Error("Supervisor stopped during startup");
    }

    this.state = "ready";
    this.lastActivityAt = Date.now();
    this.startIdleWatcher();
    this.opts.onStateChange?.("ready");
    return spec;
  }

  private async waitForHealth(
    spec: BackendLaunchSpec,
    getEarlyError: () => Error | null,
  ): Promise<void> {
    const timeoutMs = this.opts.readyTimeoutMs ?? 180_000;
    const deadline = Date.now() + timeoutMs;
    const url = `http://127.0.0.1:${spec.internalPort}${spec.healthPath}`;

    while (Date.now() < deadline) {
      if (this.stopping) throw new Error("Stopping");
      const err = getEarlyError();
      if (err) {
        const tail = this.logRing.slice(-12).join("\n");
        throw new Error(tail ? `${err.message}\n${tail}` : err.message);
      }

      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
        if (res.ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(250);
    }

    const tail = this.logRing.slice(-12).join("\n");
    throw new Error(
      `Backend did not become healthy on ${url} within ${Math.round(timeoutMs / 1000)}s${tail ? `\n${tail}` : ""}`,
    );
  }

  private async handleUnexpectedCrash(reason: string): Promise<void> {
    const now = Date.now();
    const windowMs = this.opts.restartWindowMs ?? 5 * 60_000;
    const maxRestarts = this.opts.maxRestartsInWindow ?? 5;
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < windowMs);

    if (this.restartTimestamps.length >= maxRestarts) {
      this.state = "error";
      const tail = this.logRing.slice(-10).join("\n");
      this.opts.onStateChange?.(
        "error",
        `${reason}. Exceeded ${maxRestarts} restarts in ${Math.round(windowMs / 1000)}s.${tail ? `\n${tail}` : ""}`,
      );
      return;
    }

    this.restartTimestamps.push(now);
    this.restartCount++;
    this.state = "restarting";
    const backoffMs = Math.min(16_000, 1000 * 2 ** (this.restartTimestamps.length - 1));
    this.opts.onStateChange?.("restarting", `${reason}; restarting in ${Math.round(backoffMs / 1000)}s`);

    await sleep(backoffMs);
    if (this.stopping) return;

    try {
      await this.ensureRunning();
    } catch (err) {
      this.state = "error";
      this.opts.onStateChange?.("error", err instanceof Error ? err.message : String(err));
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.child;
    this.child = null;
    this.state = "stopped";
    if (proc) {
      await killProcessTree(proc);
    }
  }
}
