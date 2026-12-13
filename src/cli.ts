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
import { pullHfModel } from "./download.js";
import { ensureLamqRuntime } from "./engine-lamq.js";
import { ensureLlamaRuntime } from "./engine-llama.js";
import { probeHardware } from "./hardware.js";
import {
  getModelDiskState,
  listInstalledModels,
  pruneUnusedDrafters,
  removeModelFiles,
} from "./installed.js";
import {
  acquireMacosMemoryGuard,
  computeWiredLimitMb,
  MACOS_WIRED_LIMIT_KEY,
  type MacosMemoryGuard,
  startDaemonMacosMemoryWatchdog,
  supportsMacosWiredLimit,
  withMacosMemoryLimit,
} from "./memory-limit.js";
import {
  connectHostForBind,
  ensureDir,
  ensureSavedBindConfig,
  type PingPaths,
  readSavedConfig,
  resolveBindConfig,
  resolveModelDir,
  resolveModelSpecDir,
  resolvePingPaths,
  writeSavedConfig,
} from "./paths.js";
import { buildPineModelsConfig } from "./pine-config.js";
import { runInteractiveSetup } from "./prompt.js";
import { clearPidState, PingServer, writePidState } from "./server.js";
import { ensureModelsForStart, type SetupRunOutcome } from "./startup.js";
import { formatBytes, formatDurationMs, renderPlainProgress, TerminalUI } from "./ui.js";
import { upgradePing } from "./upgrade.js";
import {
  DEFAULT_HOST,
  DEFAULT_IDLE_TIMEOUT_MIN,
  DEFAULT_PORT,
  type EnginePreference,
  type HardwareProfile,
  type ModelFamilyPreference,
  type ModelSpec,
  PACKAGE_VERSION,
  type PingStatus,
  type RouterMode,
  type ServeOptions,
  type TierPreference,
  type TransferProgress,
} from "./types.js";

function rotateLogIfLarge(logFile: string, maxBytes = 10 * 1024 * 1024): void {
  try {
    const stat = fs.statSync(logFile);
    if (stat.size > maxBytes) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
  } catch {}
}

function removePartFiles(dir: string): number {
  let removed = 0;
  if (!fs.existsSync(dir)) return 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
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

function printHelp(): void {
  console.log(`ping v${PACKAGE_VERSION} — lightweight on-demand local AI scheduler for Pine & OpenAI clients

Usage:
  pingd [command] [options]

Commands:
  serve         Start the idle scheduler in the foreground (default; runs setup on first start)
  setup         Select models to install or remove (runs automatically on first start)
  endpoints     Print Pine-compatible models.json for all installed models
  start         Start the idle scheduler as a background daemon (runs setup on first start)
  stop          Stop the background daemon
  status        Show live scheduler status and recent connections
  models        List models/variants that fit this machine and install status
  pull          Download a single model/variant non-interactively
  rm            Remove a model (-m/--variant), temp cache (--cache), or everything (--all)
  upgrade       Update pingd to the latest GitHub release (reuses bundled Node)
  doctor        Inspect hardware, disk space, and installed models
  logs          Show recent daemon logs

Options:
  --idle-timeout <min>    Unload active model after N idle minutes (default: ${DEFAULT_IDLE_TIMEOUT_MIN}, 0 = keep loaded)
  -m, --model <id>        Model for pull/rm: auto | inkling-2-mini (inkling) | qwen4-35b-a3b (qwen4)
  --variant <name>        Variant for pull/rm, e.g. 11.8gb, 8.9gb, 5.4gb
  --engine <kind>         auto | lamq | llama (default: auto)
  --tier <size>           auto | tiny | small | medium | large (for pull)
  --router-mode <mode>    stock | balanced | fast (LAMQ split models)
  --context <tokens>      Context window size override
  --home <dir>            Data directory (default: ~/.ping or %LOCALAPPDATA%\\ping)
  --wait                  Wait until ready (for 'start')
  --offline               Refuse network downloads
  --json                  Emit machine-readable JSON / NDJSON output
  -q, --quiet             Suppress interactive progress output
  -n, --lines <n>         Number of log lines for 'logs' (default: 60)
  --all                   Remove inference runtimes + cache + models (for 'rm')
  --cache                 Remove only temp archives and partial .part files (for 'rm')
  --force                 Reinstall even if already on the latest version (for 'upgrade')
  -h, --help              Show help
  -v, --version           Show version

Config:
  Bind address ("host") and "port" are read from ~/.ping/config.json
  (%LOCALAPPDATA%\\ping\\config.json on Windows; defaults: ${DEFAULT_HOST}:${DEFAULT_PORT}).

Examples:
  pingd                                      Start the scheduler (runs setup on first start)
  pingd setup                                Add or remove models, or adjust the macOS GPU limit
  pingd --idle-timeout 10                    Unload active model after 10 min idle
  pingd endpoints                            Print Pine models.json for installed models
  pingd pull -m qwen4 --variant 11.8gb       Download a specific variant non-interactively
  pingd rm -m inkling --variant 5.4gb        Remove a specific installed variant
  pingd upgrade                              Update pingd to the latest release`);
}

function parseCommonOptions(rawArgs: string[]) {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      variant: { type: "string" },
      engine: { type: "string" },
      tier: { type: "string" },
      tiny: { type: "boolean" },
      "router-mode": { type: "string" },
      context: { type: "string" },
      "idle-timeout": { type: "string" },
      home: { type: "string" },
      wait: { type: "boolean" },
      offline: { type: "boolean" },
      json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      lines: { type: "string", short: "n" },
      all: { type: "boolean" },
      cache: { type: "boolean" },
      force: { type: "boolean" },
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
    model,
    variant: values.variant,
    engine,
    tier,
    routerMode,
    context: parseIntOpt(values.context, "context"),
    idleTimeoutMin: parseIntOpt(values["idle-timeout"], "idle-timeout"),
    json: Boolean(values.json),
    quiet: Boolean(values.quiet),
    offline: Boolean(values.offline),
  };

  return {
    command: positionals[0] ?? "serve",
    targetArg: positionals[1],
    serveOpts,
    wait: Boolean(values.wait),
    lines: parseIntOpt(values.lines, "lines") ?? 60,
    all: Boolean(values.all),
    cache: Boolean(values.cache),
    force: Boolean(values.force),
    help: Boolean(values.help),
    version: Boolean(values.version),
  };
}

async function downloadModelWithRuntime(opts: {
  paths: PingPaths;
  hardware: HardwareProfile;
  model: ModelSpec;
  enginePref: EnginePreference;
  ensureRuntime: boolean;
  ui: TerminalUI | null;
  json: boolean;
}): Promise<{ totalBytes: number; destDir: string; drafterDir?: string }> {
  const { paths, hardware, model, enginePref, ui, json } = opts;
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const modelId = getModelFamily(model.family).defaultModelId;

  const emit = (progress: TransferProgress) => {
    if (json) {
      process.stdout.write(`${JSON.stringify({ event: "progress", model: modelId, variant: model.variant, progress })}\n`);
      return;
    }
    ui?.updatePull({
      version: PACKAGE_VERSION,
      label: model.label,
      engine,
      device,
      repo: model.repo,
      modelId,
      progress,
    });
  };

  if (opts.ensureRuntime) {
    if (engine === "lamq") {
      await ensureLamqRuntime({
        paths,
        device: device === "cuda" ? "cuda" : "mlx",
        onProgress: emit,
      });
    } else {
      await ensureLlamaRuntime({
        paths,
        hardware,
        device,
        onProgress: emit,
      });
    }
  }

  const modelDir = resolveModelSpecDir(paths, model);
  const result = await pullHfModel({
    repo: model.repo,
    subpath: model.subpath,
    includeFiles: model.includeFiles,
    renameSuffix: model.renameSuffix,
    destDir: modelDir,
    onProgress: emit,
  });

  let drafterBytes = 0;
  let drafterDir: string | undefined;
  if (model.drafterRepo) {
    drafterDir = resolveModelDir(paths, model.drafterRepo);
    const drafterResult = await pullHfModel({
      repo: model.drafterRepo,
      includeFiles: model.drafterFiles,
      destDir: drafterDir,
      onProgress: emit,
    });
    drafterBytes = drafterResult.totalBytes;
  }

  return { totalBytes: result.totalBytes + drafterBytes, destDir: result.destDir, drafterDir };
}

async function ensureModelsReady(opts: ServeOptions): Promise<boolean> {
  const result = await ensureModelsForStart(opts, {
    runFirstStartSetup: (setupOpts) => cmdSetup(setupOpts, { startAfter: true }),
  });
  if (result.action === "start") return true;

  if (result.error) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: result.error }));
    } else {
      console.error(result.error);
    }
  }
  if (result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
  return false;
}

async function cmdSetup(
  opts: ServeOptions,
  options: { startAfter?: boolean } = {},
): Promise<SetupRunOutcome> {
  const startAfter = Boolean(options.startAfter);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "pingd setup requires an interactive terminal. Use `pingd pull -m <model> --variant <name>` or `pingd rm` instead.",
    );
  }

  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);
  ensureDir(paths.modelsDir);
  ensureDir(paths.cacheDir);

  const hardware = await probeHardware(paths.home);
  const saved = readSavedConfig(paths);
  const enginePref: EnginePreference =
    opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");

  const commit = await runInteractiveSetup({
    hardware,
    paths,
    enginePref,
    savedOsReserveGb: saved?.macosOsReserveGb,
  });
  if (!commit) {
    console.log("Setup cancelled.");
    return "cancelled";
  }

  if (opts.offline && commit.toInstall.length > 0) {
    throw new Error("Cannot download models while --offline is set.");
  }

  const effectiveHardware = withMacosMemoryLimit(hardware, {
    osReserveGb: commit.macosOsReserveGb,
  });

  // 1. Remove unchecked installed or partially downloaded models.
  const removedLabels: string[] = [];
  for (const m of commit.toRemove) {
    if (removeModelFiles(paths, m)) {
      removedLabels.push(`${m.family} (${m.variant})`);
    }
  }
  if (removedLabels.length > 0) {
    pruneUnusedDrafters(paths);
    console.log(`Removed: ${removedLabels.join(", ")}`);
  }

  // 2. Download newly checked models (bootstrapping runtime once).
  if (commit.toInstall.length > 0) {
    const ui = !opts.json && !opts.quiet ? new TerminalUI(process.stdout) : null;
    ui?.start();
    try {
      for (let i = 0; i < commit.toInstall.length; i++) {
        const m = commit.toInstall[i]!;
        await downloadModelWithRuntime({
          paths,
          hardware: effectiveHardware,
          model: m,
          enginePref,
          ensureRuntime: i === 0,
          ui,
          json: Boolean(opts.json),
        });
      }
      const last = commit.toInstall[commit.toInstall.length - 1]!;
      const { engine, device } = resolveEngineAndDevice(effectiveHardware, enginePref);
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: `Downloaded ${commit.toInstall.length} ${commit.toInstall.length === 1 ? "model" : "models"}`,
        engine,
        device,
        repo: last.repo,
        modelId: getModelFamily(last.family).defaultModelId,
        progress: {
          phase: "downloading",
          label: "done",
          bytesDone: 1,
          bytesTotal: 1,
          filesDone: commit.toInstall.length,
          filesTotal: commit.toInstall.length,
          speedBps: 0,
          etaSec: 0,
          percent: 100,
        },
        done: true,
      });
    } finally {
      ui?.finish();
    }
  }

  // 3. Persist updated model list + bind settings + macOS memory preference to ~/.ping/config.json.
  writeSavedConfig(paths, {
    host: saved?.host ?? DEFAULT_HOST,
    port: saved?.port ?? DEFAULT_PORT,
    models: commit.selected.map((m) => ({ family: m.family, variant: m.variant })),
    engine: opts.engine && opts.engine !== "auto" ? opts.engine : saved?.engine,
    idleTimeoutMin: opts.idleTimeoutMin ?? saved?.idleTimeoutMin,
    macosOsReserveGb: commit.macosOsReserveGb,
    savedAt: new Date().toISOString(),
  });

  if (effectiveHardware.macosMemory?.customLimitActive) {
    const mem = effectiveHardware.macosMemory;
    const timingNote = startAfter
      ? "applying now and restoring automatically on exit"
      : "applied on `pingd` startup and restored automatically on exit";
    console.log(
      `macOS GPU limit configured: ${mem.gpuLimitGb} GB for ping · ${mem.osReserveGb} GB for macOS & apps (${MACOS_WIRED_LIMIT_KEY}=${mem.wiredLimitMb}; ${timingNote}).`,
    );
  }

  if (commit.selected.length === 0) {
    console.log("No models installed. Run `pingd` or `pingd setup` whenever you want to add one.");
    return "empty";
  }

  if (startAfter) {
    console.log("");
  } else {
    console.log("Ready. Run `pingd` to start the scheduler, and `pingd endpoints` for the JSON config.");
  }
  return "ready";
}

async function cmdServe(opts: ServeOptions): Promise<void> {
  if (!(await ensureModelsReady(opts))) return;

  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);
  ensureSavedBindConfig(paths);
  rotateLogIfLarge(paths.logFile);

  const logStream = fs.createWriteStream(paths.logFile, { flags: "a" });
  const writeLog = (line: string) => {
    logStream.write(`${new Date().toISOString()} ${line}\n`);
  };

  // On Apple Silicon, raise iogpu.wired_limit_mb before starting TerminalUI
  // using a crash-safe pipe-bound root guard that restores the default on exit/crash.
  let memoryGuard: MacosMemoryGuard | null = null;
  const saved = readSavedConfig(paths);
  if (!process.env.PING_MACOS_LIMIT_MANAGED && saved?.macosOsReserveGb !== undefined) {
    const hw = await probeHardware(paths.home);
    if (supportsMacosWiredLimit(hw)) {
      const guard = await acquireMacosMemoryGuard({
        totalRamGb: hw.totalRamGb,
        osReserveGb: saved.macosOsReserveGb,
        interactive: Boolean(process.stdin.isTTY && !opts.json && !opts.quiet),
      });
      if (guard.applied) {
        memoryGuard = guard;
        process.env.PING_MACOS_LIMIT_MANAGED = "1";
        writeLog(
          `macOS GPU memory limit raised to ${guard.gpuLimitGb} GB (${guard.osReserveGb} GB left for macOS & apps; restores to ${guard.restoreLimitMb} MB on exit)`,
        );
      } else if (guard.error) {
        writeLog(`macOS GPU memory limit skipped: ${guard.error}`);
        if (!opts.json && !opts.quiet) {
          console.error(
            `Note: could not raise macOS GPU memory limit (${guard.error}). Continuing with current system limit.`,
          );
        }
      }
    }
  }

  const ui = !opts.json && !opts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();

  const server = new PingServer(opts, {
    onLog: (line) => writeLog(line),
    onStatus: (status: PingStatus) => {
      if (opts.json) {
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
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    ui?.finish();
    await server.stop();
    if (memoryGuard) {
      await memoryGuard.release();
      memoryGuard = null;
    }
    clearPidState(paths.pidFile, paths.stateFile, process.pid);
    logStream.end();
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  process.on("uncaughtException", (err) => {
    writeLog(`uncaughtException: ${err.stack ?? err.message}`);
    void shutdown(1);
  });
  process.on("unhandledRejection", (reason) => {
    writeLog(`unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
    void shutdown(1);
  });

  await started.ready;
  if (server.getStatus().phase === "error") {
    await shutdown(1);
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
  if (!(await ensureModelsReady(opts))) return;

  const paths = resolvePingPaths(opts.home);
  const saved = readSavedConfig(paths);
  const hw = await probeHardware(paths.home);
  const manageMacosLimit = supportsMacosWiredLimit(hw) && saved?.macosOsReserveGb !== undefined;

  const { alreadyRunning, status, logFile } = await startBackgroundDaemon(
    opts,
    manageMacosLimit ? { PING_MACOS_LIMIT_MANAGED: "1" } : undefined,
  );

  if (!alreadyRunning && manageMacosLimit && saved?.macosOsReserveGb !== undefined) {
    const watchdog = await startDaemonMacosMemoryWatchdog({
      totalRamGb: hw.totalRamGb,
      osReserveGb: saved.macosOsReserveGb,
      daemonPid: status.pid,
      interactive: Boolean(process.stdin.isTTY && !opts.json && !opts.quiet),
    });
    if (!opts.json) {
      if (watchdog.applied) {
        console.log(
          `macOS GPU memory limit raised to ${watchdog.gpuLimitGb} GB (${watchdog.osReserveGb} GB left for macOS & apps; restores automatically when daemon stops or crashes).`,
        );
      } else if (watchdog.error) {
        console.error(
          `Note: could not raise macOS GPU memory limit (${watchdog.error}). Daemon continues with current system limit.`,
        );
      }
    }
  }

  if (opts.json && !wait) {
    console.log(JSON.stringify({ alreadyRunning, logFile, ...status }, null, 2));
    return;
  }
  if (!opts.json) {
    if (alreadyRunning) {
      console.log(`ping is already running on ${status.url}/v1 (pid ${status.pid}, phase: ${status.phase})`);
    } else {
      console.log(`ping started on ${status.url}/v1 (pid ${status.pid}, logs: ${logFile})`);
      console.log("Run `pingd endpoints` for the Pine models.json config.");
    }
  }
  if (wait && !status.ready) {
    await waitForDaemonReady(status.url, Boolean(opts.json));
  }
}

async function cmdStop(opts: ServeOptions): Promise<void> {
  const res = await stopDaemon(opts.home);
  if (opts.json) {
    console.log(JSON.stringify(res));
  } else if (res.stopped) {
    console.log(`ping stopped (pid ${res.pid})`);
  } else {
    console.log("ping is not running");
  }
}

async function cmdStatus(opts: ServeOptions): Promise<void> {
  const status = await queryRunningDaemon(opts.home);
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
  console.log(`status:    ${status.phase} (ready=${status.ready}, loaded=${status.loaded})`);
  console.log(`url:       ${status.url}/v1`);
  console.log(`unload:    ${status.idleTimeoutMin ? `${status.idleTimeoutMin}m idle` : "disabled"}`);
  console.log(
    `active:    ${status.loaded && status.label ? `${status.modelId} (${status.label})` : "none (idle)"}`,
  );
  if (status.availableModels && status.availableModels.length > 0) {
    console.log(
      `installed: ${status.availableModels.map((m) => `${m.id} [${m.variant}]${m.loaded ? " *" : ""}`).join(", ")}`,
    );
  }
  if (status.engine) console.log(`engine:    ${status.engine} (${status.device})`);
  console.log(`pid:       ${status.pid} (restarts: ${status.restarts})`);
  if (status.activity) {
    const a = status.activity;
    console.log(`clients:   ${a.active} active, ${a.queued} queued, ${a.total} total`);
    for (const r of a.recent.slice(0, 6)) {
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
      console.log(`           #${r.id} ${r.method} ${r.path}${tag}${modelTag}  ${r.client}  ${stateStr}`);
    }
  }
  if (status.progress) console.log(`progress:  ${renderPlainProgress(status.progress)}`);
  if (status.lastError) console.log(`error:     ${status.lastError}`);
}

async function cmdDoctor(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  const rawHardware = await probeHardware(paths.home);
  const saved = readSavedConfig(paths);
  const bind = resolveBindConfig(paths);
  const hardware =
    saved?.macosOsReserveGb !== undefined
      ? withMacosMemoryLimit(rawHardware, { osReserveGb: saved.macosOsReserveGb })
      : rawHardware;
  const enginePref: EnginePreference =
    opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");
  const { engine, device, reason } = resolveEngineAndDevice(hardware, enginePref);
  const installed = listInstalledModels(paths, hardware, enginePref, opts.context);
  const recPlan = selectPlan({ hardware, engine: enginePref });
  const running = await queryRunningDaemon(opts.home);

  const report = {
    version: PACKAGE_VERSION,
    home: paths.home,
    configFile: paths.configFile,
    bind,
    savedConfig: saved,
    hardware,
    activeKernelWiredLimitMb: rawHardware.macosMemory?.wiredLimitMb ?? null,
    engine,
    device,
    reason,
    recommended: { family: recPlan.family, variant: recPlan.variant, label: recPlan.model.label },
    installed: installed.map((m) => ({ id: m.id, family: m.family, variant: m.variant, dir: m.dir })),
    running: running ? { pid: running.pid, phase: running.phase, loaded: running.loaded, url: running.url } : null,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`ping doctor (v${PACKAGE_VERSION})`);
  console.log(`  os/arch:     ${hardware.platform}/${hardware.arch}`);
  console.log(`  cpu:         ${hardware.cpuModel} (${hardware.cpuCores} cores)`);
  console.log(`  ram:         ${hardware.totalRamGb} GB`);
  console.log(`  gpu:         ${hardware.gpu.name}${hardware.gpu.vramGb ? ` (${hardware.gpu.vramGb} GB)` : ""}`);
  if (supportsMacosWiredLimit(rawHardware)) {
    const liveMb = rawHardware.macosMemory?.wiredLimitMb ?? 0;
    const cfgReserve = saved?.macosOsReserveGb;
    const cfgDesc =
      cfgReserve !== undefined
        ? `${hardware.macosMemory?.gpuLimitGb} GB ping / ${cfgReserve} GB OS (${MACOS_WIRED_LIMIT_KEY}=${computeWiredLimitMb(rawHardware.totalRamGb, cfgReserve)}, applied on startup)`
        : "macOS default (~75% GPU cap)";
    console.log(`  gpu limit:   ${cfgDesc} [kernel now: ${liveMb === 0 ? "default" : `${liveMb} MB`}]`);
  }
  console.log(`  disk:        ${hardware.freeDiskGb} GB free at ${paths.home}`);
  console.log(`  bind:        ${bind.host}:${bind.port} (${paths.configFile})`);
  console.log(`  engine:      ${engine} (${device}) — ${reason}`);
  console.log(`  recommended: ${recPlan.model.label} [${recPlan.variant}]`);
  console.log(
    `  installed:   ${installed.length > 0 ? installed.map((m) => `${m.id} (${m.variant})`).join(", ") : "none (run `pingd setup`)"}`,
  );
  console.log(
    `  daemon:      ${running ? `running on ${running.url}/v1 (pid ${running.pid}, ${running.phase}, loaded=${running.loaded})` : "not running"}`,
  );
}

async function cmdPull(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);
  ensureDir(paths.modelsDir);
  ensureDir(paths.cacheDir);

  const rawHardware = await probeHardware(paths.home);
  const saved = readSavedConfig(paths);
  const hardware =
    saved?.macosOsReserveGb !== undefined
      ? withMacosMemoryLimit(rawHardware, { osReserveGb: saved.macosOsReserveGb })
      : rawHardware;
  const enginePref: EnginePreference =
    opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");

  const plan = selectPlan({
    hardware,
    model: opts.model,
    variant: opts.variant,
    engine: enginePref,
    tier: opts.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });

  const ui = !opts.json && !opts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();
  try {
    const res = await downloadModelWithRuntime({
      paths,
      hardware,
      model: plan.model,
      enginePref,
      ensureRuntime: true,
      ui,
      json: Boolean(opts.json),
    });

    // Update ~/.ping/config.json to include the pulled model.
    const existing = saved?.models ?? [];
    const key = `${plan.family}:${plan.variant}`;
    const nextModels = existing.some((m) => `${m.family}:${m.variant}` === key)
      ? existing
      : [...existing, { family: plan.family, variant: plan.variant }];
    writeSavedConfig(paths, {
      host: saved?.host ?? DEFAULT_HOST,
      port: saved?.port ?? DEFAULT_PORT,
      models: nextModels,
      engine: opts.engine && opts.engine !== "auto" ? opts.engine : saved?.engine,
      idleTimeoutMin: opts.idleTimeoutMin ?? saved?.idleTimeoutMin,
      macosOsReserveGb: saved?.macosOsReserveGb,
      savedAt: new Date().toISOString(),
    });

    if (opts.json) {
      console.log(
        JSON.stringify({
          ok: true,
          plan,
          destDir: res.destDir,
          drafterDir: res.drafterDir,
          totalBytes: res.totalBytes,
        }),
      );
    } else {
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: `${plan.model.label}${res.drafterDir ? " + drafter" : ""} (${formatBytes(res.totalBytes)})`,
        engine: plan.engine,
        device: plan.device,
        repo: plan.model.repo,
        modelId: getModelFamily(plan.family).defaultModelId,
        progress: {
          phase: "downloading",
          label: plan.model.repo,
          bytesDone: res.totalBytes,
          bytesTotal: res.totalBytes,
          filesDone: 1,
          filesTotal: 1,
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
  const rawHardware = await probeHardware(paths.home);
  const saved = readSavedConfig(paths);
  const hardware =
    saved?.macosOsReserveGb !== undefined
      ? withMacosMemoryLimit(rawHardware, { osReserveGb: saved.macosOsReserveGb })
      : rawHardware;
  const enginePref: EnginePreference =
    opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const families = listFittingFamilies(hardware, enginePref);

  if (opts.json) {
    const familyById = new Map(families.map((f) => [f.family.id, f]));
    const rows = MODEL_CATALOG.map((m) => {
      const dir = resolveModelSpecDir(paths, m);
      const fittingList = listFittingVariants(hardware, m.family, enginePref);
      const match = fittingList.find((v) => v.model.id === m.id);
      const fam = familyById.get(m.family);
      const diskState = getModelDiskState(paths, m);
      return {
        ...m,
        fits: Boolean(match),
        recommended: Boolean(match?.recommended),
        familyRecommended: Boolean(fam?.recommended),
        recommendationReason: fam?.recommendationReason,
        installed: diskState === "installed",
        partial: diskState === "partial",
        cached: diskState === "installed",
        dir,
      };
    });
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  const memNote = hardware.macosMemory?.customLimitActive
    ? `${hardware.totalRamGb} GB RAM · ${hardware.macosMemory.gpuLimitGb} GB ping / ${hardware.macosMemory.osReserveGb} GB OS`
    : `${hardware.totalRamGb} GB RAM`;
  console.log(`Available variants for ${hardware.gpu.name} (${memNote}, ${engine}/${device}):\n`);
  for (const f of families) {
    const recTag = f.recommended
      ? ` (recommended${f.recommendationReason ? ` — ${f.recommendationReason}` : ""})`
      : "";
    console.log(`${f.family.name}${recTag}  [${f.family.id}] — ${f.family.params}`);
    console.log(`  ${f.family.tagline}`);
    const variants = listFittingVariants(hardware, f.family.id, enginePref);
    for (const v of variants) {
      const m = v.model;
      const diskState = getModelDiskState(paths, m);
      const stateTag =
        diskState === "installed"
          ? " [installed]"
          : diskState === "partial"
            ? " [partial]"
            : "";
      const vRec = v.recommended ? " (recommended)" : "";
      const drafter = m.drafterDiskGb ? ` + ${Math.round(m.drafterDiskGb * 1000)} MB drafter` : "";
      console.log(
        `  - ${m.variant.padEnd(11)} ~${String(m.peakRamGb).padStart(4)} GB RAM  ~${m.diskGb.toFixed(1).padStart(4)} GB disk${drafter}${vRec}${stateTag}`,
      );
      console.log(`      ${m.speedNote} | ${m.reasoningNote}`);
    }
    console.log("");
  }
  const exampleFamily = families[0];
  const exampleCmd = exampleFamily
    ? `pingd pull -m ${exampleFamily.family.id === "inkling-2-mini" ? "inkling" : "qwen4"} --variant ${exampleFamily.recommendedVariant.variant}`
    : "pingd pull -m <model> --variant <name>";
  console.log("Run `pingd setup` to install or remove models interactively, or pull one directly:");
  console.log(`  ${exampleCmd}`);
}

async function cmdEndpoints(opts: ServeOptions): Promise<void> {
  const running = await queryRunningDaemon(opts.home);
  if (running && running.availableModels && running.availableModels.length > 0) {
    const cfg = buildPineModelsConfig({
      host: connectHostForBind(running.host),
      port: running.port,
      models: running.availableModels.map((m) => ({ id: m.id, contextWindow: m.context })),
    });
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }

  const paths = resolvePingPaths(opts.home);
  const bind = resolveBindConfig(paths);
  const hardware = await probeHardware(paths.home);
  const installed = listInstalledModels(paths, hardware, opts.engine ?? "auto", opts.context);
  if (installed.length === 0) {
    console.error("No models installed yet. Run `pingd setup` to install models first.");
    process.exitCode = 1;
    return;
  }

  const cfg = buildPineModelsConfig({
    host: connectHostForBind(bind.host),
    port: bind.port,
    models: installed.map((m) => ({ id: m.id, contextWindow: m.context })),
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

  // Targeted removal: `pingd rm -m <model> [--variant <name>]`
  const hasTarget = Boolean((opts.model && opts.model !== "auto") || (opts.variant && opts.variant !== "auto"));
  if (hasTarget && !all) {
    const hardware = await probeHardware(paths.home);
    const saved = readSavedConfig(paths);
    const enginePref: EnginePreference =
      opts.engine && opts.engine !== "auto" ? opts.engine : (saved?.engine ?? "auto");
    const { engine } = resolveEngineAndDevice(hardware, enginePref);

    const matches = MODEL_CATALOG.filter((m) => {
      if (m.engine !== engine) return false;
      if (opts.model && opts.model !== "auto" && m.family !== opts.model) return false;
      if (opts.variant && opts.variant !== "auto" && m.variant !== opts.variant.trim().toLowerCase()) return false;
      return getModelDiskState(paths, m) !== "none";
    });

    if (matches.length === 0) {
      console.log("no matching installed model found to remove");
      return;
    }

    const removedKeys = new Set<string>();
    for (const m of matches) {
      if (removeModelFiles(paths, m)) {
        removedKeys.add(`${m.family}:${m.variant}`);
        console.log(`removed ${m.family} (${m.variant})`);
      }
    }
    pruneUnusedDrafters(paths);

    if (saved) {
      writeSavedConfig(paths, {
        ...saved,
        models: saved.models.filter((e) => !removedKeys.has(`${e.family}:${e.variant}`)),
        savedAt: new Date().toISOString(),
      });
    }
    return;
  }

  const running = await queryRunningDaemon(opts.home);
  if (running) {
    await stopDaemon(opts.home);
  }
  if (all) {
    if (!fs.existsSync(paths.home)) {
      console.log(`nothing to remove at ${paths.home}`);
      return;
    }
    const hasManagedInstall = fs.existsSync(paths.appDir) || fs.existsSync(paths.nodeDir);
    if (!hasManagedInstall) {
      fs.rmSync(paths.home, { recursive: true, force: true });
      console.log(`removed ${paths.home}`);
      return;
    }

    const targets = [
      paths.modelsDir,
      paths.cacheDir,
      paths.uvDir,
      paths.lamqDir,
      paths.llamaDir,
      paths.configFile,
      paths.pidFile,
      paths.stateFile,
      paths.logFile,
      `${paths.logFile}.1`,
    ];
    let removedAnyData = false;
    for (const target of targets) {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removedAnyData = true;
      }
    }
    if (removedAnyData) {
      console.log(`removed models, cache, and inference runtimes in ${paths.home} (kept pingd install)`);
    } else {
      console.log(`no models, cache, or inference runtimes to remove in ${paths.home}`);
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
  const saved = readSavedConfig(paths);
  if (saved) {
    writeSavedConfig(paths, { ...saved, models: [], savedAt: new Date().toISOString() });
  }
  if (!removedAny) {
    console.log(`no cached models at ${paths.modelsDir}`);
  }
}

async function cmdUpgrade(opts: ServeOptions, tag: string | undefined, force: boolean): Promise<void> {
  if (opts.offline) {
    throw new Error("Cannot upgrade while --offline is set.");
  }
  const result = await upgradePing({
    home: opts.home,
    tag,
    force,
  });
  const running = await queryRunningDaemon(opts.home);

  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: true,
        ...result,
        daemonRunning: Boolean(running),
        daemonPid: running?.pid ?? null,
      }),
    );
    return;
  }

  if (!result.updated) {
    console.log(`ping is already up to date (v${result.currentVersion})`);
    return;
  }
  console.log(`upgraded ping v${result.currentVersion} -> v${result.nextVersion}`);
  if (running) {
    console.log(`daemon is still running (pid ${running.pid}) — run \`pingd stop && pingd start\` to load v${result.nextVersion}`);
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
    case "endpoints":
      await cmdEndpoints(parsed.serveOpts);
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
    case "logs":
      cmdLogs(parsed.serveOpts, parsed.lines);
      break;
    case "rm":
      await cmdRm(parsed.serveOpts, parsed.all, parsed.cache);
      break;
    case "upgrade":
      await cmdUpgrade(parsed.serveOpts, parsed.targetArg, parsed.force);
      break;
    default:
      throw new Error(`Unknown command "${parsed.command}". Run 'pingd --help' for usage.`);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`ping error: ${msg}`);
  process.exit(1);
});
