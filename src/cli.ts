#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  getModelFamily,
  listFittingFamilies,
  listFittingVariants,
  MODEL_CATALOG,
  resolveEngineAndDevice,
  selectPlan,
} from "./catalog.js";
import { queryRunningDaemon, readLogs, startBackgroundDaemon, stopDaemon } from "./daemon.js";
import { isModelCached, pullHfModel } from "./download.js";
import { ensureLamqRuntime } from "./engine-lamq.js";
import { ensureLlamaRuntime } from "./engine-llama.js";
import { probeHardware } from "./hardware.js";
import {
  ensureDir,
  type PingPaths,
  readSavedConfig,
  resolveModelDir,
  resolvePingPaths,
  writeSavedConfig,
} from "./paths.js";
import { buildPineModelsConfig } from "./pine-config.js";
import { runInteractiveSetup } from "./prompt.js";
import { clearPidState, PingServer, writePidState } from "./server.js";
import { formatBytes, formatDurationMs, renderPlainProgress, TerminalUI } from "./ui.js";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  type EnginePreference,
  type ModelFamilyId,
  type ModelFamilyPreference,
  type ModelSpec,
  PACKAGE_VERSION,
  type PingStatus,
  type RouterMode,
  type ServeOptions,
  type TierPreference,
  type TransferProgress,
} from "./types.js";

function rotateLogIfLarge(logFile: string, maxBytes = 5 * 1024 * 1024): void {
  try {
    const st = fs.statSync(logFile);
    if (st.size > maxBytes) {
      const prev = `${logFile}.1`;
      try { fs.unlinkSync(prev); } catch {}
      fs.renameSync(logFile, prev);
    }
  } catch {}
}

function removePartFiles(rootDir: string): number {
  if (!fs.existsSync(rootDir)) return 0;
  let removed = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".part")) {
        try {
          fs.unlinkSync(full);
          removed++;
        } catch {}
      }
    }
  }
  return removed;
}

function modelDirForSpec(paths: PingPaths, model: ModelSpec): string {
  return resolveModelDir(
    paths,
    model.repo,
    model.subpath,
    model.includeFiles ? model.variant : undefined,
  );
}

function normalizeModelArg(raw: string | undefined): ModelFamilyPreference {
  if (!raw || raw === "auto") return "auto";
  const norm = raw.trim().toLowerCase();
  if (norm === "inkling" || norm === "inkling-2-mini" || norm === "inkling2") {
    return "inkling-2-mini";
  }
  if (norm === "qwen4" || norm === "qwen4-35b-a3b" || norm === "qwen") {
    return "qwen4-35b-a3b";
  }
  throw new Error(
    `Invalid --model "${raw}". Expected auto, inkling-2-mini (or inkling), or qwen4-35b-a3b (or qwen4).`,
  );
}

function hasExplicitModelSelection(opts: ServeOptions): boolean {
  return Boolean(
    (opts.model && opts.model !== "auto") ||
    (opts.variant && opts.variant !== "auto") ||
    (opts.tier && opts.tier !== "auto"),
  );
}

function resolveEffectiveSelection(opts: ServeOptions, paths: PingPaths): {
  model: ModelFamilyPreference;
  variant?: string;
  engine: EnginePreference;
  tier: TierPreference;
} {
  const saved = readSavedConfig(paths);
  const explicit = hasExplicitModelSelection(opts);
  const engine: EnginePreference =
    opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");
  if (explicit) {
    return {
      model: opts.model ?? "auto",
      variant: opts.variant,
      engine,
      tier: opts.tier ?? "auto",
    };
  }
  return {
    model: saved?.model ?? "auto",
    variant: saved?.variant,
    engine,
    tier: opts.tier ?? "auto",
  };
}

function printHelp(): void {
  console.log(`ping v${PACKAGE_VERSION} — local LookAtMyQuant & llama.cpp daemon for Pine & OpenAI clients

Usage:
  pingd [command] [options]
  npx @pmndre/ping [command] [options]

Commands:
  serve         Run in the foreground (default; interactive picker on first start)
  setup         Pick model and variant interactively and save to ~/.ping/config.json
  start         Start as a detached background daemon
  stop          Stop the background daemon
  status        Show live daemon status
  doctor        Inspect hardware, disk space, and selected model/variant
  pull          Download runtime and model without starting the server
  models        List available models, variants that fit this machine, and cache state
  pine-config   Print copy-pasteable Pine models.json snippet
  logs          Show recent daemon logs
  rm            Delete cached models (--all wipes the entire ping home)

Options:
  -p, --port <n>          Port to listen on (default: ${DEFAULT_PORT})
  --host <addr>           Bind address (default: ${DEFAULT_HOST})
  -m, --model <id>        auto | inkling-2-mini (inkling) | qwen4-35b-a3b (qwen4)
  --variant <name>        Specific build variant, e.g. 8.9gb, 5.4gb, 11.8gb, 3.5-17.1gb
  --engine <kind>         auto | lamq | llama (default: auto)
  --tier <size>           auto | tiny | small | medium | large (default: auto)
  --tiny                  Shorthand for --tier tiny
  --router-mode <mode>    stock | balanced | fast (LAMQ split models)
  --context <tokens>      Context window size override
  --model-id <id>         Override model id exposed on /v1/models
  --on-demand             Start idle with nothing loaded; load/swap models per request
  --idle-timeout <min>    Unload backend after N idle minutes (default: 15 with --on-demand, 0 otherwise)
  --home <dir>            Data directory (default: ~/.ping or %LOCALAPPDATA%\\ping)
  -y, --yes               Skip interactive first-start prompt and use recommended defaults
  --wait                  Wait until ready (for 'start')
  --offline               Refuse network downloads; require cached files
  --json                  Emit machine-readable JSON / NDJSON status events
  -q, --quiet             Suppress interactive progress output
  -n, --lines <n>         Number of log lines for 'logs' (default: 60)
  --all                   Remove runtime + cache + models (for 'rm')
  --cache                 Remove only temp archives and partial .part files (for 'rm')
  -h, --help              Show help
  -v, --version           Show version

Examples:
  pingd -y                                   Run the recommended model/variant without the picker
  pingd --on-demand                          Start idle scheduler; load/switch models on request
  pingd --on-demand --idle-timeout 10        On-demand scheduler with 10-minute idle unload
  pingd -m inkling --variant 5.4gb           Load a specific Inkling variant directly
  pingd -m qwen4 --variant 11.8gb            Load a specific Qwen4 variant directly
  pingd start -m qwen4 --variant 11.8gb      Start a specific variant in the background
  pingd pull -m inkling --variant 8.9gb      Download a variant without starting the server`);
}

function parseCommonOptions(rawArgs: string[]) {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      port: { type: "string", short: "p" },
      host: { type: "string" },
      model: { type: "string", short: "m" },
      variant: { type: "string" },
      engine: { type: "string" },
      tier: { type: "string" },
      tiny: { type: "boolean" },
      "router-mode": { type: "string" },
      context: { type: "string" },
      "model-id": { type: "string" },
      "on-demand": { type: "boolean" },
      "idle-timeout": { type: "string" },
      home: { type: "string" },
      yes: { type: "boolean", short: "y" },
      wait: { type: "boolean" },
      offline: { type: "boolean" },
      json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      lines: { type: "string", short: "n" },
      all: { type: "boolean" },
      cache: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  const parseIntOpt = (val: string | undefined, name: string): number | undefined => {
    if (val === undefined) return undefined;
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid --${name}: ${val}`);
    return n;
  };

  const engine = (values.engine ?? "auto") as EnginePreference;
  if (!["auto", "lamq", "llama"].includes(engine)) {
    throw new Error(`Invalid --engine "${engine}". Expected auto, lamq, or llama.`);
  }

  const model = normalizeModelArg(values.model);

  const tier = (values.tiny ? "tiny" : (values.tier ?? "auto")) as TierPreference;
  if (!["auto", "tiny", "small", "medium", "large"].includes(tier)) {
    throw new Error(`Invalid --tier "${tier}". Expected auto, tiny, small, medium, or large.`);
  }

  const routerMode = values["router-mode"] as RouterMode | undefined;
  if (routerMode && !["stock", "balanced", "fast"].includes(routerMode)) {
    throw new Error(`Invalid --router-mode "${routerMode}". Expected stock, balanced, or fast.`);
  }

  const serveOpts: ServeOptions = {
    home: values.home,
    host: values.host ?? DEFAULT_HOST,
    port: parseIntOpt(values.port, "port") ?? DEFAULT_PORT,
    model,
    variant: values.variant,
    engine,
    tier,
    routerMode,
    context: parseIntOpt(values.context, "context"),
    modelId: values["model-id"],
    onDemand: Boolean(values["on-demand"]),
    idleTimeoutMin: parseIntOpt(values["idle-timeout"], "idle-timeout"),
    json: Boolean(values.json),
    quiet: Boolean(values.quiet),
    offline: Boolean(values.offline),
    yes: Boolean(values.yes),
  };

  return {
    command: positionals[0] ?? "serve",
    serveOpts,
    wait: Boolean(values.wait),
    lines: parseIntOpt(values.lines, "lines") ?? 60,
    all: Boolean(values.all),
    cache: Boolean(values.cache),
    help: Boolean(values.help),
    version: Boolean(values.version),
  };
}

/**
 * Run the interactive two-step setup picker when:
 * - `force` is true (`pingd setup`), OR
 * - first start in an interactive TTY with no saved ~/.ping/config.json and no
 *   explicit --model/--variant/--tier/--yes flags.
 *
 * Returns updated ServeOptions, or null if the user pressed Ctrl+C.
 */
async function maybeRunInteractiveSetup(
  opts: ServeOptions,
  force: boolean,
): Promise<ServeOptions | null> {
  const paths = resolvePingPaths(opts.home);
  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (force) {
    if (!isTty) {
      throw new Error("pingd setup requires an interactive terminal. Pass --model and --variant instead.");
    }
  } else {
    if (!isTty || opts.json || opts.quiet || opts.yes || opts.onDemand) return opts;
    if (hasExplicitModelSelection(opts)) return opts;
    if (readSavedConfig(paths)) return opts;
  }

  ensureDir(paths.home);
  const hardware = await probeHardware(paths.home);
  const fixedModel: ModelFamilyId | undefined =
    opts.model && opts.model !== "auto" ? opts.model : undefined;

  const choice = await runInteractiveSetup({
    hardware,
    paths,
    enginePref: opts.engine ?? "auto",
    fixedModel,
  });
  if (!choice) return null;

  writeSavedConfig(paths, {
    model: choice.family,
    variant: choice.variant,
    engine: opts.engine && opts.engine !== "auto" ? opts.engine : undefined,
    savedAt: new Date().toISOString(),
  });

  return {
    ...opts,
    model: choice.family,
    variant: choice.variant,
  };
}

async function cmdSetup(opts: ServeOptions): Promise<void> {
  const updated = await maybeRunInteractiveSetup(opts, true);
  if (!updated) {
    console.log("Setup cancelled.");
    return;
  }
  const paths = resolvePingPaths(updated.home);
  console.log(`Saved default: ${updated.model} (${updated.variant}) -> ${paths.configFile}`);
  console.log("Run `pingd` to start serving.");
}

async function cmdServe(opts: ServeOptions): Promise<void> {
  const effectiveOpts = await maybeRunInteractiveSetup(opts, false);
  if (!effectiveOpts) return;

  const paths = resolvePingPaths(effectiveOpts.home);
  ensureDir(paths.home);
  rotateLogIfLarge(paths.logFile);

  const ui = !effectiveOpts.json && !effectiveOpts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();

  const logStream = fs.createWriteStream(paths.logFile, { flags: "a" });
  const writeLog = (line: string) => {
    logStream.write(`${new Date().toISOString()} ${line}\n`);
  };

  const server = new PingServer(effectiveOpts, {
    onLog: (line) => writeLog(line),
    onStatus: (status: PingStatus) => {
      if (effectiveOpts.json) {
        process.stdout.write(`${JSON.stringify(status)}\n`);
        return;
      }
      ui?.update(status);
    },
  });

  const started = await server.start();
  const status = server.getStatus();
  writePidState(paths.pidFile, paths.stateFile, {
    pid: process.pid,
    host: status.host,
    port: started.port,
    url: started.url,
    modelId: status.modelId,
    startedAt: status.startedAt,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    ui?.finish();
    await server.stop();
    clearPidState(paths.pidFile, paths.stateFile, process.pid);
    logStream.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await started.ready;
  if (server.getStatus().phase === "error") {
    ui?.finish();
    await server.stop();
    clearPidState(paths.pidFile, paths.stateFile, process.pid);
    logStream.end();
    process.exit(1);
  }
}

async function waitForDaemonReady(baseUrl: string, json: boolean): Promise<void> {
  const ui = !json ? new TerminalUI(process.stdout) : null;
  ui?.start();
  try {
    while (true) {
      try {
        const res = await fetch(`${baseUrl}/ping/status`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          const status = (await res.json()) as PingStatus;
          if (json) {
            process.stdout.write(`${JSON.stringify(status)}\n`);
          } else {
            ui?.update(status);
          }
          if (status.ready) {
            return;
          }
          if (status.phase === "error") {
            throw new Error(status.lastError || "Daemon entered error state");
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message !== "fetch failed" && !err.name.includes("Abort")) {
          throw err;
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    ui?.finish();
  }
}

async function cmdStart(opts: ServeOptions, wait: boolean): Promise<void> {
  const effectiveOpts = await maybeRunInteractiveSetup(opts, false);
  if (!effectiveOpts) return;

  const { alreadyRunning, status, logFile } = await startBackgroundDaemon(effectiveOpts);
  if (effectiveOpts.json && !wait) {
    console.log(JSON.stringify({ alreadyRunning, logFile, ...status }, null, 2));
    return;
  }
  if (!effectiveOpts.json) {
    if (alreadyRunning) {
      console.log(`ping is already running on ${status.url}/v1 (pid ${status.pid}, phase: ${status.phase})`);
    } else {
      console.log(`ping started on ${status.url}/v1 (pid ${status.pid}, logs: ${logFile})`);
    }
  }
  if (wait && !status.ready) {
    await waitForDaemonReady(status.url, Boolean(effectiveOpts.json));
  }
}

async function cmdStop(opts: ServeOptions): Promise<void> {
  const res = await stopDaemon(opts.home, opts.port);
  if (opts.json) {
    console.log(JSON.stringify(res));
  } else if (res.stopped) {
    console.log(`ping stopped (pid ${res.pid})`);
  } else {
    console.log("ping is not running");
  }
}

async function cmdStatus(opts: ServeOptions): Promise<void> {
  const status = await queryRunningDaemon(opts.home, opts.port, opts.host);
  if (!status) {
    if (opts.json) console.log(JSON.stringify({ running: false }));
    else console.log("ping is not running");
    process.exitCode = 1;
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({ running: true, ...status }, null, 2));
    return;
  }
  console.log(`status:   ${status.phase} (ready=${status.ready}${status.loaded !== undefined ? `, loaded=${status.loaded}` : ""})`);
  if (status.onDemand) {
    console.log(`mode:     on-demand (idle unload: ${status.idleTimeoutMin ? `${status.idleTimeoutMin}m` : "disabled"})`);
  }
  console.log(`url:      ${status.url}/v1`);
  console.log(`model:    ${status.label ? `${status.modelId} (${status.label})` : status.onDemand ? "none (idle — loads on demand)" : status.modelId}`);
  if (status.drafter) console.log(`drafter:  ${status.drafter}`);
  if (status.engine) console.log(`engine:   ${status.engine} (${status.device})`);
  if (status.context) console.log(`context:  ${status.context}`);
  console.log(`pid:      ${status.pid} (restarts: ${status.restarts})`);
  if (status.activity) {
    const a = status.activity;
    console.log(`clients:  ${a.active} active, ${a.queued} queued, ${a.total} total`);
    for (const r of a.recent.slice(0, 5)) {
      const elapsed =
        r.durationMs !== undefined
          ? formatDurationMs(r.durationMs)
          : formatDurationMs(Math.max(0, Date.now() - Date.parse(r.startedAt)));
      const tag = r.stream ? " [sse]" : "";
      const modelTag = r.model ? ` [${r.model}]` : "";
      const stateStr =
        r.state === "done"
          ? `${r.statusCode ?? 200} (${elapsed})`
          : r.state === "active"
            ? `running (${elapsed})`
            : r.state === "loading"
              ? `loading (${elapsed})`
              : r.state === "retrying"
                ? `waiting for GPU (${elapsed})`
                : r.state === "queued"
                  ? `queued (${elapsed})`
                  : r.state === "aborted"
                    ? `aborted (${elapsed})`
                    : `${r.statusCode ?? "error"} (${elapsed})`;
      console.log(`          #${r.id} ${r.method} ${r.path}${tag}${modelTag}  ${r.client}  ${stateStr}`);
    }
  }
  if (status.progress) console.log(`progress: ${renderPlainProgress(status.progress)}`);
  if (status.lastError) console.log(`error:    ${status.lastError}`);
}

async function cmdDoctor(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  const hardware = await probeHardware(paths.home);
  const saved = readSavedConfig(paths);
  const sel = resolveEffectiveSelection(opts, paths);
  const plan = selectPlan({
    hardware,
    model: sel.model,
    variant: sel.variant,
    engine: sel.engine,
    tier: sel.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });
  const modelDir = modelDirForSpec(paths, plan.model);
  const cached = isModelCached(modelDir);
  const drafterDir = plan.model.drafterRepo ? resolveModelDir(paths, plan.model.drafterRepo) : null;
  const drafterCached = drafterDir ? isModelCached(drafterDir) : false;
  const totalDiskGb = plan.model.diskGb + (plan.model.drafterDiskGb ?? 0);
  const running = await queryRunningDaemon(opts.home, opts.port, opts.host);

  const report = {
    version: PACKAGE_VERSION,
    home: paths.home,
    savedConfig: saved,
    hardware,
    plan,
    cached,
    drafterCached,
    modelDir,
    drafterDir,
    running: running ? { pid: running.pid, phase: running.phase, url: running.url } : null,
    diskWarning: hardware.freeDiskGb > 0 && hardware.freeDiskGb < totalDiskGb + 2 && !cached
      ? `Low disk space: ${hardware.freeDiskGb} GB free, need ~${(totalDiskGb + 2).toFixed(1)} GB`
      : null,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`ping doctor (v${PACKAGE_VERSION})`);
  console.log(`  os/arch:   ${hardware.platform}/${hardware.arch}`);
  console.log(`  cpu:       ${hardware.cpuModel} (${hardware.cpuCores} cores)`);
  console.log(`  ram:       ${hardware.totalRamGb} GB`);
  console.log(`  gpu:       ${hardware.gpu.name}${hardware.gpu.vramGb ? ` (${hardware.gpu.vramGb} GB)` : ""}`);
  console.log(`  disk:      ${hardware.freeDiskGb} GB free at ${paths.home}`);
  console.log(`  config:    ${saved ? `${saved.model} (${saved.variant}) via ${paths.configFile}` : "none yet (interactive picker on first start)"}`);
  console.log(`  engine:    ${plan.engine} (${plan.device}) — ${plan.reason}`);
  console.log(`  model:     ${plan.model.label} [${plan.variant}]`);
  console.log(`  repo:      ${plan.model.repo}${plan.model.subpath ? `/${plan.model.subpath}` : ""}`);
  if (plan.model.drafterRepo) {
    console.log(`  drafter:   ${plan.model.drafterRepo} (cached: ${drafterCached ? "yes" : "no"})`);
  }
  console.log(`  footprint: ~${plan.model.peakRamGb} GB peak RAM, ~${totalDiskGb.toFixed(1)} GB disk (cached: ${cached ? "yes" : "no"})`);
  console.log(`  speed:     ${plan.model.speedNote}`);
  console.log(`  reasoning: ${plan.model.reasoningNote}`);
  console.log(`  daemon:    ${running ? `running on ${running.url}/v1 (pid ${running.pid}, ${running.phase})` : "not running"}`);
  if (report.diskWarning) {
    console.log(`  warning:   ${report.diskWarning}`);
  }
}

async function cmdPull(opts: ServeOptions): Promise<void> {
  const effectiveOpts = await maybeRunInteractiveSetup(opts, false);
  if (!effectiveOpts) return;

  const paths = resolvePingPaths(effectiveOpts.home);
  ensureDir(paths.home);
  ensureDir(paths.modelsDir);
  ensureDir(paths.cacheDir);

  const hardware = await probeHardware(paths.home);
  const sel = resolveEffectiveSelection(effectiveOpts, paths);
  const plan = selectPlan({
    hardware,
    model: sel.model,
    variant: sel.variant,
    engine: sel.engine,
    tier: sel.tier,
    context: effectiveOpts.context,
    routerMode: effectiveOpts.routerMode,
  });
  const modelId = effectiveOpts.modelId ?? getModelFamily(plan.family).defaultModelId;

  const ui = !effectiveOpts.json && !effectiveOpts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();

  const emit = (p: TransferProgress) => {
    if (effectiveOpts.json) {
      process.stdout.write(`${JSON.stringify(p)}\n`);
    } else {
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: plan.model.label,
        engine: plan.engine,
        device: plan.device,
        repo: plan.model.repo,
        modelId,
        progress: p,
      });
    }
  };

  try {
    if (plan.engine === "lamq") {
      await ensureLamqRuntime({
        paths,
        device: plan.device === "cuda" ? "cuda" : "mlx",
        onProgress: emit,
      });
    } else {
      await ensureLlamaRuntime({
        paths,
        hardware,
        device: plan.device,
        onProgress: emit,
      });
    }

    const modelDir = modelDirForSpec(paths, plan.model);
    const result = await pullHfModel({
      repo: plan.model.repo,
      subpath: plan.model.subpath,
      includeFiles: plan.model.includeFiles,
      renameSuffix: plan.model.renameSuffix,
      destDir: modelDir,
      onProgress: emit,
    });

    let drafterBytes = 0;
    let drafterDir: string | undefined;
    if (plan.model.drafterRepo) {
      drafterDir = resolveModelDir(paths, plan.model.drafterRepo);
      const drafterResult = await pullHfModel({
        repo: plan.model.drafterRepo,
        includeFiles: plan.model.drafterFiles,
        destDir: drafterDir,
        onProgress: emit,
      });
      drafterBytes = drafterResult.totalBytes;
    }

    const totalBytes = result.totalBytes + drafterBytes;

    if (effectiveOpts.json) {
      console.log(JSON.stringify({ ok: true, plan, destDir: result.destDir, drafterDir, totalBytes }));
    } else {
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: `${plan.model.label}${drafterDir ? " + drafter" : ""} (${formatBytes(totalBytes)})`,
        engine: plan.engine,
        device: plan.device,
        repo: plan.model.repo,
        modelId,
        progress: {
          phase: "downloading",
          label: plan.model.repo,
          bytesDone: totalBytes,
          bytesTotal: totalBytes,
          filesDone: result.files.length,
          filesTotal: result.files.length,
          speedBps: 0,
          etaSec: 0,
          percent: 100,
        },
        done: true,
      });
    }
  } finally {
    ui?.finish();
  }
}

async function cmdModels(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  const hardware = await probeHardware(paths.home);
  const { engine, device } = resolveEngineAndDevice(hardware, opts.engine ?? "auto");
  const families = listFittingFamilies(hardware, opts.engine ?? "auto");

  if (opts.json) {
    const familyById = new Map(families.map((f) => [f.family.id, f]));
    const rows = MODEL_CATALOG.map((m) => {
      const dir = modelDirForSpec(paths, m);
      const fittingList = listFittingVariants(hardware, m.family, opts.engine ?? "auto");
      const match = fittingList.find((v) => v.model.id === m.id);
      const fam = familyById.get(m.family);
      return {
        ...m,
        fits: Boolean(match),
        recommended: Boolean(match?.recommended),
        familyRecommended: Boolean(fam?.recommended),
        recommendationReason: fam?.recommendationReason,
        cached: isModelCached(dir),
        dir,
      };
    });
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  console.log(`Available variants for ${hardware.gpu.name} (${hardware.totalRamGb} GB RAM, ${engine}/${device}):\n`);
  for (const f of families) {
    const recTag = f.recommended
      ? ` (recommended${f.recommendationReason ? ` — ${f.recommendationReason}` : ""})`
      : "";
    console.log(`${f.family.name}${recTag}  [${f.family.id}] — ${f.family.params}`);
    console.log(`  ${f.family.tagline}`);
    const variants = listFittingVariants(hardware, f.family.id, opts.engine ?? "auto");
    for (const v of variants) {
      const m = v.model;
      const dir = modelDirForSpec(paths, m);
      const cached = isModelCached(dir) ? " [cached]" : "";
      const vRec = v.recommended ? " (recommended)" : "";
      const drafter = m.drafterDiskGb ? ` + ${Math.round(m.drafterDiskGb * 1000)} MB drafter` : "";
      console.log(
        `  - ${m.variant.padEnd(11)} ~${String(m.peakRamGb).padStart(4)} GB RAM  ~${m.diskGb.toFixed(1).padStart(4)} GB disk${drafter}${vRec}${cached}`,
      );
      console.log(`      ${m.speedNote} | ${m.reasoningNote}`);
    }
    console.log("");
  }
  const exampleFamily = families[0];
  const exampleCmd = exampleFamily
    ? `pingd -m ${exampleFamily.family.id === "inkling-2-mini" ? "inkling" : "qwen4"} --variant ${exampleFamily.recommendedVariant.variant}`
    : "pingd -m <model> --variant <name>";
  console.log(`Run \`pingd setup\` to save a default, or load a variant directly without the picker:`);
  console.log(`  ${exampleCmd}   (overrides ~/.ping/config.json for that run)`);
}

async function cmdPineConfig(opts: ServeOptions): Promise<void> {
  const running = await queryRunningDaemon(opts.home, opts.port, opts.host);
  if (running) {
    const cfg = buildPineModelsConfig(
      running.onDemand && running.availableModels && running.availableModels.length > 0
        ? {
            host: running.host,
            port: running.port,
            models: running.availableModels.map((m) => ({ id: m.id, contextWindow: m.context })),
          }
        : {
            host: running.host,
            port: running.port,
            modelId: running.modelId,
            contextWindow: running.context ?? opts.context ?? 32768,
          },
    );
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  const paths = resolvePingPaths(opts.home);
  const hardware = await probeHardware(paths.home);
  if (opts.onDemand) {
    const families = listFittingFamilies(hardware, opts.engine ?? "auto");
    const cfg = buildPineModelsConfig({
      host: opts.host,
      port: opts.port,
      models: families.map((f) => ({
        id: f.family.defaultModelId,
        contextWindow: opts.context ?? f.recommendedVariant.defaultContext,
      })),
    });
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  const sel = resolveEffectiveSelection(opts, paths);
  const plan = selectPlan({
    hardware,
    model: sel.model,
    variant: sel.variant,
    engine: sel.engine,
    tier: sel.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });
  const modelId = opts.modelId ?? getModelFamily(plan.family).defaultModelId;
  const cfg = buildPineModelsConfig({
    host: opts.host,
    port: opts.port,
    modelId,
    contextWindow: plan.context,
  });
  console.log(JSON.stringify(cfg, null, 2));
}

function cmdLogs(opts: ServeOptions, lines: number): void {
  const entries = readLogs(opts.home, lines);
  if (entries.length === 0) {
    console.log("(no logs yet)");
    return;
  }
  console.log(entries.join("\n"));
}

async function cmdRm(opts: ServeOptions, all: boolean, cacheOnly: boolean): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  if (cacheOnly) {
    let removed = false;
    if (fs.existsSync(paths.cacheDir)) {
      fs.rmSync(paths.cacheDir, { recursive: true, force: true });
      removed = true;
    }
    const parts = removePartFiles(paths.modelsDir);
    if (removed || parts > 0) {
      console.log(`cleaned temp cache (${parts} partial .part file${parts === 1 ? "" : "s"} removed)`);
    } else {
      console.log("cache is already clean");
    }
    return;
  }

  const running = await queryRunningDaemon(opts.home, opts.port, opts.host);
  if (running) {
    await stopDaemon(opts.home, opts.port);
  }
  if (all) {
    if (fs.existsSync(paths.home)) {
      fs.rmSync(paths.home, { recursive: true, force: true });
      console.log(`removed ${paths.home}`);
    } else {
      console.log(`nothing to remove at ${paths.home}`);
    }
    return;
  }

  let removedAny = false;
  for (const dir of [paths.modelsDir, paths.cacheDir]) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`removed ${dir}`);
      removedAny = true;
    }
  }
  if (!removedAny) {
    console.log(`nothing to remove in ${paths.home}`);
  }
}

async function main(): Promise<void> {
  const parsed = parseCommonOptions(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }
  if (parsed.version) {
    console.log(PACKAGE_VERSION);
    return;
  }

  switch (parsed.command) {
    case "serve":
      await cmdServe(parsed.serveOpts);
      break;
    case "setup":
      await cmdSetup(parsed.serveOpts);
      break;
    case "start":
      await cmdStart(parsed.serveOpts, parsed.wait);
      break;
    case "stop":
      await cmdStop(parsed.serveOpts);
      break;
    case "status":
      await cmdStatus(parsed.serveOpts);
      break;
    case "doctor":
      await cmdDoctor(parsed.serveOpts);
      break;
    case "pull":
      await cmdPull(parsed.serveOpts);
      break;
    case "models":
      await cmdModels(parsed.serveOpts);
      break;
    case "pine-config":
    case "config":
      await cmdPineConfig(parsed.serveOpts);
      break;
    case "logs":
      cmdLogs(parsed.serveOpts, parsed.lines);
      break;
    case "rm":
      await cmdRm(parsed.serveOpts, parsed.all, parsed.cache);
      break;
    default:
      throw new Error(`Unknown command "${parsed.command}". Run "pingd --help" for usage.`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
