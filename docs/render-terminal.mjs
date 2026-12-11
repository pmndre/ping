#!/usr/bin/env node
/**
 * Renders the macOS Poimandres (pmndrs) terminal snapshot for README.md.
 * Zero runtime dependencies: uses any local Chromium/Chrome/Brave binary over CDP
 * (Node 22+ built-in WebSocket) and verifies zero clipped shadows on all 4 PNG edges.
 *
 * Usage:
 *   node docs/render-terminal.mjs
 *   node docs/render-terminal.mjs --out docs/images/terminal.png --scale 2
 *   node docs/render-terminal.mjs --html /tmp/terminal.html
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Edit this object to change what the terminal window displays, then run:
 *   node docs/render-terminal.mjs
 */
const SCENE = {
  title: "pingd — zsh",
  promptDir: "~",
  command: "pingd",
  version: "0.1.0",
  backendTag: "lamq/mlx",
  hardware: "Apple M4 Pro · 24 GB RAM · 41.8 GB free",
  runtime: "LookAtMyQuant (mlx)",
  model: "Inkling-2-Mini LAMQ 8.9 GB + drafter (~9.7 GB RAM)",
  serverUrl: "http://127.0.0.1:7464/v1",
  dashboardUrl: "http://127.0.0.1:7464",
  loadedModel: "inkling-2-mini",
  idleUnload: "15m",
  // Recent requests (newest first). States: "active" | "done" | "queued" | "error"
  requests: [
    { id: 5, method: "POST", path: "/v1/chat/completions", stream: true, model: "inkling-2-mini", client: "127.0.0.1", state: "active", duration: "4.1s" },
    { id: 4, method: "POST", path: "/v1/chat/completions", stream: true, model: "inkling-2-mini", client: "127.0.0.1", state: "done", statusCode: 200, duration: "5.1s" },
    { id: 3, method: "POST", path: "/v1/chat/completions", stream: true, model: "inkling-2-mini", client: "127.0.0.1", state: "done", statusCode: 200, duration: "2.8s" },
    { id: 2, method: "POST", path: "/v1/chat/completions", stream: true, model: "inkling-2-mini", client: "127.0.0.1", state: "done", statusCode: 200, duration: "1m09s" },
    { id: 1, method: "POST", path: "/v1/chat/completions", stream: true, model: "qwen4-35b-a3b", client: "127.0.0.1", state: "done", statusCode: 200, duration: "3m39s" },
  ],
};

// Generous transparent margins around the macOS window so the drop shadow fades
// cleanly to alpha = 0 before touching any edge of the exported PNG.
const LAYOUT = {
  minWindowWidth: 768,
  padX: 54,
  padTop: 30,
  padBottom: 74,
};

function esc(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderRequestLine(req) {
  const icon =
    req.state === "active"
      ? `<span class="blue">⠏</span>`
      : req.state === "queued"
        ? `<span class="yellow">◌</span>`
        : req.state === "error"
          ? `<span class="red">✖</span>`
          : `<span class="mint">✓</span>`;

  const stateHtml =
    req.state === "active"
      ? `<span class="blue">running (${esc(req.duration)})</span>`
      : req.state === "queued"
        ? `<span class="yellow">queued (${esc(req.duration)})</span>`
        : req.state === "error"
          ? `<span class="red">${esc(req.statusCode ?? "err")}</span><span class="dim"> · ${esc(req.duration)}</span>`
          : `<span class="mint">${esc(req.statusCode ?? 200)}</span><span class="dim"> · ${esc(req.duration)}</span>`;

  const sse = req.stream ? ` <span class="dim">[sse]</span>` : "";
  const model = req.model ? `  <span class="dim">${esc(req.model)}</span>` : "";
  return `<span class="line">    ${icon} <span class="dim">#${esc(req.id)}</span>  <span class="fg">${esc(req.method)} ${esc(req.path)}</span>${sse}${model}  <span class="muted">${esc(req.client)}</span>  ${stateHtml}</span>`;
}

function renderClientsSummary(requests) {
  const active = requests.filter((r) => r.state === "active").length;
  const queued = requests.filter((r) => r.state === "queued").length;
  const parts = [];
  if (active > 0) parts.push(`<span class="blue">${active} active</span>`);
  if (queued > 0) parts.push(`<span class="yellow">${queued} queued</span>`);
  if (parts.length === 0) parts.push(`<span class="dim">idle</span>`);
  const total = requests.length;
  parts.push(`<span class="dim">${total} ${total === 1 ? "request" : "requests"}</span>`);
  return parts.join(`<span class="muted"> · </span>`);
}

function buildHtml(scene) {
  const reqLines = scene.requests.map(renderRequestLine).join("");
  const summaryHtml = renderClientsSummary(scene.requests);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${esc(scene.title)}</title>
<style>
  :root {
    /* Official Poimandres (pmndrs) theme palette */
    --bg: #1b1e28;
    --bg-titlebar-top: #232735;
    --bg-titlebar-bottom: #1d202c;
    --fg: #e4f0fb;
    --white: #ffffff;
    --mint: #5de4c7;
    --blue: #add7ff;
    --yellow: #fffac2;
    --red: #d0679d;
    --dim: #767c9d;
    --muted: #5b6280;
    --border-inner: rgba(228, 240, 251, 0.095);
    --border-outer: rgba(8, 10, 15, 0.72);
    --divider: rgba(228, 240, 251, 0.055);
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html, body {
    background: transparent;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    text-rendering: geometricPrecision;
  }

  body {
    display: inline-block;
    padding: ${LAYOUT.padTop}px ${LAYOUT.padX}px ${LAYOUT.padBottom}px;
  }

  .window {
    min-width: ${LAYOUT.minWindowWidth}px;
    width: fit-content;
    border-radius: 12px;
    background: var(--bg);
    box-shadow:
      0 0 0 0.75px var(--border-outer),
      inset 0 0 0 1px var(--border-inner),
      0 22px 44px -10px rgba(7, 9, 15, 0.56),
      0 8px 18px -4px rgba(7, 9, 15, 0.36),
      0 2px 4px rgba(7, 9, 15, 0.24);
    overflow: hidden;
    position: relative;
  }

  .window::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 12px;
    pointer-events: none;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.11);
  }

  .titlebar {
    height: 38px;
    background: linear-gradient(180deg, var(--bg-titlebar-top) 0%, var(--bg-titlebar-bottom) 100%);
    border-bottom: 1px solid rgba(0, 0, 0, 0.34);
    box-shadow: 0 1px 0 var(--divider);
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
    user-select: none;
  }

  .traffic-lights {
    position: absolute;
    left: 15px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .light {
    width: 12px;
    height: 12px;
    border-radius: 50%;
  }

  .light.close {
    background: #ff5f57;
    box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.24);
  }

  .light.minimize {
    background: #febc2e;
    box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.24);
  }

  .light.zoom {
    background: #28c840;
    box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.24);
  }

  .title {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: 0.01em;
    color: var(--dim);
  }

  .terminal {
    padding: 20px 30px 24px 28px;
    font-family: "Menlo", monospace;
    font-size: 13.5px;
    line-height: 1.62;
    color: var(--fg);
    font-variant-ligatures: none;
    white-space: pre;
    background:
      radial-gradient(640px 240px at 14% 0%, rgba(93, 228, 199, 0.035), transparent 70%),
      radial-gradient(540px 240px at 88% 100%, rgba(173, 215, 255, 0.03), transparent 70%),
      var(--bg);
  }

  .prompt-line {
    margin-bottom: 8px;
  }

  .line {
    display: block;
    min-height: 1.62em;
  }

  .gap {
    display: block;
    height: 1.35em;
  }

  .b { font-weight: 700; color: var(--white); }
  .mint { color: var(--mint); }
  .blue { color: var(--blue); }
  .yellow { color: var(--yellow); }
  .red { color: var(--red); }
  .dim { color: var(--dim); }
  .muted { color: var(--muted); }
  .fg { color: var(--fg); }
</style>
</head>
<body>
  <div class="window">
    <div class="titlebar">
      <div class="traffic-lights">
        <span class="light close"></span>
        <span class="light minimize"></span>
        <span class="light zoom"></span>
      </div>
      <div class="title">${esc(scene.title)}</div>
    </div>
    <div class="terminal"><span class="line prompt-line"><span class="dim">${esc(scene.promptDir)}</span> <span class="mint">❯</span> <span class="fg">${esc(scene.command)}</span></span><span class="line"><span class="mint">●</span> <span class="b">ping</span> <span class="dim">v${esc(scene.version)}  ${esc(scene.backendTag)}</span></span><span class="line">  <span class="mint">✓</span> <span class="dim">Hardware</span>  <span class="fg">${esc(scene.hardware)}</span></span><span class="line">  <span class="mint">✓</span> <span class="dim">Runtime </span>  <span class="fg">${esc(scene.runtime)}</span></span><span class="line">  <span class="mint">✓</span> <span class="dim">Model   </span>  <span class="fg">${esc(scene.model)}</span></span><span class="line">  <span class="mint">✓</span> <span class="dim">Server  </span>  <span class="mint">${esc(scene.serverUrl)}</span>  <span class="dim">loaded: ${esc(scene.loadedModel)} · idle unload: ${esc(scene.idleUnload)}</span></span><span class="gap"></span><span class="line">  <span class="dim">Clients   </span>  ${summaryHtml}</span>${reqLines}<span class="gap"></span><span class="line">  <span class="dim">Endpoints:</span> <span class="blue">pingd endpoints</span>  <span class="dim">·  Dashboard: ${esc(scene.dashboardUrl)}  ·  Ctrl+C to stop</span></span></div>
  </div>
</body>
</html>`;
}

function findBrowser(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`Browser not found: ${explicit}`);
    return explicit;
  }

  const candidates = [];

  // Prefer Playwright's chrome-headless-shell (fastest, exact macOS DPR handling)
  // and Chrome for Testing, then system Chromium/Chrome browsers.
  const pwDir = path.join(
    os.homedir(),
    process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright",
  );
  if (fs.existsSync(pwDir)) {
    const entries = fs.readdirSync(pwDir).sort().reverse();
    for (const entry of entries) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(pwDir, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(pwDir, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(pwDir, entry, "chrome-linux/headless_shell"),
        );
      }
    }
    for (const entry of entries) {
      if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(pwDir, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(pwDir, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(pwDir, entry, "chrome-linux/chrome"),
        );
      }
    }
  }

  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  );

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(
    "No Chromium-based browser found. Install Chrome/Brave/Chromium or pass --browser /path/to/chrome.",
  );
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });

  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    once(method) {
      return new Promise((resolve) => {
        const list = listeners.get(method) ?? [];
        const wrap = (params) => {
          listeners.set(method, (listeners.get(method) ?? []).filter((f) => f !== wrap));
          resolve(params);
        };
        list.push(wrap);
        listeners.set(method, list);
      });
    },
    close() {
      ws.close();
    },
  };
}

/** Verify all 4 outer 1px borders of an RGBA PNG are completely transparent (no clipped shadow). */
function checkPngEdgeAlpha(pngBuf) {
  let pos = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (pos < pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.toString("ascii", pos + 4, pos + 8);
    const chunk = pngBuf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      w = chunk.readUInt32BE(0);
      h = chunk.readUInt32BE(4);
    } else if (type === "IDAT") {
      idat.push(chunk);
    }
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = 1 + w * 4;
  let prev = Buffer.alloc(w * 4);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  for (let y = 0; y < h; y++) {
    const filt = raw[y * stride];
    const row = Buffer.from(raw.subarray(y * stride + 1, (y + 1) * stride));
    for (let i = 0; i < row.length; i++) {
      const a = i >= 4 ? row[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      if (filt === 1) row[i] = (row[i] + a) & 0xff;
      else if (filt === 2) row[i] = (row[i] + b) & 0xff;
      else if (filt === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
      else if (filt === 4) row[i] = (row[i] + paeth(a, b, c)) & 0xff;
    }
    prev = row;
    if (y === 0) {
      for (let x = 3; x < row.length; x += 4) if (row[x] > top) top = row[x];
    }
    if (y === h - 1) {
      for (let x = 3; x < row.length; x += 4) if (row[x] > bottom) bottom = row[x];
    }
    if (row[3] > left) left = row[3];
    if (row[row.length - 1] > right) right = row[row.length - 1];
  }
  return { width: w, height: h, edgeAlpha: { top, bottom, left, right } };
}

async function renderPng({ html, outPath, scale, browserPath }) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-shot-"));
  const htmlPath = path.join(userDataDir, "terminal.html");
  fs.writeFileSync(htmlPath, html, "utf8");

  const proc = spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--force-device-scale-factor=1",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let wsEndpoint = "";
  const deadline = Date.now() + 15_000;
  try {
    wsEndpoint = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`Browser startup timed out:\n${stderr}`)), deadline - Date.now());
      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited (${code}) before DevTools was ready:\n${stderr}`));
      });
    });

    const port = new URL(wsEndpoint).port;
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find a page target in browser DevTools.");
    }

    const cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    try {
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1400,
        height: 900,
        deviceScaleFactor: scale,
        mobile: false,
      });

      const loaded = cdp.once("Page.loadEventFired");
      await cdp.send("Page.navigate", { url: `file://${htmlPath}` });
      await loaded;

      // Measure exact bounding box of body (window + shadow padding).
      const { result } = await cdp.send("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const body = document.body.getBoundingClientRect();
          const win = document.querySelector(".window").getBoundingClientRect();
          const term = document.querySelector(".terminal");
          return {
            bodyW: Math.ceil(body.width),
            bodyH: Math.ceil(body.height),
            winW: Math.round(win.width),
            winH: Math.round(win.height),
            overflow: term.scrollWidth > term.clientWidth,
            menlo: document.fonts.check("13.5px Menlo"),
          };
        })()`,
      });

      const box = result.value;
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: box.bodyW,
        height: box.bodyH,
        deviceScaleFactor: scale,
        mobile: false,
      });
      await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
      // Wait one animation frame so layout + transparent backdrop settle cleanly.
      await cdp.send("Runtime.evaluate", {
        awaitPromise: true,
        expression: `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
      });

      const shot = await cdp.send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      });

      const pngBuf = Buffer.from(shot.data, "base64");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, pngBuf);

      const check = checkPngEdgeAlpha(pngBuf);
      return { box, check, bytes: pngBuf.length };
    } finally {
      cdp.close();
    }
  } finally {
    proc.kill("SIGKILL");
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {
    out: path.join(__dirname, "images", "terminal.png"),
    scale: 2,
    browser: null,
    htmlOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === "--scale" && argv[i + 1]) opts.scale = Number(argv[++i]);
    else if (a === "--browser" && argv[i + 1]) opts.browser = argv[++i];
    else if (a === "--html" && argv[i + 1]) opts.htmlOut = path.resolve(argv[++i]);
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node docs/render-terminal.mjs [--out path] [--scale 2] [--browser path] [--html path]");
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const html = buildHtml(SCENE);
if (opts.htmlOut) {
  fs.mkdirSync(path.dirname(opts.htmlOut), { recursive: true });
  fs.writeFileSync(opts.htmlOut, html, "utf8");
}

const browserPath = findBrowser(opts.browser);
const { box, check, bytes } = await renderPng({
  html,
  outPath: opts.out,
  scale: opts.scale,
  browserPath,
});

const maxEdge = Math.max(
  check.edgeAlpha.top,
  check.edgeAlpha.bottom,
  check.edgeAlpha.left,
  check.edgeAlpha.right,
);

console.log(
  `Wrote ${path.relative(process.cwd(), opts.out)} (${check.width}x${check.height}, ${(bytes / 1024).toFixed(1)} KB)`,
);
console.log(
  `Window ${box.winW}x${box.winH} · Menlo=${box.menlo} · overflow=${box.overflow} · edgeAlpha=${JSON.stringify(check.edgeAlpha)}`,
);
if (box.overflow) {
  console.error("WARNING: terminal text overflowed window width!");
  process.exit(1);
}
if (maxEdge > 2) {
  console.error(`WARNING: drop shadow touched PNG edge (max alpha ${maxEdge}/255). Increase LAYOUT padding.`);
  process.exit(1);
}
