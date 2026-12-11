import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { extractArchive, findFileRecursive } from "./archive.js";
import { downloadFile } from "./download.js";
import type { PingPaths } from "./paths.js";
import type { BackendLaunchSpec, ExecutionPlan, TransferProgress } from "./types.js";

const execFileAsync = promisify(execFile);

const LAMQ_TARBALL_URL = "https://github.com/ShinMegamiBoson/lookatmyquant/archive/refs/heads/main.tar.gz";
const LAMQ_STAMP_VERSION = "0.7.0-v3";
const PYTHON_RANGE = ">=3.10,<3.14";

function uvAssetName(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === "darwin" && arch === "arm64") return "uv-aarch64-apple-darwin.tar.gz";
  if (platform === "darwin" && arch === "x64") return "uv-x86_64-apple-darwin.tar.gz";
  if (platform === "linux" && arch === "x64") return "uv-x86_64-unknown-linux-gnu.tar.gz";
  if (platform === "linux" && arch === "arm64") return "uv-aarch64-unknown-linux-gnu.tar.gz";
  if (platform === "win32" && arch === "x64") return "uv-x86_64-pc-windows-msvc.zip";
  if (platform === "win32" && arch === "arm64") return "uv-aarch64-pc-windows-msvc.zip";
  return null;
}

async function commandExists(cmd: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    await execFileAsync(cmd, args, { timeout: 5000, windowsHide: true });
    return cmd;
  } catch {
    return null;
  }
}

function runStreaming(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onLog?: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const tail: string[] = [];
    const handleData = (buf: Buffer) => {
      for (const raw of buf.toString("utf8").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        tail.push(line);
        if (tail.length > 30) tail.shift();
        onLog?.(line);
      }
    };

    child.stdout?.on("data", handleData);
    child.stderr?.on("data", handleData);

    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch {}
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${path.basename(cmd)} exited with code ${code}:\n${tail.slice(-10).join("\n")}`));
      }
    });
  });
}

/**
 * Locate an existing `uv` binary or download Astral's standalone `uv` into `~/.ping/runtime/uv/`.
 */
export async function ensureUv(
  paths: PingPaths,
  onProgress?: (p: TransferProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const exe = process.platform === "win32" ? "uv.exe" : "uv";
  const localUv = findFileRecursive(paths.uvDir, [exe]);
  if (localUv && (await commandExists(localUv))) return localUv;

  const systemUv = await commandExists("uv");
  if (systemUv) return systemUv;

  // Check ~/.local/bin/uv (common macOS/Linux install path)
  const homeUv = path.join(process.env.HOME || "", ".local", "bin", exe);
  if (homeUv && fs.existsSync(homeUv) && (await commandExists(homeUv))) return homeUv;

  const asset = uvAssetName(process.platform, process.arch);
  if (!asset) {
    throw new Error(`No standalone uv binary available for ${process.platform}/${process.arch}`);
  }

  const url = `https://github.com/astral-sh/uv/releases/latest/download/${asset}`;
  const archivePath = path.join(paths.cacheDir, asset);
  onProgress?.({
    phase: "bootstrapping",
    label: "Downloading uv runtime bootstrapper",
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 0,
    filesTotal: 1,
    speedBps: 0,
    etaSec: null,
    percent: 0,
    currentFile: asset,
  });

  await downloadFile({ url, destPath: archivePath, signal });
  await extractArchive(archivePath, paths.uvDir);
  try { fs.unlinkSync(archivePath); } catch {}

  const extracted = findFileRecursive(paths.uvDir, [exe]);
  if (!extracted) {
    throw new Error(`Extracted ${asset} but could not find ${exe} in ${paths.uvDir}`);
  }
  if (process.platform !== "win32") {
    fs.chmodSync(extracted, 0o755);
  }
  return extracted;
}

export function lamqBinPath(paths: PingPaths): string {
  const binDir = process.platform === "win32" ? "Scripts" : "bin";
  const exe = process.platform === "win32" ? "lamq.exe" : "lamq";
  return path.join(paths.lamqDir, "venv", binDir, exe);
}

/**
 * Ensure an isolated `lookatmyquant` Python environment exists in `~/.ping/runtime/lamq/venv`.
 */
export async function ensureLamqRuntime(opts: {
  paths: PingPaths;
  device: "mlx" | "cuda";
  onProgress?: (p: TransferProgress) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { paths, device, onProgress, onLog, signal } = opts;
  const bin = lamqBinPath(paths);
  const stampFile = path.join(paths.lamqDir, ".installed.json");

  if (fs.existsSync(bin) && fs.existsSync(stampFile)) {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampFile, "utf8")) as { version?: string; device?: string };
      if (stamp.version === LAMQ_STAMP_VERSION && stamp.device === device) {
        return bin;
      }
    } catch {
      // Re-verify / reinstall below.
    }
  }

  fs.mkdirSync(paths.lamqDir, { recursive: true });
  const uv = await ensureUv(paths, onProgress, signal);

  const venvDir = path.join(paths.lamqDir, "venv");
  // Let uv reuse any existing Python & wheel cache on the machine for fast startup,
  // while still auto-downloading Python 3.12 if none in [3.10, 3.14) is present.
  const uvEnv: NodeJS.ProcessEnv = {
    ...process.env,
    UV_PYTHON_PREFERENCE: "managed",
  };

  onProgress?.({
    phase: "bootstrapping",
    label: "Preparing isolated Python runtime",
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 0,
    filesTotal: 2,
    speedBps: 0,
    etaSec: null,
    percent: 20,
  });

  const forwardLog = (line: string) => {
    onLog?.(line);
    if (/^(Downloading|Installing|Resolved|Prepared|Using CPython)/i.test(line)) {
      onProgress?.({
        phase: "bootstrapping",
        label: line.slice(0, 120),
        bytesDone: 0,
        bytesTotal: 0,
        filesDone: 1,
        filesTotal: 2,
        speedBps: 0,
        etaSec: null,
        percent: 55,
      });
    }
  };

  if (!fs.existsSync(venvDir)) {
    await runStreaming(uv, ["venv", "--python", PYTHON_RANGE, venvDir], uvEnv, forwardLog, signal);
  }

  const pkgSpec = device === "cuda"
    ? `lookatmyquant[cuda] @ ${LAMQ_TARBALL_URL}`
    : `lookatmyquant @ ${LAMQ_TARBALL_URL}`;
  const pythonBin = process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");

  onProgress?.({
    phase: "bootstrapping",
    label: `Installing LookAtMyQuant (${device})`,
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 1,
    filesTotal: 2,
    speedBps: 0,
    etaSec: null,
    percent: 55,
  });

  await runStreaming(
    uv,
    ["pip", "install", "--python", pythonBin, "--upgrade", pkgSpec],
    uvEnv,
    forwardLog,
    signal,
  );

  if (!fs.existsSync(bin)) {
    throw new Error(`LookAtMyQuant installation completed but ${bin} was not found`);
  }

  fs.writeFileSync(
    stampFile,
    JSON.stringify({ version: LAMQ_STAMP_VERSION, device, installedAt: new Date().toISOString() }, null, 2),
  );

  onProgress?.({
    phase: "bootstrapping",
    label: `LookAtMyQuant (${device}) ready`,
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 2,
    filesTotal: 2,
    speedBps: 0,
    etaSec: null,
    percent: 100,
  });

  return bin;
}

export function buildLamqLaunchSpec(opts: {
  lamqBin: string;
  modelDir: string;
  drafterDir?: string;
  modelId: string;
  plan: ExecutionPlan;
  internalPort: number;
  offline?: boolean;
}): BackendLaunchSpec {
  const { lamqBin, modelDir, drafterDir, modelId, plan, internalPort, offline } = opts;
  const isInkling = plan.family === "inkling-2-mini";
  const args = [
    "serve",
    modelDir,
    "--device",
    plan.device === "cuda" ? "cuda" : "mlx",
    "--host",
    "127.0.0.1",
    "--port",
    String(internalPort),
    "--model-id",
    modelId,
    "--context",
    String(plan.context),
    "--reasoning-effort",
    "medium",
  ];

  if (isInkling) {
    // Inkling-2-Mini recommended sampling (temp 1.0, top-p 1.0, top-k 0).
    // Use single-stream (--max-batch 1 --prompt-cache 1) + native fp16 global KV:
    // avoids PagedInklingPool's multi-GB sliding-block/conv prefix bloat on long contexts
    // and keeps the full fused Metal DSpark fastpath (~108 tok/s short, ~19 tok/s @ 30k on M4 Pro).
    args.push(
      "--temp",
      "1.0",
      "--top-p",
      "1.0",
      "--top-k",
      "0",
      "--max-batch",
      "1",
      "--prompt-cache",
      "1",
    );
    if (drafterDir) {
      args.push("--drafter", drafterDir);
    }
  } else {
    // Qwen4-35B-A3B recommended sampling + prompt cache + native 3-bit MTP drafter.
    args.push(
      "--temp",
      "1.0",
      "--top-p",
      "0.95",
      "--top-k",
      "20",
      "--prompt-cache",
      "2",
      "--global-kv",
      plan.device === "cuda" ? "auto" : "q8_0",
    );
    if (plan.model.isSplit && plan.routerMode) {
      args.push("--router-mode", plan.routerMode);
    }
    if (offline && !plan.model.isSplit) {
      args.push("--no-mtp");
    }
  }

  const env: Record<string, string> = {
    PYTHONUNBUFFERED: "1",
  };
  if (offline) {
    env.HF_HUB_OFFLINE = "1";
  }

  return {
    engine: "lamq",
    command: lamqBin,
    args,
    env,
    internalPort,
    healthPath: "/health",
    hasNativeProps: false,
  };
}
