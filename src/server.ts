import fs from "node:fs";
import http from "node:http";
import { getModelFamily, selectPlan } from "./catalog.js";
import { isModelCached, pullHfModel } from "./download.js";
import { buildLamqLaunchSpec, ensureLamqRuntime } from "./engine-lamq.js";
import { buildLlamaLaunchSpec, ensureLlamaRuntime } from "./engine-llama.js";
import { probeHardware } from "./hardware.js";
import { ensureDir, readSavedConfig, resolveModelDir, resolvePingPaths } from "./paths.js";
import { buildPineModelsConfig } from "./pine-config.js";
import { BackendSupervisor } from "./supervisor.js";
import { renderWebDashboardHtml } from "./ui.js";
import {
  type BackendLaunchSpec,
  type DaemonPhase,
  DEFAULT_HOST,
  DEFAULT_MODEL_ID,
  DEFAULT_PORT,
  type ExecutionPlan,
  type HardwareProfile,
  PACKAGE_VERSION,
  type PingStatus,
  type RequestState,
  type ServeOptions,
  type TrackedRequest,
  type TransferProgress,
} from "./types.js";

export interface PingServerHooks {
  /** Override preparation pipeline in tests (bypasses real downloads/bootstraps). */
  prepareBackend?: (ctx: {
    setPhase: (phase: DaemonPhase, detail?: string) => void;
    setProgress: (progress?: TransferProgress) => void;
  }) => Promise<{
    plan: ExecutionPlan;
    hardware: HardwareProfile;
    buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
  }>;
  onStatus?: (status: PingStatus) => void;
  onLog?: (line: string) => void;
}

const QWEN4_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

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
 * Self-contained local HTTP daemon that exposes:
 * - OpenAI-compatible `/v1/chat/completions`, `/v1/models`, `/v1/messages`, `/v1/responses`
 * - Pine-compatible `/props` (synthesized for LAMQ, forwarded/enriched for llama-server)
 * - `/health` (200 when ready/idle, 503 while bootstrapping/downloading/loading)
 * - `/ping/status` & `/ping/events` (SSE) for real-time onboarding progress in Pine
 */
export class PingServer {
  private readonly opts: ServeOptions;
  private readonly hooks: PingServerHooks;
  private readonly host: string;
  private port: number;
  private modelId: string;
  private readonly explicitModelId: boolean;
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
  private nextRequestId = 1;
  private totalRequests = 0;
  private readonly recentRequests: TrackedRequest[] = [];

  constructor(opts: ServeOptions = {}, hooks: PingServerHooks = {}) {
    this.opts = opts;
    this.hooks = hooks;
    this.host = opts.host ?? DEFAULT_HOST;
    this.port = opts.port ?? DEFAULT_PORT;
    this.explicitModelId = Boolean(opts.modelId);
    this.modelId = opts.modelId ?? (opts.model && opts.model !== "auto" ? opts.model : DEFAULT_MODEL_ID);
  }

  getStatus(): PingStatus {
    const ready = this.phase === "ready" || this.phase === "idle";
    return {
      ok: this.phase !== "error" && this.phase !== "stopping",
      ready,
      phase: this.phase,
      version: PACKAGE_VERSION,
      pid: process.pid,
      host: this.host,
      port: this.port,
      url: `http://${this.host}:${this.port}`,
      modelId: this.modelId,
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
        active: this.recentRequests.filter((r) => r.state === "active" || r.state === "retrying").length,
        queued: this.recentRequests.filter((r) => r.state === "queued").length,
        total: this.totalRequests,
        recent: this.recentRequests.slice(0, 5).map((r) => ({ ...r })),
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
    if (phase === "ready" && !this.readyAt) {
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

  /** Bind the HTTP listener immediately, then bootstrap/download/launch the backend. */
  async start(): Promise<{ url: string; port: number; ready: Promise<void> }> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // Allow long-running streaming completions without premature socket timeouts.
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
      url: `http://${this.host}:${this.port}`,
      port: this.port,
      ready: this.initPromise,
    };
  }

  private async initialize(): Promise<void> {
    let buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;

    if (this.hooks.prepareBackend) {
      const prepared = await this.hooks.prepareBackend({
        setPhase: (p, d) => this.setPhase(p, d),
        setProgress: (pr) => this.setProgress(pr),
      });
      this.plan = prepared.plan;
      this.hardware = prepared.hardware;
      if (!this.explicitModelId) {
        this.modelId = getModelFamily(prepared.plan.family).defaultModelId;
      }
      buildLaunchSpec = prepared.buildLaunchSpec;
    } else {
      const prepared = await this.prepareDefaultBackend();
      this.plan = prepared.plan;
      this.hardware = prepared.hardware;
      buildLaunchSpec = prepared.buildLaunchSpec;
    }

    const idleTimeoutMs = (this.opts.idleTimeoutMin ?? 0) > 0
      ? (this.opts.idleTimeoutMin ?? 0) * 60_000
      : 0;

    this.supervisor = new BackendSupervisor({
      buildLaunchSpec,
      idleTimeoutMs,
      onStateChange: (state, detail) => {
        this.setPhase(state, detail);
      },
      onLog: (_stream, line) => {
        this.hooks.onLog?.(line);
      },
    });

    await this.supervisor.ensureRunning();
  }

  private async prepareDefaultBackend(): Promise<{
    plan: ExecutionPlan;
    hardware: HardwareProfile;
    buildLaunchSpec: (internalPort: number) => BackendLaunchSpec;
  }> {
    const paths = resolvePingPaths(this.opts.home);
    ensureDir(paths.home);
    ensureDir(paths.modelsDir);
    ensureDir(paths.cacheDir);

    this.setPhase("probing");
    const hardware = await probeHardware(paths.home);
    this.hardware = hardware;

    const saved = readSavedConfig(paths);
    const hasExplicitSelection = Boolean(
      (this.opts.model && this.opts.model !== "auto") ||
      (this.opts.variant && this.opts.variant !== "auto") ||
      (this.opts.tier && this.opts.tier !== "auto"),
    );

    let plan = selectPlan({
      hardware,
      model: hasExplicitSelection ? this.opts.model : (saved?.model ?? this.opts.model),
      variant: hasExplicitSelection ? this.opts.variant : (saved?.variant ?? this.opts.variant),
      engine: this.opts.engine && this.opts.engine !== "auto" ? this.opts.engine : (saved?.engine ?? "auto"),
      tier: this.opts.tier,
      context: this.opts.context,
      routerMode: this.opts.routerMode,
    });
    if (!this.explicitModelId) {
      this.modelId = getModelFamily(plan.family).defaultModelId;
    }
    this.plan = plan;
    this.hooks.onLog?.(`hardware: ${hardware.platform}/${hardware.arch}, ${hardware.totalRamGb} GB RAM, GPU=${hardware.gpu.name}`);
    this.hooks.onLog?.(`plan: ${plan.engine} (${plan.device}) -> ${plan.model.label} [${plan.reason}]`);
    this.emitStatus();

    let runtimeBin: string;

    this.setPhase("bootstrapping");
    if (plan.engine === "lamq") {
      try {
        runtimeBin = await ensureLamqRuntime({
          paths,
          device: plan.device === "cuda" ? "cuda" : "mlx",
          onProgress: (p) => this.setProgress(p),
          onLog: (line) => this.hooks.onLog?.(line),
          signal: this.abortController.signal,
        });
      } catch (err) {
        if (!plan.allowFallback) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        this.hooks.onLog?.(`LookAtMyQuant bootstrap failed (${msg}); falling back to llama.cpp`);
        plan = selectPlan({
          hardware,
          model: plan.family,
          engine: "llama",
          tier: this.opts.tier,
          context: this.opts.context,
        });
        this.plan = plan;
        this.emitStatus();
        runtimeBin = await ensureLlamaRuntime({
          paths,
          hardware,
          device: plan.device,
          onProgress: (p) => this.setProgress(p),
          signal: this.abortController.signal,
        });
      }
    } else {
      runtimeBin = await ensureLlamaRuntime({
        paths,
        hardware,
        device: plan.device,
        onProgress: (p) => this.setProgress(p),
        signal: this.abortController.signal,
      });
    }

    const modelDir = resolveModelDir(
      paths,
      plan.model.repo,
      plan.model.subpath,
      plan.model.includeFiles ? plan.model.variant : undefined,
    );
    const cached = isModelCached(modelDir);

    if (this.opts.offline && !cached) {
      throw new Error(`Model ${plan.model.repo} is not cached in ${modelDir} and --offline was set`);
    }

    if (!this.opts.offline) {
      this.setPhase("downloading");
      await pullHfModel({
        repo: plan.model.repo,
        subpath: plan.model.subpath,
        includeFiles: plan.model.includeFiles,
        renameSuffix: plan.model.renameSuffix,
        destDir: modelDir,
        signal: this.abortController.signal,
        onProgress: (p) => this.setProgress(p),
      });
    }

    let drafterDir: string | undefined;
    if (plan.engine === "lamq" && plan.model.drafterRepo) {
      const targetDrafterDir = resolveModelDir(paths, plan.model.drafterRepo);
      const drafterCached = isModelCached(targetDrafterDir);
      if (!this.opts.offline) {
        this.setPhase("downloading");
        await pullHfModel({
          repo: plan.model.drafterRepo,
          includeFiles: plan.model.drafterFiles,
          destDir: targetDrafterDir,
          signal: this.abortController.signal,
          onProgress: (p) => this.setProgress(p),
        });
        drafterDir = targetDrafterDir;
      } else if (drafterCached) {
        drafterDir = targetDrafterDir;
      }
    }

    this.setProgress(undefined);
    this.setPhase("loading");

    const finalPlan = plan;
    const finalBin = runtimeBin;
    const finalDrafterDir = drafterDir;
    const modelId = this.modelId;

    const buildLaunchSpec = (internalPort: number): BackendLaunchSpec => {
      if (finalPlan.engine === "lamq") {
        return buildLamqLaunchSpec({
          lamqBin: finalBin,
          modelDir,
          drafterDir: finalDrafterDir,
          modelId,
          plan: finalPlan,
          internalPort,
          offline: this.opts.offline,
        });
      }
      return buildLlamaLaunchSpec({
        llamaBin: finalBin,
        modelDir,
        modelId,
        plan: finalPlan,
        hardware,
        internalPort,
      });
    };

    return { plan: finalPlan, hardware, buildLaunchSpec };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${this.host}:${this.port}`);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    // CORS headers for local web / Pine desktop clients.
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

    if (pathname === "/ping/pine-config" && method === "GET") {
      writeJson(
        res,
        200,
        buildPineModelsConfig({
          host: this.host,
          port: this.port,
          modelId: this.modelId,
          contextWindow: this.plan?.context ?? 32768,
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
        writeJson(res, 200, { status: "ok", phase: status.phase, model: this.modelId });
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
      const state = this.phase === "ready" ? "loaded" : this.phase === "idle" ? "unloaded" : "loading";
      const ctx = this.plan?.context ?? 32768;
      writeJson(res, 200, {
        object: "list",
        data: [
          {
            id: this.modelId,
            object: "model",
            created: Math.floor(Date.parse(this.startedAt) / 1000),
            owned_by: "pmndre-ping",
            max_model_len: ctx,
            context_length: ctx,
            meta: {
              title: this.plan?.model.label ?? "Qwen4-35B-A3B",
              state,
              engine: this.plan?.engine ?? "auto",
              tier: this.plan?.tier ?? "auto",
            },
          },
        ],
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
      writeJson(res, 200, {
        default_generation_settings: {
          n_ctx: this.plan?.context ?? 32768,
        },
        modalities: {
          vision: false,
        },
        chat_template_caps: {
          supports_reasoning_effort: true,
          reasoning_effort_levels: [...QWEN4_EFFORTS],
        },
      });
      return;
    }

    // All inference routes proxy to the supervised backend.
    if (pathname.startsWith("/v1/")) {
      await this.proxyToBackend(req, res, pathname + url.search);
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
      // Keep active/queued entries first, then newest completed entries.
      const keepActive = this.recentRequests.filter(
        (r) => r.state === "active" || r.state === "queued" || r.state === "retrying",
      );
      const keepDone = this.recentRequests
        .filter((r) => r.state !== "active" && r.state !== "queued" && r.state !== "retrying")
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
            : `ping is still ${this.phase} (watch /ping/status)`,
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

    // Single-stream LAMQ rejects overlapping requests with 503 ("model is busy"),
    // including briefly after a cancelled prefill is still unwinding on GPU.
    // Serialize POST /v1/* requests in FIFO order and retry transient 503 busy responses.
    if (spec.engine === "lamq" && req.method === "POST") {
      await this.proxyQueuedLamqPost(req, res, spec, targetPath);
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

    // Propagate client disconnect immediately so GPU stops generating.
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

  private async proxyQueuedLamqPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    spec: BackendLaunchSpec,
    targetPath: string,
  ): Promise<void> {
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

    const willQueue = this.inferenceBusy;
    const { entry, startedMs } = this.beginTrackedRequest(
      req,
      targetPath,
      willQueue ? "queued" : "active",
      meta,
    );

    const granted = await this.acquireInferenceSlot(res);
    if (!granted) {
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

        // Backend is still finishing a previously cancelled prefill; wait briefly and retry.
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
