#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MODEL_CATALOG, selectPlan } from "./catalog.js";
import { queryRunningDaemon, readLogs, startBackgroundDaemon, stopDaemon } from "./daemon.js";
import { isModelCached, pullHfModel } from "./download.js";
import { ensureLamqRuntime } from "./engine-lamq.js";
import { ensureLlamaRuntime } from "./engine-llama.js";
import { probeHardware } from "./hardware.js";
import { ensureDir, resolveModelDir, resolvePingPaths } from "./paths.js";
import { buildPineModelsConfig } from "./pine-config.js";
import { clearPidState, PingServer, writePidState } from "./server.js";
import { formatBytes, renderPlainProgress, TerminalUI } from "./ui.js";
import {
  DEFAULT_HOST,
  DEFAULT_MODEL_ID,
  DEFAULT_PORT,
  type EnginePreference,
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

function printHelp(): void {
  console.log(`ping v${PACKAGE_VERSION} — minimal local Qwen4-35B-A3B daemon for Pine & OpenAI clients

Usage:
  pingd [command] [options]
  npx @pmndre/ping [command] [options]

Commands:
  serve         Run in the foreground (default when no command is given)
  start         Start as a detached background daemon
  stop          Stop the background daemon
  status        Show live daemon status
  doctor        Inspect hardware, disk space, and auto-selected engine/tier
  pull          Download runtime and model without starting the server
  models        List available Qwen4-35B-A3B tiers and local cache state
  pine-config   Print copy-pasteable Pine models.json snippet
  logs          Show recent daemon logs
  rm            Delete cached models (--all wipes the entire ping home)

Options:
  -p, --port <n>          Port to listen on (default: ${DEFAULT_PORT})
  --host <addr>           Bind address (default: ${DEFAULT_HOST})
  --engine <kind>         auto | lamq | llama (default: auto)
  --tier <size>           auto | tiny | small | medium | large (default: auto)
  --tiny                  Shorthand for --tier tiny (3.5 GB peak RAM on LAMQ)
  --router-mode <mode>    stock | balanced | fast (LAMQ split models)
  --context <tokens>      Context window size override
  --model-id <id>         Model id exposed on /v1/models (default: ${DEFAULT_MODEL_ID})
  --idle-timeout <min>    Unload backend after N idle minutes (0 = keep loaded)
  --home <dir>            Data directory (default: ~/.ping or %LOCALAPPDATA%\\ping)
  --wait                  Wait until ready (for 'start')
  --offline               Refuse network downloads; require cached files
  --json                  Emit machine-readable JSON / NDJSON status events
  -q, --quiet             Suppress interactive progress output
  -n, --lines <n>         Number of log lines for 'logs' (default: 60)
  --all                   Remove runtime + cache + models (for 'rm')
  --cache                 Remove only temp archives and partial .part files (for 'rm')
  -h, --help              Show help
  -v, --version           Show version`);
}

function parseCommonOptions(rawArgs: string[]) {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      port: { type: "string", short: "p" },
      host: { type: "string" },
      engine: { type: "string" },
      tier: { type: "string" },
      tiny: { type: "boolean" },
      "router-mode": { type: "string" },
      context: { type: "string" },
      "model-id": { type: "string" },
      "idle-timeout": { type: "string" },
      home: { type: "string" },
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
    engine,
    tier,
    routerMode,
    context: parseIntOpt(values.context, "context"),
    modelId: values["model-id"] ?? DEFAULT_MODEL_ID,
    idleTimeoutMin: parseIntOpt(values["idle-timeout"], "idle-timeout"),
    json: Boolean(values.json),
    quiet: Boolean(values.quiet),
    offline: Boolean(values.offline),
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

async function cmdServe(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);
  rotateLogIfLarge(paths.logFile);

  const ui = !opts.json && !opts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();

  const logStream = fs.createWriteStream(paths.logFile, { flags: "a" });
  const writeLog = (line: string) => {
    logStream.write(`${new Date().toISOString()} ${line}\n`);
  };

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
  const { alreadyRunning, status, logFile } = await startBackgroundDaemon(opts);
  if (opts.json && !wait) {
    console.log(JSON.stringify({ alreadyRunning, logFile, ...status }, null, 2));
    return;
  }
  if (!opts.json) {
    if (alreadyRunning) {
      console.log(`ping is already running on ${status.url}/v1 (pid ${status.pid}, phase: ${status.phase})`);
    } else {
      console.log(`ping started on ${status.url}/v1 (pid ${status.pid}, logs: ${logFile})`);
    }
  }
  if (wait && !status.ready) {
    await waitForDaemonReady(status.url, Boolean(opts.json));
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
  console.log(`status:   ${status.phase} (ready=${status.ready})`);
  console.log(`url:      ${status.url}/v1`);
  console.log(`model:    ${status.modelId}${status.label ? ` (${status.label})` : ""}`);
  if (status.engine) console.log(`engine:   ${status.engine} (${status.device})`);
  if (status.context) console.log(`context:  ${status.context}`);
  console.log(`pid:      ${status.pid} (restarts: ${status.restarts})`);
  if (status.progress) console.log(`progress: ${renderPlainProgress(status.progress)}`);
  if (status.lastError) console.log(`error:    ${status.lastError}`);
}

async function cmdDoctor(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  const hardware = await probeHardware(paths.home);
  const plan = selectPlan({
    hardware,
    engine: opts.engine,
    tier: opts.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });
  const modelDir = resolveModelDir(paths, plan.model.repo, plan.model.subpath);
  const cached = isModelCached(modelDir);
  const running = await queryRunningDaemon(opts.home, opts.port, opts.host);

  const report = {
    version: PACKAGE_VERSION,
    home: paths.home,
    hardware,
    plan,
    cached,
    modelDir,
    running: running ? { pid: running.pid, phase: running.phase, url: running.url } : null,
    diskWarning: hardware.freeDiskGb > 0 && hardware.freeDiskGb < plan.model.diskGb + 2 && !cached
      ? `Low disk space: ${hardware.freeDiskGb} GB free, need ~${(plan.model.diskGb + 2).toFixed(1)} GB`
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
  console.log(`  engine:    ${plan.engine} (${plan.device}) — ${plan.reason}`);
  console.log(`  model:     ${plan.model.label} [${plan.tier}]`);
  console.log(`  repo:      ${plan.model.repo}${plan.model.subpath ? `/${plan.model.subpath}` : ""}`);
  console.log(`  footprint: ~${plan.model.peakRamGb} GB peak RAM, ~${plan.model.diskGb} GB disk (cached: ${cached ? "yes" : "no"})`);
  console.log(`  daemon:    ${running ? `running on ${running.url}/v1 (pid ${running.pid}, ${running.phase})` : "not running"}`);
  if (report.diskWarning) {
    console.log(`  warning:   ${report.diskWarning}`);
  }
}

async function cmdPull(opts: ServeOptions): Promise<void> {
  const paths = resolvePingPaths(opts.home);
  ensureDir(paths.home);
  ensureDir(paths.modelsDir);
  ensureDir(paths.cacheDir);

  const hardware = await probeHardware(paths.home);
  const plan = selectPlan({
    hardware,
    engine: opts.engine,
    tier: opts.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });

  const ui = !opts.json && !opts.quiet ? new TerminalUI(process.stdout) : null;
  ui?.start();

  const emit = (p: TransferProgress) => {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(p)}\n`);
    } else {
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: plan.model.label,
        engine: plan.engine,
        device: plan.device,
        repo: plan.model.repo,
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

    const modelDir = resolveModelDir(paths, plan.model.repo, plan.model.subpath);
    const result = await pullHfModel({
      repo: plan.model.repo,
      subpath: plan.model.subpath,
      destDir: modelDir,
      onProgress: emit,
    });

    if (opts.json) {
      console.log(JSON.stringify({ ok: true, plan, destDir: result.destDir, totalBytes: result.totalBytes }));
    } else {
      ui?.updatePull({
        version: PACKAGE_VERSION,
        label: `${plan.model.label} (${formatBytes(result.totalBytes)})`,
        engine: plan.engine,
        device: plan.device,
        repo: plan.model.repo,
        progress: {
          phase: "downloading",
          label: plan.model.repo,
          bytesDone: result.totalBytes,
          bytesTotal: result.totalBytes,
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

function cmdModels(opts: ServeOptions): void {
  const paths = resolvePingPaths(opts.home);
  const rows = MODEL_CATALOG.map((m) => {
    const dir = resolveModelDir(paths, m.repo, m.subpath);
    return { ...m, cached: isModelCached(dir), dir };
  });

  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  for (const r of rows) {
    const mark = r.cached ? "[cached]" : "[remote]";
    console.log(
      `${mark} ${r.engine.padEnd(5)} ${r.tier.padEnd(6)} ~${String(r.peakRamGb).padStart(4)} GB RAM  ~${r.diskGb.toFixed(1).padStart(4)} GB disk  ${r.label}`,
    );
  }
}

async function cmdPineConfig(opts: ServeOptions): Promise<void> {
  const running = await queryRunningDaemon(opts.home, opts.port, opts.host);
  if (running) {
    const cfg = buildPineModelsConfig({
      host: running.host,
      port: running.port,
      modelId: running.modelId,
      contextWindow: running.context ?? opts.context ?? 32768,
    });
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  const paths = resolvePingPaths(opts.home);
  const hardware = await probeHardware(paths.home);
  const plan = selectPlan({
    hardware,
    engine: opts.engine,
    tier: opts.tier,
    context: opts.context,
    routerMode: opts.routerMode,
  });
  const cfg = buildPineModelsConfig({
    host: opts.host,
    port: opts.port,
    modelId: opts.modelId,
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
      cmdModels(parsed.serveOpts);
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
