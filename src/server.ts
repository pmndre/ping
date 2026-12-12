import fs from "node:fs";
import http from "node:http";
import { getModelFamily, parseModelIdentifier, selectPlan } from "./catalog.js";
import { isModelCached } from "./download.js";
import { buildLamqLaunchSpec, ensureLamqRuntime } from "./engine-lamq.js";
import { buildLlamaLaunchSpec, ensureLlamaRuntime } from "./engine-llama.js";
import { probeHardware } from "./hardware.js";
import { type InstalledModelEntry, listInstalledModels } from "./installed.js";
import {
  acquireMacosMemoryGuard,
  type MacosMemoryGuard,
  supportsMacosWiredLimit,
  withMacosMemoryLimit,
} from "./memory-limit.js";
import {
  connectHostForBind,
  ensureDir,
  readSavedConfig,
  resolveModelDir,
  resolvePingPaths,
} from "./paths.js";
import { buildPineModelsConfig } from "./pine-config.js";
import { BackendSupervisor } from "./supervisor.js";
import { renderWebDashboardHtml } from "./ui.js";
import {
  type AvailableModelInfo,
  type BackendLaunchSpec,
  type DaemonPhase,
  DEFAULT_HOST,
  DEFAULT_IDLE_TIMEOUT_MIN,
  DEFAULT_PORT,
  type ExecutionPlan,
  type HardwareProfile,
  type ModelFamilyId,
  PACKAGE_VERSION,
  type PingStatus,
  type RequestState,
  type ServeOptions,
  type TrackedRequest,
  type TransferProgress,
} from "./types.js";

export interface ModelTarget {
  family: ModelFamilyId;
  variant: string;
  id: string;
}

interface PreparedTarget {
  plan: ExecutionPlan;
  hardware: HardwareProfile;
  modelId: string;
  buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
}

export interface PingServerHooks {
  /** Override hardware probing in tests. */
  probeHardware?: () => Promise<HardwareProfile>;
  /** Override installed model discovery in tests. */
  listInstalledModels?: (hardware: HardwareProfile) => InstalledModelEntry[];
  /** Override backend launch preparation in tests (bypasses real runtimes). */
  prepareBackend?: (ctx: {
    setPhase: (phase: DaemonPhase, detail?: string) => void;
    setProgress: (progress?: TransferProgress) => void;
    target: ModelTarget;
  }) => Promise<{
    plan: ExecutionPlan;
    hardware: HardwareProfile;
    buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
  }>;
  onStatus?: (status: PingStatus) => void;
  onLog?: (line: string) => void;
}

class ModelNotInstalledError extends Error {
  constructor(requested: string, installedIds: string[]) {
    const avail = installedIds.length > 0 ? installedIds.join(", ") : "none";
    super(
      `Model "${requested}" is not installed. Installed models: ${avail}. Run \`pingd setup\` or \`pingd pull\` to install it.`,
    );
    this.name = "ModelNotInstalledError";
  }
}

const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function writeJson(res: http.ServerResponse, code: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/**
 * Lightweight on-demand local AI scheduler:
 * - Starts idle with 0 GB loaded; loads whichever installed model a request asks for
 * - Retains the active model while traffic continues; drains before switching models
 * - Automatically unloads back to idle after `idleTimeoutMin` minutes of inactivity
 * - Exposes OpenAI-compatible `/v1/*`, `/props`, `/health`, `/ping/status`, `/ping/events`, `/ping/endpoints`
 */
export class PingServer {
  private readonly opts: ServeOptions;
  private readonly hooks: PingServerHooks;
  private readonly host: string;
  private port: number;
  private modelId = "idle";
  private readonly idleTimeoutMs: number;
  private readonly startedAt = new Date().toISOString();
  private server: http.Server | null = null;
  private supervisor: BackendSupervisor | null = null;
  private plan: ExecutionPlan | null = null;
  private hardware: HardwareProfile | null = null;
  private phase: DaemonPhase = "starting";
  private readyAt: string | undefined;
  private lastError: string | undefined;
  private progress: TransferProgress | undefined;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly abortController = new AbortController();
  private initPromise: Promise<void> | null = null;
  private inferenceBusy = false;
  private readonly inferenceQueue: Array<{ grant: () => void; cancel: () => void }> = [];
  private readonly preparedTargets = new Map<string, PreparedTarget>();
  private nextRequestId = 1;
  private totalRequests = 0;
  private readonly recentRequests: TrackedRequest[] = [];
  private memoryGuard: MacosMemoryGuard | null = null;

  constructor(opts: ServeOptions = {}, hooks: PingServerHooks = {}) {
    this.opts = opts;
    this.hooks = hooks;

    const saved = readSavedConfig(resolvePingPaths(opts.home));
    this.host = opts.host ?? saved?.host ?? DEFAULT_HOST;
    this.port = opts.port ?? saved?.port ?? DEFAULT_PORT;

    if (opts.idleTimeoutMs !== undefined) {
      this.idleTimeoutMs = Math.max(0, opts.idleTimeoutMs);
    } else if (opts.idleTimeoutMin !== undefined) {
      this.idleTimeoutMs = Math.max(0, opts.idleTimeoutMin) * 60_000;
    } else if (saved?.idleTimeoutMin !== undefined) {
      this.idleTimeoutMs = Math.max(0, saved.idleTimeoutMin) * 60_000;
    } else {
      this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MIN * 60_000;
    }
  }

  private discoverInstalled(): InstalledModelEntry[] {
    if (!this.hardware) return [];
    if (this.hooks.listInstalledModels) {
      return this.hooks.listInstalledModels(this.hardware);
    }
    const paths = resolvePingPaths(this.opts.home);
    return listInstalledModels(paths, this.hardware, this.opts.engine ?? "auto", this.opts.context);
  }

  private getAvailableModels(): AvailableModelInfo[] {
    const installed = this.discoverInstalled();
    const isLoaded = Boolean(this.supervisor?.isReady);
    return installed.map((entry) => {
      const loadedHere =
        isLoaded && this.plan?.family === entry.family && this.plan?.variant === entry.variant;
      return {
        id: entry.id,
        family: entry.family,
        variant: entry.variant,
        label: entry.model.label,
        context: entry.context,
        recommended: entry.recommended,
        loaded: loadedHere,
      };
    });
  }

  getStatus(): PingStatus {
    const ready = this.phase === "ready" || this.phase === "idle";
    const loaded = Boolean(this.supervisor?.isReady);
    const idleTimeoutMin =
      this.idleTimeoutMs > 0 ? Math.round((this.idleTimeoutMs / 60_000) * 100) / 100 : undefined;
    const availableModels = this.getAvailableModels();
    return {
      ok: this.phase !== "error" && this.phase !== "stopping",
      ready,
      phase: this.phase,
      version: PACKAGE_VERSION,
      pid: process.pid,
      host: this.host,
      port: this.port,
      url: `http://${connectHostForBind(this.host)}:${this.port}`,
      modelId: loaded ? this.modelId : "idle",
      loaded,
      idleTimeoutMin,
      availableModels,
      family: this.plan?.family,
      variant: this.plan?.variant,
      engine: this.plan?.engine,
      device: this.plan?.device,
      tier: this.plan?.tier,
      repo: this.plan?.model.repo,
      label: this.plan?.model.label,
      drafter: this.plan?.model.drafterRepo,
      context: this.plan?.context,
      peakRamGb: this.plan?.model.peakRamGb,
      diskGb: this.plan?.model.diskGb,
      startedAt: this.startedAt,
      readyAt: this.readyAt,
      restarts: this.supervisor?.restarts ?? 0,
      lastError: this.lastError,
      progress: this.progress,
      hardware: this.hardware ?? undefined,
      activity: {
        active: this.recentRequests.filter(
          (r) => r.state === "active" || r.state === "retrying" || r.state === "loading",
        ).length,
        queued: this.recentRequests.filter((r) => r.state === "queued").length,
        total: this.totalRequests,
        recent: this.recentRequests.slice(0, 6).map((r) => ({ ...r })),
      },
    };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    this.hooks.onStatus?.(status);
    const data = `event: status\ndata: ${JSON.stringify(status)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(data);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private setPhase(phase: DaemonPhase, errorOrDetail?: string): void {
    this.phase = phase;
    if ((phase === "ready" || phase === "idle") && !this.readyAt) {
      this.readyAt = new Date().toISOString();
    }
    if (phase === "error") {
      this.lastError = errorOrDetail;
    } else if (phase === "ready" || phase === "idle") {
      this.lastError = undefined;
      this.progress = undefined;
    }
    this.emitStatus();
  }

  private setProgress(progress?: TransferProgress): void {
    this.progress = progress;
    this.emitStatus();
  }

  /** Bind HTTP immediately, probe hardware, verify at least one model is installed, and enter idle standby. */
  async start(): Promise<{ url: string; port: number; ready: Promise<void> }> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    this.server.keepAliveTimeout = 65_000;

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        this.server!.off("error", reject);
        const addr = this.server!.address();
        if (addr && typeof addr !== "string") {
          this.port = addr.port;
        }
        resolve();
      });
    });

    this.initPromise = this.initialize().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.hooks.onLog?.(`fatal: ${msg}`);
      this.setPhase("error", msg);
    });

    return {
      url: `http://${connectHostForBind(this.host)}:${this.port}`,
      port: this.port,
      ready: this.initPromise,
    };
  }

  private async initialize(): Promise<void> {
    const paths = resolvePingPaths(this.opts.home);
    ensureDir(paths.home);
    ensureDir(paths.modelsDir);
    ensureDir(paths.cacheDir);

    this.setPhase("probing");
    let hw = this.hooks.probeHardware
      ? await this.hooks.probeHardware()
      : await probeHardware(paths.home);

    // When PingServer is used programmatically (not managed by CLI), attempt a
    // non-interactive macOS wired-limit raise if the user configured an OS reserve.
    const saved = readSavedConfig(paths);
    if (
      !this.hooks.probeHardware &&
      !process.env.PING_MACOS_LIMIT_MANAGED &&
      saved?.macosOsReserveGb !== undefined &&
      supportsMacosWiredLimit(hw)
    ) {
      const guard = await acquireMacosMemoryGuard({
        totalRamGb: hw.totalRamGb,
        osReserveGb: saved.macosOsReserveGb,
        interactive: false,
      });
      if (guard.applied) {
        this.memoryGuard = guard;
        hw = withMacosMemoryLimit(hw, { osReserveGb: saved.macosOsReserveGb });
        this.hooks.onLog?.(
          `macOS GPU memory limit raised to ${guard.gpuLimitGb} GB (${guard.osReserveGb} GB left for macOS & apps; restores to ${guard.restoreLimitMb} MB on exit)`,
        );
      } else if (guard.error) {
        this.hooks.onLog?.(
          `macOS GPU memory limit not raised (${guard.error}); using current kernel limit`,
        );
      }
    }

    this.hardware = hw;

    const installed = this.discoverInstalled();
    if (installed.length === 0) {
      throw new Error(
        "No models installed yet. Run `pingd setup` to pick and download models (or `pingd pull`).",
      );
    }

    this.hooks.onLog?.(
      `scheduler ready (${installed.map((m) => `${m.id} [${m.variant}]`).join(", ")}; idle unload: ${
        this.idleTimeoutMs > 0 ? `${Math.round(this.idleTimeoutMs / 1000)}s` : "disabled"
      })`,
    );
    this.setPhase("idle");
  }

  private activatePreparedTarget(prepared: PreparedTarget): void {
    this.plan = prepared.plan;
    this.hardware = prepared.hardware;
    this.modelId = prepared.modelId;
    this.supervisor = new BackendSupervisor({
      buildLaunchSpec: prepared.buildLaunchSpec,
      idleTimeoutMs: this.idleTimeoutMs,
      onStateChange: (state, detail) => {
        this.setPhase(state, detail);
      },
      onLog: (_stream, line) => {
        this.hooks.onLog?.(line);
      },
    });
  }

  private async prepareTarget(target: ModelTarget): Promise<PreparedTarget> {
    const cacheKey = `${target.family}:${target.variant}`;
    const cached = this.preparedTargets.get(cacheKey);
    if (cached) return cached;

    let prepared: PreparedTarget;
    if (this.hooks.prepareBackend) {
      const res = await this.hooks.prepareBackend({
        setPhase: (p, d) => this.setPhase(p, d),
        setProgress: (pr) => this.setProgress(pr),
        target,
      });
      prepared = {
        plan: res.plan,
        hardware: res.hardware,
        modelId: target.id,
        buildLaunchSpec: res.buildLaunchSpec,
      };
    } else {
      const res = await this.prepareDefaultBackend(target);
      prepared = {
        plan: res.plan,
        hardware: res.hardware,
        modelId: target.id,
        buildLaunchSpec: res.buildLaunchSpec,
      };
    }

    this.preparedTargets.set(cacheKey, prepared);
    return prepared;
  }

  private async prepareDefaultBackend(target: ModelTarget): Promise<{
    plan: ExecutionPlan;
    hardware: HardwareProfile;
    buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
  }> {
    const paths = resolvePingPaths(this.opts.home);
    const hardware = this.hardware ?? (await probeHardware(paths.home));
    this.hardware = hardware;

    const saved = readSavedConfig(paths);
    const enginePref =
      this.opts.engine && this.opts.engine !== "auto" ? this.opts.engine : (saved?.engine ?? "auto");

    const plan = selectPlan({
      hardware,
      model: target.family,
      variant: target.variant,
      engine: enginePref,
      context: this.opts.context,
      routerMode: this.opts.routerMode,
    });
    this.plan = plan;
    this.modelId = target.id;
    this.hooks.onLog?.(`plan: ${plan.engine} (${plan.device}) -> ${plan.model.label} [${target.id}]`);
    this.emitStatus();

    const modelDir = resolveModelDir(
      paths,
      plan.model.repo,
      plan.model.subpath,
      plan.model.includeFiles ? plan.model.variant : undefined,
    );
    if (!isModelCached(modelDir)) {
      throw new Error(
        `Model weights for ${target.id} (${plan.variant}) are missing from ${modelDir}. Run \`pingd setup\` to re-download.`,
      );
    }

    let runtimeBin: string;
    this.setPhase("bootstrapping");
    if (plan.engine === "lamq") {
      runtimeBin = await ensureLamqRuntime({
        paths,
        device: plan.device === "cuda" ? "cuda" : "mlx",
        onProgress: (p) => this.setProgress(p),
        onLog: (line) => this.hooks.onLog?.(line),
        signal: this.abortController.signal,
      });
    } else {
      runtimeBin = await ensureLlamaRuntime({
        paths,
        hardware,
        device: plan.device,
        onProgress: (p) => this.setProgress(p),
        signal: this.abortController.signal,
      });
    }

    let drafterDir: string | undefined;
    if (plan.engine === "lamq" && plan.model.drafterRepo) {
      const targetDrafterDir = resolveModelDir(paths, plan.model.drafterRepo);
      if (isModelCached(targetDrafterDir)) {
        drafterDir = targetDrafterDir;
      }
    }

    this.setProgress(undefined);
    this.setPhase("loading");

    const backendModelId = getModelFamily(plan.family).defaultModelId;
    const buildLaunchSpec = (internalPort: number): BackendLaunchSpec => {
      if (plan.engine === "lamq") {
        return buildLamqLaunchSpec({
          lamqBin: runtimeBin,
          modelDir,
          drafterDir,
          modelId: backendModelId,
          plan,
          internalPort,
          offline: true,
        });
      }
      return buildLlamaLaunchSpec({
        llamaBin: runtimeBin,
        modelDir,
        modelId: backendModelId,
        plan,
        hardware,
        internalPort,
      });
    };

    return { plan, hardware, buildLaunchSpec };
  }

  private resolveTargetForRequest(rawModel?: string): ModelTarget {
    const installed = this.discoverInstalled();
    const installedIds = installed.map((m) => m.id);
    if (installed.length === 0) {
      throw new ModelNotInstalledError(rawModel || "(default)", []);
    }

    const trimmed = rawModel?.trim();
    if (!trimmed || trimmed === "auto" || trimmed === "default") {
      // Keep currently loaded model if still installed, else pick first installed (recommended-first).
      if (this.plan) {
        const current = installed.find(
          (m) => m.family === this.plan!.family && m.variant === this.plan!.variant,
        );
        if (current) return { family: current.family, variant: current.variant, id: current.id };
      }
      const first = installed[0]!;
      return { family: first.family, variant: first.variant, id: first.id };
    }

    // Direct match on exposed id (e.g. "qwen4-35b-a3b" or "qwen4-35b-a3b:14.0gb").
    const normalized = trimmed.toLowerCase().replace(/^ping\//, "");
    const direct = installed.find((m) => m.id.toLowerCase() === normalized);
    if (direct) {
      return { family: direct.family, variant: direct.variant, id: direct.id };
    }

    const parsed = parseModelIdentifier(trimmed);
    if (!parsed) {
      throw new ModelNotInstalledError(trimmed, installedIds);
    }

    if (parsed.variant) {
      const exact = installed.find(
        (m) => m.family === parsed.family && m.variant === parsed.variant,
      );
      if (exact) return { family: exact.family, variant: exact.variant, id: exact.id };
      throw new ModelNotInstalledError(trimmed, installedIds);
    }

    // Family alias without variant: prefer currently loaded variant of that family, else primary installed.
    if (this.plan && this.plan.family === parsed.family) {
      const activeMatch = installed.find(
        (m) => m.family === parsed.family && m.variant === this.plan!.variant,
      );
      if (activeMatch) {
        return { family: activeMatch.family, variant: activeMatch.variant, id: activeMatch.id };
      }
    }
    const familyMatch = installed.find((m) => m.family === parsed.family);
    if (familyMatch) {
      return { family: familyMatch.family, variant: familyMatch.variant, id: familyMatch.id };
    }

    throw new ModelNotInstalledError(trimmed, installedIds);
  }

  private isTargetLoaded(target: ModelTarget): boolean {
    if (!this.supervisor?.isReady || !this.plan) return false;
    return this.plan.family === target.family && this.plan.variant === target.variant;
  }

  /**
   * Ensure the requested model is loaded and healthy.
   * Must be called while holding the FIFO inference slot so any previous request
   * has completed before unloading and switching backends.
   */
  private async ensureModelLoaded(
    target: ModelTarget,
    entry: TrackedRequest,
    startedMs: number,
  ): Promise<BackendLaunchSpec> {
    if (this.isTargetLoaded(target) && this.supervisor?.currentSpec) {
      return this.supervisor.currentSpec;
    }

    this.updateTrackedRequest(entry, startedMs, "loading");

    // Same model was unloaded by idle timeout: wake the existing supervisor.
    if (this.supervisor && this.plan?.family === target.family && this.plan?.variant === target.variant) {
      this.hooks.onLog?.(`waking idle model: ${this.plan.model.label}`);
      return this.supervisor.ensureRunning();
    }

    // Switching models (or loading for the first time):
    // stop and unload any previous backend first to reclaim RAM/VRAM.
    if (this.supervisor) {
      this.hooks.onLog?.(
        `switching model: unloading ${this.plan?.model.label ?? this.modelId} -> loading ${target.id} (${target.variant})`,
      );
      const prev = this.supervisor;
      this.supervisor = null;
      await prev.stop();
    }

    try {
      const prepared = await this.prepareTarget(target);
      this.activatePreparedTarget(prepared);
      return await this.supervisor!.ensureRunning();
    } catch (err) {
      if (!this.supervisor) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.phase = "idle";
        this.progress = undefined;
        this.emitStatus();
      }
      throw err;
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${connectHostForBind(this.host)}:${this.port}`);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type, x-api-key, anthropic-version");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/" && method === "GET") {
      const html = renderWebDashboardHtml();
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    if (pathname === "/ping/status" && method === "GET") {
      writeJson(res, 200, this.getStatus());
      return;
    }

    if (pathname === "/ping/endpoints" && method === "GET") {
      const available = this.getAvailableModels();
      writeJson(
        res,
        200,
        buildPineModelsConfig({
          host: connectHostForBind(this.host),
          port: this.port,
          models: available.map((m) => ({ id: m.id, contextWindow: m.context })),
        }),
      );
      return;
    }

    if (pathname === "/ping/events" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      this.sseClients.add(res);
      res.write(`event: status\ndata: ${JSON.stringify(this.getStatus())}\n\n`);
      const keepalive = setInterval(() => {
        try { res.write(": keepalive\n\n"); } catch {}
      }, 15_000);
      keepalive.unref();
      req.on("close", () => {
        clearInterval(keepalive);
        this.sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/health" && method === "GET") {
      const status = this.getStatus();
      if (status.ready) {
        writeJson(res, 200, {
          status: "ok",
          phase: status.phase,
          model: status.loaded ? this.modelId : null,
          loaded: status.loaded,
        });
      } else {
        writeJson(res, 503, {
          status: status.phase === "error" ? "error" : "loading",
          phase: status.phase,
          progress: status.progress,
          error: status.lastError,
        });
      }
      return;
    }

    if (pathname === "/v1/models" && method === "GET") {
      const created = Math.floor(Date.parse(this.startedAt) / 1000);
      const available = this.getAvailableModels();
      writeJson(res, 200, {
        object: "list",
        data: available.map((m) => {
          const isCurrent = this.plan?.family === m.family && this.plan?.variant === m.variant;
          const state = m.loaded
            ? "loaded"
            : isCurrent && (this.phase === "loading" || this.phase === "bootstrapping")
              ? "loading"
              : "unloaded";
          return {
            id: m.id,
            object: "model",
            created,
            owned_by: "pmndre-ping",
            max_model_len: m.context,
            context_length: m.context,
            meta: {
              title: m.label,
              state,
              variant: m.variant,
              recommended: m.recommended,
            },
          };
        }),
      });
      return;
    }

    if (pathname === "/props" && method === "GET") {
      const spec = this.supervisor?.currentSpec;
      if (spec?.hasNativeProps && this.supervisor?.isReady) {
        try {
          const upstream = await fetch(`http://127.0.0.1:${spec.internalPort}/props`, {
            signal: AbortSignal.timeout(3000),
          });
          if (upstream.ok) {
            const body = await upstream.json();
            writeJson(res, 200, body);
            return;
          }
        } catch {
          // Fall through to synthesized props.
        }
      }
      const firstAvail = this.getAvailableModels()[0];
      writeJson(res, 200, {
        default_generation_settings: {
          n_ctx: this.plan?.context ?? firstAvail?.context ?? 32768,
        },
        modalities: {
          vision: false,
        },
        chat_template_caps: {
          supports_reasoning_effort: true,
          reasoning_effort_levels: [...REASONING_EFFORTS],
        },
      });
      return;
    }

    if (pathname.startsWith("/v1/")) {
      if (method === "POST") {
        await this.proxyScheduledPost(req, res, pathname + url.search);
      } else {
        await this.proxyToBackend(req, res, pathname + url.search);
      }
      return;
    }

    writeJson(res, 404, { error: { message: `Not found: ${method} ${pathname}`, type: "not_found" } });
  }

  private formatClient(req: http.IncomingMessage): string {
    const raw = req.socket.remoteAddress ?? "local";
    return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  }

  private beginTrackedRequest(
    req: http.IncomingMessage,
    targetPath: string,
    initialState: RequestState,
    meta?: { model?: string; stream?: boolean },
  ): { entry: TrackedRequest; startedMs: number } {
    const startedMs = Date.now();
    this.totalRequests += 1;
    const entry: TrackedRequest = {
      id: this.nextRequestId++,
      method: req.method ?? "GET",
      path: targetPath.split("?")[0]!,
      client: this.formatClient(req),
      model: meta?.model,
      stream: meta?.stream,
      state: initialState,
      startedAt: new Date(startedMs).toISOString(),
    };
    this.recentRequests.unshift(entry);
    if (this.recentRequests.length > 16) {
      const keepActive = this.recentRequests.filter(
        (r) =>
          r.state === "active" ||
          r.state === "queued" ||
          r.state === "retrying" ||
          r.state === "loading",
      );
      const keepDone = this.recentRequests
        .filter(
          (r) =>
            r.state !== "active" &&
            r.state !== "queued" &&
            r.state !== "retrying" &&
            r.state !== "loading",
        )
        .slice(0, Math.max(5, 16 - keepActive.length));
      this.recentRequests.length = 0;
      this.recentRequests.push(...keepActive, ...keepDone);
      this.recentRequests.sort((a, b) => b.id - a.id);
    }
    this.emitStatus();
    return { entry, startedMs };
  }

  private updateTrackedRequest(
    entry: TrackedRequest,
    startedMs: number,
    state: RequestState,
    statusCode?: number,
  ): void {
    entry.state = state;
    if (statusCode !== undefined) entry.statusCode = statusCode;
    if (state === "done" || state === "aborted" || state === "error") {
      entry.durationMs = Math.max(0, Date.now() - startedMs);
    }
    this.emitStatus();
  }

  private acquireInferenceSlot(res: http.ServerResponse): Promise<boolean> {
    if (!this.inferenceBusy) {
      this.inferenceBusy = true;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onClose = () => {
        if (settled) return;
        settled = true;
        const idx = this.inferenceQueue.indexOf(entry);
        if (idx >= 0) this.inferenceQueue.splice(idx, 1);
        resolve(false);
      };
      const entry = {
        grant: () => {
          if (settled) return;
          settled = true;
          res.off("close", onClose);
          resolve(true);
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          res.off("close", onClose);
          resolve(false);
        },
      };
      res.on("close", onClose);
      this.inferenceQueue.push(entry);
    });
  }

  private releaseInferenceSlot(): void {
    const next = this.inferenceQueue.shift();
    if (next) {
      next.grant();
    } else {
      this.inferenceBusy = false;
    }
  }

  private readBody(req: http.IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const onData = (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.off("data", onData);
          reject(new Error(`Request body exceeds ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      };
      req.on("data", onData);
      req.once("end", () => resolve(Buffer.concat(chunks)));
      req.once("error", reject);
      req.once("aborted", () => reject(new Error("Client aborted request")));
    });
  }

  private async proxyToBackend(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetPath: string,
  ): Promise<void> {
    if (!this.supervisor) {
      writeJson(res, 503, {
        error: {
          message: this.lastError
            ? `ping failed to start: ${this.lastError}`
            : "No model currently loaded (send a POST /v1/chat/completions with a model to load on demand)",
          type: "server_not_ready",
          phase: this.phase,
        },
      });
      return;
    }

    let spec: BackendLaunchSpec;
    try {
      spec = await this.supervisor.ensureRunning();
    } catch (err) {
      writeJson(res, 503, {
        error: {
          message: `Backend unavailable: ${err instanceof Error ? err.message : String(err)}`,
          type: "backend_unavailable",
        },
      });
      return;
    }

    const { entry, startedMs } = this.beginTrackedRequest(req, targetPath, "active");
    this.supervisor.beginRequest();
    let ended = false;
    let finalState: RequestState | null = null;
    const finish = (state: RequestState = "done", statusCode?: number) => {
      if (!ended) {
        ended = true;
        finalState = state;
        this.supervisor?.endRequest();
        this.updateTrackedRequest(entry, startedMs, state, statusCode);
      }
    };

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers.host;
    delete headers.connection;

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: spec.internalPort,
        path: targetPath,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        const code = upstreamRes.statusCode ?? 502;
        const resHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
        resHeaders["access-control-allow-origin"] = "*";
        res.writeHead(code, resHeaders);
        upstreamRes.pipe(res);
        upstreamRes.on("end", () => finish(code >= 500 ? "error" : "done", code));
        upstreamRes.on("error", () => {
          finish("error", code);
          if (!res.writableEnded) res.end();
        });
      },
    );

    upstreamReq.on("error", (err) => {
      finish("error", 502);
      if (!res.headersSent) {
        writeJson(res, 502, {
          error: {
            message: `Upstream inference error: ${err.message}`,
            type: "bad_gateway",
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
        if (!finalState) finish("aborted");
      } else {
        finish();
      }
    });

    req.pipe(upstreamReq);
  }

  private async proxyScheduledPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetPath: string,
  ): Promise<void> {
    if ((this.phase === "starting" || this.phase === "probing") && this.initPromise) {
      await this.initPromise;
    }

    if (this.phase === "error") {
      writeJson(res, 503, {
        error: {
          message: this.lastError ?? "ping failed to start",
          type: "server_not_ready",
          phase: this.phase,
        },
      });
      return;
    }

    let body: Buffer;
    try {
      body = await this.readBody(req);
    } catch {
      if (!res.writableEnded && !res.headersSent) {
        writeJson(res, 400, { error: { message: "Failed to read request body", type: "invalid_request" } });
      }
      return;
    }

    if (res.writableEnded || res.destroyed) return;

    let meta: { model?: string; stream?: boolean } | undefined;
    try {
      const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown; stream?: unknown };
      meta = {
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        stream: typeof parsed.stream === "boolean" ? parsed.stream : undefined,
      };
    } catch {}

    let target: ModelTarget;
    try {
      target = this.resolveTargetForRequest(meta?.model);
    } catch (err) {
      if (err instanceof ModelNotInstalledError) {
        writeJson(res, 404, {
          error: { message: err.message, type: "invalid_request_error", code: "model_not_found" },
        });
        return;
      }
      throw err;
    }

    const willQueue = this.inferenceBusy;
    const needsLoad = !this.isTargetLoaded(target);
    const { entry, startedMs } = this.beginTrackedRequest(
      req,
      targetPath,
      willQueue ? "queued" : needsLoad ? "loading" : "active",
      { model: target.id, stream: meta?.stream },
    );

    const granted = await this.acquireInferenceSlot(res);
    if (!granted) {
      this.updateTrackedRequest(entry, startedMs, "aborted");
      return;
    }

    if (res.writableEnded || res.destroyed || this.abortController.signal.aborted) {
      this.releaseInferenceSlot();
      this.updateTrackedRequest(entry, startedMs, "aborted");
      return;
    }

    let spec: BackendLaunchSpec;
    try {
      spec = await this.ensureModelLoaded(target, entry, startedMs);
    } catch (err) {
      this.releaseInferenceSlot();
      const msg = err instanceof Error ? err.message : String(err);
      this.updateTrackedRequest(entry, startedMs, "error", 503);
      if (!res.writableEnded && !res.headersSent) {
        writeJson(res, 503, {
          error: {
            message: `Failed to load ${target.id}: ${msg}`,
            type: "backend_unavailable",
          },
        });
      }
      return;
    }

    if (res.writableEnded || res.destroyed || this.abortController.signal.aborted) {
      this.releaseInferenceSlot();
      this.updateTrackedRequest(entry, startedMs, "aborted");
      return;
    }

    if (entry.state !== "active") {
      this.updateTrackedRequest(entry, startedMs, "active");
    }

    this.supervisor?.beginRequest();
    let released = false;
    const releaseAll = () => {
      if (released) return;
      released = true;
      this.supervisor?.endRequest();
      this.releaseInferenceSlot();
    };

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["transfer-encoding"];
    headers["content-length"] = String(body.length);

    let attempt = 0;
    let clientClosed = false;
    let activeUpstream: http.ClientRequest | null = null;
    let retryTimer: NodeJS.Timeout | null = null;
    let retryWake: (() => void) | null = null;
    let finalCode: number | undefined;
    let finishedState: RequestState = "done";

    const wakeRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (retryWake) {
        const w = retryWake;
        retryWake = null;
        w();
      }
    };

    const onClientClose = () => {
      if (res.writableEnded) return;
      clientClosed = true;
      finishedState = "aborted";
      wakeRetry();
      if (activeUpstream) {
        activeUpstream.destroy();
        activeUpstream = null;
      }
      releaseAll();
    };
    res.on("close", onClientClose);
    this.abortController.signal.addEventListener("abort", wakeRetry, { once: true });

    const cleanup = () => {
      res.off("close", onClientClose);
      this.abortController.signal.removeEventListener("abort", wakeRetry);
      wakeRetry();
      releaseAll();
      this.updateTrackedRequest(entry, startedMs, finishedState, finalCode);
    };

    try {
      while (!clientClosed && !this.abortController.signal.aborted) {
        if (entry.state !== "active") {
          this.updateTrackedRequest(entry, startedMs, "active");
        }
        const result = await new Promise<"done" | "busy">((resolve, reject) => {
          const upstreamReq = http.request(
            {
              hostname: "127.0.0.1",
              port: spec.internalPort,
              path: targetPath,
              method: "POST",
              headers,
            },
            (upstreamRes) => {
              const statusCode = upstreamRes.statusCode ?? 502;
              if (statusCode === 503) {
                const errChunks: Buffer[] = [];
                upstreamRes.on("data", (c: Buffer) => errChunks.push(c));
                upstreamRes.on("end", () => {
                  activeUpstream = null;
                  const errBody = Buffer.concat(errChunks);
                  const txt = errBody.toString("utf8");
                  if (txt.includes("server_overloaded") || txt.includes("model is busy")) {
                    resolve("busy");
                    return;
                  }
                  finalCode = 503;
                  finishedState = "error";
                  if (!clientClosed && !res.headersSent) {
                    const resHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
                    resHeaders["access-control-allow-origin"] = "*";
                    res.writeHead(503, resHeaders);
                    res.end(errBody);
                  }
                  resolve("done");
                });
                upstreamRes.on("error", (err) => {
                  activeUpstream = null;
                  reject(err);
                });
                return;
              }

              finalCode = statusCode;
              finishedState = statusCode >= 500 ? "error" : "done";
              const resHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
              resHeaders["access-control-allow-origin"] = "*";
              res.writeHead(statusCode, resHeaders);
              upstreamRes.pipe(res);
              upstreamRes.on("end", () => {
                activeUpstream = null;
                resolve("done");
              });
              upstreamRes.on("error", () => {
                activeUpstream = null;
                finishedState = "error";
                if (!res.writableEnded) res.end();
                resolve("done");
              });
            },
          );

          activeUpstream = upstreamReq;
          upstreamReq.on("error", (err) => {
            activeUpstream = null;
            if (clientClosed) {
              resolve("done");
              return;
            }
            reject(err);
          });

          upstreamReq.end(body);
        });

        if (result === "done" || clientClosed) break;

        attempt += 1;
        this.updateTrackedRequest(entry, startedMs, "retrying");
        const delayMs = Math.min(1500, 250 * attempt);
        if (attempt === 1) {
          this.hooks.onLog?.("backend busy (previous request still unwinding); waiting to retry...");
        }
        await new Promise<void>((resolve) => {
          retryWake = resolve;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            retryWake = null;
            resolve();
          }, delayMs);
        });
      }
    } catch (err) {
      finishedState = "error";
      finalCode = 502;
      if (!clientClosed && !res.headersSent) {
        writeJson(res, 502, {
          error: {
            message: `Upstream inference error: ${err instanceof Error ? err.message : String(err)}`,
            type: "bad_gateway",
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      cleanup();
    }
  }

  async stop(): Promise<void> {
    this.setPhase("stopping");
    this.abortController.abort(new Error("Daemon stopping"));

    while (this.inferenceQueue.length > 0) {
      this.inferenceQueue.shift()?.cancel();
    }
    this.inferenceBusy = false;

    for (const client of this.sseClients) {
      try { client.end(); } catch {}
    }
    this.sseClients.clear();

    if (this.supervisor) {
      await this.supervisor.stop();
      this.supervisor = null;
    }

    if (this.memoryGuard) {
      await this.memoryGuard.release();
      this.memoryGuard = null;
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

export function writePidState(
  pidFile: string,
  stateFile: string,
  status: Pick<PingStatus, "pid" | "host" | "port" | "url" | "modelId" | "startedAt">,
): void {
  fs.writeFileSync(pidFile, `${status.pid}\n`);
  fs.writeFileSync(stateFile, JSON.stringify(status, null, 2));
}

export function clearPidState(pidFile: string, stateFile: string, expectedPid: number): void {
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    if (Number(raw) === expectedPid) {
      fs.unlinkSync(pidFile);
    }
  } catch {}
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { pid?: number };
    if (state.pid === expectedPid) {
      fs.unlinkSync(stateFile);
    }
  } catch {}
}
