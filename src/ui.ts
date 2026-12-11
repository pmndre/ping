import { buildPineModelsConfig } from "./pine-config.js";
import type { DaemonPhase, PingStatus, TrackedRequest, TransferProgress } from "./types.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const PHASE_ORDER: Record<DaemonPhase, number> = {
  starting: 0,
  probing: 0,
  bootstrapping: 1,
  downloading: 2,
  loading: 3,
  ready: 4,
  idle: 4,
  restarting: 3,
  error: -1,
  stopping: -1,
};

function useColor(stream: NodeJS.WriteStream): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY);
}

function ansi(enabled: boolean) {
  const wrap = (open: string, close = "\x1b[0m") =>
    enabled ? (s: string) => `${open}${s}${close}` : (s: string) => s;
  return {
    bold: wrap("\x1b[1m"),
    dim: wrap("\x1b[2m"),
    cyan: wrap("\x1b[36m"),
    green: wrap("\x1b[32m"),
    yellow: wrap("\x1b[33m"),
    red: wrap("\x1b[31m"),
    gray: wrap("\x1b[90m"),
    white: wrap("\x1b[97m"),
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** idx;
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return "--";
  if (sec < 60) return `${sec}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/**
 * Clip a string containing ANSI SGR sequences to at most `maxCols` visible
 * characters so a line can never soft-wrap in the terminal.
 */
export function clipAnsi(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (stripAnsi(text).length <= maxCols) return text;

  const limit = maxCols > 1 ? maxCols - 1 : maxCols;
  let visible = 0;
  let out = "";
  let i = 0;
  let sawAnsi = false;

  while (i < text.length && visible < limit) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const end = text.indexOf("m", i + 2);
      if (end !== -1) {
        out += text.slice(i, end + 1);
        sawAnsi = true;
        i = end + 1;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    out += ch;
    visible += 1;
    i += ch.length;
  }

  if (maxCols > 1) out += "…";
  if (sawAnsi) out += "\x1b[0m";
  return out;
}

function isAnimatedPhase(phase: DaemonPhase): boolean {
  return (
    phase === "starting" ||
    phase === "probing" ||
    phase === "bootstrapping" ||
    phase === "downloading" ||
    phase === "loading" ||
    phase === "restarting"
  );
}

function isAnimatedStatus(status: PingStatus): boolean {
  if (isAnimatedPhase(status.phase)) return true;
  if (status.activity && (status.activity.active > 0 || status.activity.queued > 0)) return true;
  return false;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function truncateMiddle(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= 5) return text.slice(0, maxLen);
  const head = Math.ceil((maxLen - 1) / 2);
  const tail = Math.floor((maxLen - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function renderBar(percent: number, width: number, colored: boolean): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const fullPart = filled > 0 ? "━".repeat(Math.max(0, filled - (empty > 0 ? 1 : 0))) : "";
  const tip = filled > 0 && empty > 0 ? "╸" : "";
  const rest = "─".repeat(empty);
  if (!colored) return `[${"#".repeat(filled)}${"-".repeat(empty)}]`;
  return `\x1b[36m${fullPart}${tip}\x1b[90m${rest}\x1b[0m`;
}

export function renderPlainProgress(p: TransferProgress): string {
  const pct = `${p.percent.toFixed(1)}%`;
  if (p.bytesTotal > 0) {
    const speed = p.speedBps > 0 ? ` · ${formatBytes(p.speedBps)}/s` : "";
    const eta = p.etaSec ? ` · ETA ${formatEta(p.etaSec)}` : "";
    return `[${p.phase}] ${pct} (${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)})${speed}${eta} [${p.filesDone}/${p.filesTotal}]`;
  }
  return `[${p.phase}] ${p.label} (${pct})`;
}

/**
 * Flicker-free multi-line terminal progress UI for `pingd serve`, `pingd pull`,
 * and `pingd start --wait`. Falls back automatically to clean line logs when
 * stdout is not a TTY.
 */
export class TerminalUI {
  private readonly stream: NodeJS.WriteStream;
  private readonly isTty: boolean;
  private readonly colored: boolean;
  private renderedLines = 0;
  private frame = 0;
  private timer: NodeJS.Timeout | null = null;
  private lastStatus: PingStatus | null = null;
  private lastPlainLine = "";
  private closed = false;

  constructor(stream: NodeJS.WriteStream = process.stdout) {
    this.stream = stream;
    this.isTty = Boolean(stream.isTTY);
    this.colored = useColor(stream);
  }

  start(): void {
    if (!this.isTty || this.timer || this.closed) return;
    this.stream.write("\x1b[?25l"); // hide cursor
    this.startTimer();
  }

  private startTimer(): void {
    if (!this.isTty || this.timer || this.closed) return;
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER.length;
      if (this.lastStatus && !this.closed) {
        if (!isAnimatedStatus(this.lastStatus)) {
          this.stopTimer();
          return;
        }
        this.renderTty(this.lastStatus);
      }
    }, 90);
    this.timer.unref();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  update(status: PingStatus): void {
    this.lastStatus = status;
    if (this.isTty) {
      if (!this.closed) {
        if (isAnimatedStatus(status)) {
          if (!this.timer) this.start();
        } else {
          this.stopTimer();
        }
      }
      this.renderTty(status);
      return;
    }

    // Non-TTY clean single-line output.
    const latest = status.activity?.recent[0];
    const line = status.progress
      ? renderPlainProgress(status.progress)
      : latest && status.phase === "ready"
        ? `[req #${latest.id}] ${latest.method} ${latest.path} (${latest.client}) -> ${latest.state}${latest.statusCode ? ` ${latest.statusCode}` : ""}${latest.durationMs !== undefined ? ` (${formatDurationMs(latest.durationMs)})` : ""}`
        : status.phase === "ready"
          ? `ping ready on ${status.url}/v1 (${status.modelId} · ${status.engine}/${status.device} · ${status.label})`
          : status.phase === "error"
            ? `ping error: ${status.lastError ?? "unknown"}`
            : `[${status.phase}] ${status.label ?? status.url}`;
    if (line !== this.lastPlainLine) {
      this.lastPlainLine = line;
      this.stream.write(`${line}\n`);
    }
  }

  /** Render standalone transfer progress (used by `pingd pull`). */
  updatePull(opts: {
    version: string;
    label: string;
    engine: string;
    device: string;
    repo: string;
    modelId?: string;
    progress: TransferProgress;
    done?: boolean;
  }): void {
    const fakeStatus: PingStatus = {
      ok: true,
      ready: Boolean(opts.done),
      phase: opts.done ? "ready" : opts.progress.phase,
      version: opts.version,
      pid: process.pid,
      host: "127.0.0.1",
      port: 7464,
      url: "local cache",
      modelId: opts.modelId ?? "inkling-2-mini",
      engine: opts.engine as PingStatus["engine"],
      device: opts.device as PingStatus["device"],
      repo: opts.repo,
      label: opts.label,
      startedAt: new Date().toISOString(),
      restarts: 0,
      progress: opts.done ? undefined : opts.progress,
    };
    this.update(fakeStatus);
  }

  private renderTty(status: PingStatus): void {
    const c = ansi(this.colored);
    // Keep strictly below terminal width (-1 avoids right-margin pending wrap).
    const maxCols = Math.max(24, (this.stream.columns || 80) - 1);
    const contentCols = Math.min(96, maxCols);
    const spin = c.cyan(SPINNER[this.frame]!);
    const phaseIdx = PHASE_ORDER[status.phase] ?? 0;

    const lines: string[] = [];

    // Header
    const dot = status.phase === "ready"
      ? c.green("●")
      : status.phase === "error"
        ? c.red("●")
        : status.phase === "idle"
          ? c.yellow("●")
          : spin;
    const tag = status.engine ? c.dim(`  ${status.engine}/${status.device}`) : "";
    lines.push(`${dot} ${c.bold("ping")} ${c.dim(`v${status.version}`)}${tag}`);

    // Steps
    const stepIcon = (idx: number) => {
      if (status.phase === "error" && idx === Math.max(0, phaseIdx)) return c.red("✖");
      if (phaseIdx > idx) return c.green("✓");
      if (phaseIdx === idx) return spin;
      return c.gray("○");
    };

    const fieldWidth = Math.max(12, contentCols - 16);
    const hwText = status.hardware
      ? `${status.hardware.gpu.name} · ${status.hardware.totalRamGb} GB RAM · ${status.hardware.freeDiskGb} GB free`
      : "inspecting system...";
    const rtText = status.engine
      ? status.engine === "lamq"
        ? `LookAtMyQuant (${status.device})`
        : `llama.cpp (${status.device})`
      : status.onDemand
        ? "on-demand (auto)"
        : "selecting runtime...";
    const modelText = status.label
      ? `${status.label}${status.drafter ? " + drafter" : ""}${status.peakRamGb ? ` (~${status.peakRamGb} GB RAM)` : ""}${status.phase === "idle" ? " [unloaded]" : ""}`
      : status.onDemand
        ? "none loaded (loads on first request)"
        : "selecting model...";
    const idleNote = status.idleTimeoutMin ? ` · idle unload: ${status.idleTimeoutMin}m` : "";
    const serveText = status.phase === "ready"
      ? `${c.green(`${status.url}/v1`)}  ${c.dim(`model: ${status.modelId}${idleNote}`)}`
      : status.phase === "idle"
        ? `${c.yellow(`${status.url}/v1`)}  ${c.dim(status.onDemand ? `on-demand standby${idleNote}` : "idle standby (wakes on request)")}`
        : status.phase === "loading"
          ? `loading ${status.modelId} on ${status.url}...`
          : status.phase === "restarting"
            ? c.yellow(`restarting backend (#${status.restarts})...`)
            : c.dim(`${status.url}/v1`);

    lines.push(`  ${stepIcon(0)} ${c.dim("Hardware")}  ${truncateMiddle(hwText, fieldWidth)}`);
    lines.push(`  ${stepIcon(1)} ${c.dim("Runtime ")}  ${truncateMiddle(rtText, fieldWidth)}`);
    lines.push(`  ${stepIcon(2)} ${c.dim("Model   ")}  ${truncateMiddle(modelText, fieldWidth)}`);
    lines.push(`  ${stepIcon(3)} ${c.dim("Server  ")}  ${serveText}`);

    // Live progress bar when bootstrapping or downloading
    if (status.progress) {
      const p = status.progress;
      const pctStr = `${p.percent.toFixed(1).padStart(5)}%`;
      const pct = c.bold(pctStr);
      lines.push("");

      if (p.bytesTotal > 0) {
        const stats = [
          `${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)}`,
          p.speedBps > 0 ? `${formatBytes(p.speedBps)}/s` : null,
          p.etaSec ? `ETA ${formatEta(p.etaSec)}` : null,
          `${p.filesDone}/${p.filesTotal} files`,
        ].filter(Boolean).join(" · ");

        // Fit bar + pct + stats onto a single row without wrapping.
        const fixedOverhead = 2 + 1 + pctStr.length + 2; // "  " + " " + pct + "  "
        const barWidth = Math.max(10, Math.min(36, maxCols - fixedOverhead - stats.length));
        const bar = renderBar(p.percent, barWidth, this.colored);
        if (fixedOverhead + barWidth + stats.length <= maxCols) {
          lines.push(`  ${bar} ${pct}  ${c.cyan(stats)}`);
        } else {
          // Very narrow terminal: put bar+pct on one line and stats on the next.
          const narrowBar = renderBar(p.percent, Math.max(10, Math.min(36, maxCols - 10)), this.colored);
          lines.push(`  ${narrowBar} ${pct}`);
          lines.push(`  ${c.cyan(stats)}`);
        }
        if (p.currentFile) {
          lines.push(`  ${c.dim("↳")} ${c.dim(truncateMiddle(p.currentFile, Math.max(12, maxCols - 6)))}`);
        }
      } else {
        const barWidth = Math.max(10, Math.min(32, maxCols - 34));
        const bar = renderBar(p.percent, barWidth, this.colored);
        const labelMax = Math.max(10, maxCols - barWidth - pctStr.length - 6);
        lines.push(`  ${bar} ${pct}  ${c.cyan(truncateMiddle(p.label, labelMax))}`);
      }
    } else if (status.phase === "error" && status.lastError) {
      lines.push("");
      lines.push(`  ${c.red("Error:")} ${status.lastError.split("\n")[0]}`);
    } else if (status.phase === "ready" || status.phase === "idle") {
      const act = status.activity;
      const hasTraffic = Boolean(act && (act.total > 0 || act.recent.length > 0));
      const summaryParts: string[] = [];
      if (act && act.active > 0) summaryParts.push(c.cyan(`${act.active} active`));
      if (act && act.queued > 0) summaryParts.push(c.yellow(`${act.queued} queued`));
      if (summaryParts.length === 0) summaryParts.push(c.dim("idle"));
      if (act) summaryParts.push(c.dim(`${act.total} ${act.total === 1 ? "request" : "requests"}`));

      lines.push("");
      lines.push(`  ${c.dim("Clients   ")}  ${summaryParts.join(c.gray(" · "))}`);

      if (act && act.recent.length > 0) {
        const formatReq = (r: TrackedRequest): string => {
          const elapsed =
            r.durationMs !== undefined
              ? formatDurationMs(r.durationMs)
              : formatDurationMs(Math.max(0, Date.now() - Date.parse(r.startedAt)));
          const icon =
            r.state === "active" || r.state === "loading"
              ? spin
              : r.state === "retrying"
                ? c.yellow("↻")
                : r.state === "queued"
                  ? c.yellow("◌")
                  : r.state === "done"
                    ? c.green("✓")
                    : r.state === "aborted"
                      ? c.yellow("⊘")
                      : c.red("✖");
          const stateText =
            r.state === "active"
              ? c.cyan(`running (${elapsed})`)
              : r.state === "loading"
                ? c.yellow(`loading (${elapsed})`)
                : r.state === "retrying"
                  ? c.yellow(`waiting for GPU (${elapsed})`)
                  : r.state === "queued"
                    ? c.yellow(`queued (${elapsed})`)
                    : r.state === "done"
                      ? c.green(`${r.statusCode ?? 200}`) + c.dim(` · ${elapsed}`)
                      : r.state === "aborted"
                        ? c.yellow("aborted") + c.dim(` · ${elapsed}`)
                        : c.red(`${r.statusCode ?? "err"}`) + c.dim(` · ${elapsed}`);
          const streamTag = r.stream ? c.dim(" [sse]") : "";
          const modelTag = r.model ? `  ${c.dim(r.model)}` : "";
          return `    ${icon} ${c.dim(`#${r.id}`)}  ${r.method} ${r.path}${streamTag}${modelTag}  ${c.gray(r.client)}  ${stateText}`;
        };

        for (const r of act.recent.slice(0, 5)) {
          lines.push(formatReq(r));
        }
      }

      if (!hasTraffic && (status.phase === "ready" || (status.phase === "idle" && status.onDemand))) {
        const pineJson = JSON.stringify(
          buildPineModelsConfig(
            status.onDemand && status.availableModels && status.availableModels.length > 0
              ? {
                  host: status.host,
                  port: status.port,
                  models: status.availableModels.map((m) => ({ id: m.id, contextWindow: m.context })),
                }
              : {
                  host: status.host,
                  port: status.port,
                  modelId: status.modelId,
                  contextWindow: status.context ?? 32768,
                },
          ),
          null,
          2,
        );
        lines.push("");
        lines.push(`  ${c.dim("Pine models.json")} ${c.gray("(copy or run `pingd pine-config`)")}:`);
        for (const jsonLine of pineJson.split("\n")) {
          lines.push(`  ${c.gray(jsonLine)}`);
        }
      }

      lines.push("");
      lines.push(`  ${c.dim("Dashboard:")} ${c.cyan(status.url)}  ${c.dim("·  pingd pine-config  ·  pingd setup  ·  Ctrl+C to stop")}`);
    }

    // Clip every line strictly to maxCols so nothing can ever soft-wrap and break cursor math.
    const clipped = lines.map((line) => clipAnsi(line, maxCols));

    // Move cursor back to top of previous frame and repaint cleanly.
    let out = "";
    if (this.renderedLines > 0) {
      out += `\x1b[${this.renderedLines}A\r`;
    }
    for (const line of clipped) {
      out += `\x1b[2K${line}\n`;
    }
    // Clear any leftover lines below if the new frame is shorter than the old frame.
    out += "\x1b[J";

    this.renderedLines = clipped.length;
    this.stream.write(out);
  }

  finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTimer();
    if (this.isTty) {
      if (this.lastStatus) this.renderTty(this.lastStatus);
      this.stream.write("\x1b[?25h"); // show cursor
    }
  }
}

/**
 * Lightweight live HTML status & download dashboard served at `GET /`.
 * Streams `/ping/events` via SSE with zero external dependencies.
 */
export function renderWebDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ping — local AI</title>
<style>
  :root { color-scheme: dark; --bg: #0c0e13; --card: #141821; --border: #242a38; --fg: #e8ecf4; --muted: #8b95a8; --accent: #38bdf8; --ok: #34d399; --warn: #fbbf24; --err: #f87171; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: radial-gradient(circle at top, #171d2b, var(--bg) 60%); color: var(--fg); font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  .card { width: 100%; max-width: 560px; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  .brand { display: flex; align-items: center; gap: 10px; font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
  .dot.ready { background: var(--ok); box-shadow: 0 0 12px var(--ok); }
  .dot.error { background: var(--err); box-shadow: 0 0 12px var(--err); }
  .dot.idle { background: var(--warn); box-shadow: 0 0 12px var(--warn); }
  .badge { font: 12px/1 ui-monospace, SFMono-Regular, monospace; padding: 5px 9px; border-radius: 999px; background: #1d2331; border: 1px solid var(--border); color: var(--muted); }
  .grid { display: grid; grid-template-columns: 96px 1fr; gap: 8px 12px; margin: 16px 0; }
  .k { color: var(--muted); }
  .v { font-family: ui-monospace, SFMono-Regular, monospace; word-break: break-word; }
  .prog { margin-top: 18px; padding: 14px; border-radius: 12px; background: #0f131b; border: 1px solid var(--border); display: none; }
  .prog.show { display: block; }
  .bar-bg { height: 8px; border-radius: 999px; background: #202736; overflow: hidden; margin: 10px 0 8px; }
  .bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #38bdf8, #34d399); transition: width .2s ease; }
  .row { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; }
  .err { margin-top: 14px; padding: 12px; border-radius: 10px; background: rgba(248,113,113,.1); border: 1px solid rgba(248,113,113,.3); color: #fecaca; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; display: none; white-space: pre-wrap; }
  .err.show { display: block; }
  .actions { margin-top: 18px; display: flex; gap: 10px; align-items: center; }
  button { cursor: pointer; border: 1px solid var(--border); background: #1c2333; color: var(--fg); padding: 8px 14px; border-radius: 10px; font: inherit; font-weight: 600; }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:disabled { opacity: .45; cursor: not-allowed; }
  #reply { margin-top: 12px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; color: var(--ok); min-height: 18px; }
  details { margin-top: 16px; border: 1px solid var(--border); border-radius: 10px; background: #0f131b; padding: 10px 12px; }
  summary { cursor: pointer; color: var(--muted); font-size: 12px; font-weight: 600; user-select: none; }
  pre { margin: 10px 0 0; overflow-x: auto; font: 11.5px/1.45 ui-monospace, SFMono-Regular, monospace; color: #cbd5e1; }
</style>
</head>
<body>
<main class="card">
  <div class="head">
    <div class="brand"><span id="dot" class="dot"></span><span>ping</span></div>
    <span id="phase" class="badge">connecting...</span>
  </div>
  <div class="grid">
    <div class="k">Endpoint</div><div id="url" class="v">—</div>
    <div class="k">Model</div><div id="model" class="v">—</div>
    <div class="k">Engine</div><div id="engine" class="v">—</div>
    <div class="k">Hardware</div><div id="hw" class="v">—</div>
    <div class="k">Footprint</div><div id="mem" class="v">—</div>
    <div class="k">Clients</div><div id="traffic" class="v">—</div>
  </div>
  <div id="prog" class="prog">
    <div class="row"><span id="plabel">Downloading...</span><span id="ppct">0%</span></div>
    <div class="bar-bg"><div id="pbar" class="bar-fill"></div></div>
    <div class="row"><span id="pbytes">—</span><span id="pspeed">—</span></div>
  </div>
  <div id="err" class="err"></div>
  <div class="actions">
    <button id="copyBtn" type="button">Copy API URL</button>
    <button id="copyPineBtn" type="button">Copy Pine models.json</button>
    <button id="testBtn" type="button" disabled>Send test ping</button>
  </div>
  <div id="reply"></div>
  <details>
    <summary>Pine models.json</summary>
    <pre id="pineJson">loading...</pre>
  </details>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  const fmt = (b) => {
    if (!b || b <= 0) return "0 B";
    const u = ["B","KB","MB","GB","TB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / 1024 ** i).toFixed(i >= 3 ? 2 : 1) + " " + u[i];
  };
  let apiUrl = location.origin + "/v1";
  let modelId = "inkling-2-mini";
  let pineConfigText = "";

  async function refreshPineConfig() {
    try {
      const r = await fetch("/ping/pine-config");
      if (r.ok) {
        pineConfigText = JSON.stringify(await r.json(), null, 2);
        $("pineJson").textContent = pineConfigText;
      }
    } catch {}
  }

  function apply(s) {
    apiUrl = s.url + "/v1";
    modelId = (s.loaded ? s.modelId : (s.availableModels && s.availableModels[0] ? s.availableModels[0].id : s.modelId)) || modelId;
    $("dot").className = "dot " + (s.ready ? (s.phase === "idle" ? "idle" : "ready") : s.phase === "error" ? "error" : "");
    $("phase").textContent = s.onDemand && s.phase === "idle" ? "idle (on-demand)" : s.phase;
    $("url").textContent = apiUrl;
    $("model").textContent = s.label
      ? s.modelId + " (" + s.label + (s.drafter ? " + drafter" : "") + (s.phase === "idle" ? ", unloaded" : "") + ")"
      : (s.onDemand ? "none loaded (loads on demand)" : s.modelId);
    $("engine").textContent = s.engine ? s.engine + " / " + s.device + (s.context ? " · ctx " + s.context : "") : (s.onDemand ? "on-demand" : "detecting...");
    $("hw").textContent = s.hardware ? s.hardware.gpu.name + " · " + s.hardware.totalRamGb + " GB RAM" : "probing...";
    $("mem").textContent = s.peakRamGb ? "~" + s.peakRamGb + " GB RAM · ~" + s.diskGb + " GB disk" : "—";
    if (s.activity) {
      const parts = [];
      if (s.activity.active) parts.push(s.activity.active + " active");
      if (s.activity.queued) parts.push(s.activity.queued + " queued");
      if (!parts.length) parts.push("idle");
      parts.push(s.activity.total + " total");
      $("traffic").textContent = parts.join(" · ");
    }
    $("testBtn").disabled = !s.ready;
    refreshPineConfig();

    if (s.progress) {
      $("prog").classList.add("show");
      $("plabel").textContent = s.progress.currentFile || s.progress.label;
      $("ppct").textContent = s.progress.percent.toFixed(1) + "%";
      $("pbar").style.width = s.progress.percent + "%";
      $("pbytes").textContent = s.progress.bytesTotal > 0
        ? fmt(s.progress.bytesDone) + " / " + fmt(s.progress.bytesTotal) + " (" + s.progress.filesDone + "/" + s.progress.filesTotal + ")"
        : s.progress.label;
      $("pspeed").textContent = s.progress.speedBps > 0
        ? fmt(s.progress.speedBps) + "/s" + (s.progress.etaSec ? " · ETA " + s.progress.etaSec + "s" : "")
        : "";
    } else {
      $("prog").classList.remove("show");
    }

    if (s.lastError) {
      $("err").classList.add("show");
      $("err").textContent = s.lastError;
    } else {
      $("err").classList.remove("show");
    }
  }

  const es = new EventSource("/ping/events");
  es.addEventListener("status", (ev) => apply(JSON.parse(ev.data)));
  refreshPineConfig();

  $("copyBtn").onclick = () => {
    navigator.clipboard?.writeText(apiUrl);
    $("reply").textContent = "Copied " + apiUrl;
  };
  $("copyPineBtn").onclick = async () => {
    if (!pineConfigText) await refreshPineConfig();
    navigator.clipboard?.writeText(pineConfigText);
    $("reply").textContent = "Copied Pine models.json snippet";
  };
  $("testBtn").onclick = async () => {
    $("testBtn").disabled = true;
    $("reply").textContent = "Waiting for model...";
    try {
      const r = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelId, max_tokens: 32, messages: [{ role: "user", content: "Reply with just the word: pong" }] })
      });
      const j = await r.json();
      const txt = j?.choices?.[0]?.message?.content || j?.error?.message || JSON.stringify(j);
      $("reply").textContent = "Model replied: " + txt.trim();
    } catch (e) {
      $("reply").textContent = "Error: " + e.message;
    } finally {
      $("testBtn").disabled = false;
    }
  };
</script>
</body>
</html>`;
}
