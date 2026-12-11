import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readMacosWiredLimitMb, withMacosMemoryLimit } from "./memory-limit.js";
import type { GpuInfo, HardwareProfile } from "./types.js";

const execFileAsync = promisify(execFile);

const GIB = 1024 ** 3;

async function runQuiet(cmd: string, args: string[], timeoutMs = 4000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export function getFreeDiskGb(targetPath: string): number {
  try {
    let dir = path.resolve(targetPath);
    while (!fs.existsSync(dir)) {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const stat = fs.statfsSync(dir);
    return round1((Number(stat.bavail) * Number(stat.bsize)) / GIB);
  } catch {
    return 0;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

async function detectNvidia(): Promise<GpuInfo | null> {
  const out = await runQuiet("nvidia-smi", [
    "--query-gpu=name,memory.total",
    "--format=csv,noheader,nounits",
  ]);
  if (!out) return null;

  let bestName = "NVIDIA GPU";
  let bestVramGb = 0;
  for (const line of out.split(/\r?\n/)) {
    const parts = line.split(",").map((s) => s.trim());
    if (parts.length < 2) continue;
    const mib = Number(parts[1]);
    if (Number.isFinite(mib) && mib > 0) {
      const gb = round1(mib / 1024);
      if (gb > bestVramGb) {
        bestVramGb = gb;
        bestName = parts[0] || bestName;
      }
    }
  }
  if (bestVramGb <= 0) return null;

  let cudaVersion: string | undefined;
  const header = await runQuiet("nvidia-smi", []);
  if (header) {
    const m = header.match(/CUDA Version:\s*([0-9]+\.[0-9]+)/i);
    if (m?.[1]) cudaVersion = m[1];
  }

  return {
    vendor: "nvidia",
    name: bestName,
    vramGb: bestVramGb,
    cudaVersion,
    vulkan: true,
  };
}

async function detectLinuxNonNvidia(): Promise<GpuInfo | null> {
  const hasKfd = fs.existsSync("/dev/kfd");
  if (hasKfd) {
    const rocmOut = await runQuiet("rocm-smi", ["--showproductname", "--showmeminfo", "vram"]);
    if (rocmOut) {
      const memMatch = rocmOut.match(/VRAM Total Memory \(B\):\s*(\d+)/i);
      const vramGb = memMatch?.[1] ? round1(Number(memMatch[1]) / GIB) : 0;
      const nameMatch = rocmOut.match(/Card series:\s*(.+)/i);
      return {
        vendor: "amd",
        name: nameMatch?.[1]?.trim() || "AMD ROCm GPU",
        vramGb,
        rocm: true,
        vulkan: true,
      };
    }
  }

  const vk = await runQuiet("vulkaninfo", ["--summary"]);
  if (vk) {
    const nameMatch = vk.match(/deviceName\s*=\s*(.+)/i);
    const name = nameMatch?.[1]?.trim() || "Vulkan GPU";
    const lower = name.toLowerCase();
    const vendor = lower.includes("amd") || lower.includes("radeon")
      ? "amd"
      : lower.includes("intel")
        ? "intel"
        : lower.includes("nvidia")
          ? "nvidia"
          : "none";
    if (vendor !== "none" && !lower.includes("llvmpipe")) {
      return {
        vendor,
        name,
        vramGb: 0,
        vulkan: true,
      };
    }
  }

  return null;
}

async function detectWindowsNonNvidia(): Promise<GpuInfo | null> {
  const ps = await runQuiet("powershell.exe", [
    "-NoProfile",
    "-Command",
    "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress",
  ]);
  if (!ps) return null;
  try {
    const parsed = JSON.parse(ps);
    const list: Array<{ Name?: string; AdapterRAM?: number }> = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      const name = String(item?.Name ?? "").trim();
      if (!name || /microsoft basic|remote desktop|virtual/i.test(name)) continue;
      const lower = name.toLowerCase();
      const vramGb = typeof item.AdapterRAM === "number" && item.AdapterRAM > 0
        ? round1(item.AdapterRAM / GIB)
        : 0;
      if (lower.includes("amd") || lower.includes("radeon")) {
        return { vendor: "amd", name, vramGb, vulkan: true };
      }
      if (lower.includes("intel")) {
        return { vendor: "intel", name, vramGb, vulkan: true };
      }
    }
  } catch {
    // Ignore parse failures and fall back to CPU.
  }
  return null;
}

export async function probeHardware(dataDir: string): Promise<HardwareProfile> {
  const platform = process.platform;
  const arch = process.arch;
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model?.trim() || `${platform}-${arch}`;
  const cpuCores = cpus.length || 1;
  const totalRamGb = round1(os.totalmem() / GIB);
  const freeRamGb = round1(os.freemem() / GIB);
  const freeDiskGb = getFreeDiskGb(dataDir);

  let gpu: GpuInfo = { vendor: "none", name: "CPU only", vramGb: 0 };

  if (platform === "darwin" && arch === "arm64") {
    gpu = {
      vendor: "apple",
      name: cpuModel,
      vramGb: round1(totalRamGb * 0.75),
      unifiedMemory: true,
    };
  } else {
    const nvidia = await detectNvidia();
    if (nvidia) {
      gpu = nvidia;
    } else if (platform === "linux") {
      gpu = (await detectLinuxNonNvidia()) ?? gpu;
    } else if (platform === "win32") {
      gpu = (await detectWindowsNonNvidia()) ?? gpu;
    }
  }

  const hw: HardwareProfile = {
    platform,
    arch,
    cpuModel,
    cpuCores,
    totalRamGb,
    freeRamGb,
    freeDiskGb,
    gpu,
  };

  if (platform === "darwin" && arch === "arm64") {
    const activeWiredLimitMb = await readMacosWiredLimitMb();
    return withMacosMemoryLimit(hw, { activeWiredLimitMb });
  }

  return hw;
}
