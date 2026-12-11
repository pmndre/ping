import fs from "node:fs";
import path from "node:path";
import { extractArchive, findFileRecursive } from "./archive.js";
import { downloadFile } from "./download.js";
import type { PingPaths } from "./paths.js";
import { PACKAGE_VERSION, type BackendLaunchSpec, type ExecutionPlan, type HardwareProfile, type TransferProgress } from "./types.js";

/** Pinned known-good llama.cpp release with full Qwen4-35B-A3B (`qwen4exp`) support. */
export const DEFAULT_LLAMA_TAG = "b13146";

interface LlamaReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export function selectLlamaAssetPatterns(
  hw: HardwareProfile,
  device: ExecutionPlan["device"],
): { primary: RegExp[]; companion?: RegExp[] } {
  const { platform, arch } = hw;

  if (platform === "darwin") {
    if (arch === "arm64") {
      return { primary: [/^llama-.*-bin-macos-arm64\.tar\.gz$/] };
    }
    return { primary: [/^llama-.*-bin-macos-x64\.tar\.gz$/] };
  }

  if (platform === "win32") {
    if (arch === "arm64") {
      if (device === "vulkan") {
        return { primary: [/^llama-.*-bin-win-vulkan-arm64\.zip$/, /^llama-.*-bin-win-cpu-arm64\.zip$/] };
      }
      return { primary: [/^llama-.*-bin-win-cpu-arm64\.zip$/] };
    }
    if (device === "cuda") {
      return {
        primary: [/^llama-.*-bin-win-cuda-12\.4-x64\.zip$/, /^llama-.*-bin-win-cuda-13\..*-x64\.zip$/],
        companion: [/^cudart-llama-bin-win-cuda-12\.4-x64\.zip$/, /^cudart-llama-bin-win-cuda-13\..*-x64\.zip$/],
      };
    }
    if (device === "vulkan") {
      return { primary: [/^llama-.*-bin-win-vulkan-x64\.zip$/, /^llama-.*-bin-win-cpu-x64\.zip$/] };
    }
    return { primary: [/^llama-.*-bin-win-cpu-x64\.zip$/] };
  }

  // Linux
  if (arch === "arm64") {
    if (device === "cuda") {
      return {
        primary: [/^llama-.*-bin-ubuntu-cuda-13\..*-arm64\.tar\.gz$/, /^llama-.*-bin-ubuntu-arm64\.tar\.gz$/],
        companion: [/^cudart-llama-.*-bin-ubuntu-cuda-13\..*-arm64\.tar\.gz$/],
      };
    }
    if (device === "vulkan") {
      return { primary: [/^llama-.*-bin-ubuntu-vulkan-arm64\.tar\.gz$/, /^llama-.*-bin-ubuntu-arm64\.tar\.gz$/] };
    }
    return { primary: [/^llama-.*-bin-ubuntu-arm64\.tar\.gz$/] };
  }

  if (device === "cuda") {
    return {
      primary: [
        /^llama-.*-bin-ubuntu-cuda-12\.8-x64\.tar\.gz$/,
        /^llama-.*-bin-ubuntu-cuda-13\..*-x64\.tar\.gz$/,
        /^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/,
      ],
      companion: [
        /^cudart-llama-.*-bin-ubuntu-cuda-12\.8-x64\.tar\.gz$/,
        /^cudart-llama-.*-bin-ubuntu-cuda-13\..*-x64\.tar\.gz$/,
      ],
    };
  }
  if (device === "rocm") {
    return {
      primary: [/^llama-.*-bin-ubuntu-rocm-.*-x64\.tar\.gz$/, /^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/],
    };
  }
  if (device === "vulkan") {
    return { primary: [/^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/, /^llama-.*-bin-ubuntu-x64\.tar\.gz$/] };
  }
  return { primary: [/^llama-.*-bin-ubuntu-x64\.tar\.gz$/] };
}

function matchFirstAsset(assets: LlamaReleaseAsset[], patterns: RegExp[]): LlamaReleaseAsset | null {
  for (const re of patterns) {
    const found = assets.find((a) => re.test(a.name));
    if (found) return found;
  }
  return null;
}

async function fetchLlamaRelease(
  tag: string,
  signal?: AbortSignal,
): Promise<{ tag: string; assets: LlamaReleaseAsset[] }> {
  const url = `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetch(url, {
    headers: { "user-agent": `pmndre-ping/${PACKAGE_VERSION}`, accept: "application/vnd.github+json" },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch llama.cpp release ${tag}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { tag_name: string; assets?: LlamaReleaseAsset[] };
  return { tag: body.tag_name || tag, assets: body.assets ?? [] };
}

/**
 * Ensure the official prebuilt `llama-server` binary for this OS/arch/GPU exists in `~/.ping/runtime/llama/`.
 */
export async function ensureLlamaRuntime(opts: {
  paths: PingPaths;
  hardware: HardwareProfile;
  device: ExecutionPlan["device"];
  tag?: string;
  onProgress?: (p: TransferProgress) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { paths, hardware, device, onProgress, signal } = opts;
  const tag = opts.tag ?? process.env.PING_LLAMA_TAG?.trim() ?? DEFAULT_LLAMA_TAG;
  const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const installDir = path.join(paths.llamaDir, `${tag}-${device}`);

  const existing = findFileRecursive(installDir, [exe]);
  if (existing) return existing;

  const release = await fetchLlamaRelease(tag, signal);
  const { primary, companion } = selectLlamaAssetPatterns(hardware, device);
  const primaryAsset = matchFirstAsset(release.assets, primary);
  if (!primaryAsset) {
    throw new Error(
      `No prebuilt llama.cpp binary found for ${hardware.platform}/${hardware.arch}/${device} in release ${tag}`,
    );
  }

  const companionAsset = companion ? matchFirstAsset(release.assets, companion) : null;
  const downloads = companionAsset ? [primaryAsset, companionAsset] : [primaryAsset];
  const totalBytes = downloads.reduce((s, a) => s + a.size, 0);
  let bytesDone = 0;

  fs.mkdirSync(installDir, { recursive: true });

  for (let i = 0; i < downloads.length; i++) {
    const asset = downloads[i]!;
    const archivePath = path.join(paths.cacheDir, asset.name);
    onProgress?.({
      phase: "bootstrapping",
      label: `Downloading llama.cpp (${tag}, ${device})`,
      bytesDone,
      bytesTotal: totalBytes,
      filesDone: i,
      filesTotal: downloads.length,
      speedBps: 0,
      etaSec: null,
      percent: totalBytes > 0 ? Math.round((bytesDone / totalBytes) * 100) : 0,
      currentFile: asset.name,
    });

    await downloadFile({
      url: asset.browser_download_url,
      destPath: archivePath,
      expectedSize: asset.size,
      signal,
      onBytes: (delta) => {
        bytesDone = Math.max(0, bytesDone + delta);
        onProgress?.({
          phase: "bootstrapping",
          label: `Downloading llama.cpp (${tag}, ${device})`,
          bytesDone,
          bytesTotal: totalBytes,
          filesDone: i,
          filesTotal: downloads.length,
          speedBps: 0,
          etaSec: null,
          percent: totalBytes > 0 ? Math.min(100, Math.round((bytesDone / totalBytes) * 1000) / 10) : 0,
          currentFile: asset.name,
        });
      },
    });

    await extractArchive(archivePath, installDir);
    try { fs.unlinkSync(archivePath); } catch {}
  }

  const binary = findFileRecursive(installDir, [exe]);
  if (!binary) {
    throw new Error(`Extracted llama.cpp ${tag} into ${installDir}, but could not locate ${exe}`);
  }
  if (process.platform !== "win32") {
    fs.chmodSync(binary, 0o755);
  }
  return binary;
}

export function buildLlamaLaunchSpec(opts: {
  llamaBin: string;
  modelDir: string;
  modelId: string;
  plan: ExecutionPlan;
  hardware: HardwareProfile;
  internalPort: number;
}): BackendLaunchSpec {
  const { llamaBin, modelDir, modelId, plan, hardware, internalPort } = opts;
  const entryFile = plan.model.entryFile;
  const modelPath = entryFile
    ? path.join(modelDir, entryFile)
    : findFileRecursive(modelDir, [".gguf"]) ?? modelDir;

  const useGpu = plan.device !== "cpu";
  const isInkling = plan.family === "inkling-2-mini";
  const args = [
    "--model",
    modelPath,
    "--alias",
    modelId,
    "--host",
    "127.0.0.1",
    "--port",
    String(internalPort),
    "--jinja",
    "--flash-attn",
    "auto",
    "--load-mode",
    "mmap",
    "--lazy-mode",
    "on",
  ];
  if (!isInkling) {
    args.push("-ot", "per_layer_token_embd=CPU");
  }
  args.push(
    "-ngl",
    useGpu ? "99" : "0",
    "-c",
    String(plan.context),
    "-np",
    "1",
    "--temp",
    "1.0",
    "--top-p",
    isInkling ? "1.0" : "0.95",
    "--top-k",
    isInkling ? "0" : "20",
    "--min-p",
    "0.0",
  );

  const env: Record<string, string> = {};
  // Known llama.cpp Vulkan stability workaround for AMD RDNA3/Strix Halo on Qwen4 (`qwen4exp`).
  if (plan.device === "vulkan" && hardware.gpu.vendor === "amd") {
    env.GGML_VK_DISABLE_COOPMAT = "1";
  }

  return {
    engine: "llama",
    command: llamaBin,
    args,
    env,
    cwd: path.dirname(llamaBin),
    internalPort,
    healthPath: "/health",
    hasNativeProps: true,
  };
}
