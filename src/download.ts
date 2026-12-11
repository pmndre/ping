import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { getFreeDiskGb } from "./hardware.js";
import { PACKAGE_VERSION, type TransferProgress } from "./types.js";

export interface HfTreeFile {
  path: string;
  size: number;
  sha256?: string;
}

export interface DownloadFileOptions {
  url: string;
  destPath: string;
  expectedSize?: number;
  expectedSha256?: string;
  headers?: Record<string, string>;
  retries?: number;
  signal?: AbortSignal;
  onBytes?: (deltaBytes: number) => void;
}

export interface PullModelOptions {
  repo: string;
  subpath?: string;
  /** Optional list of exact relative file names (inside subpath) to download. */
  includeFiles?: readonly string[];
  /** Optional suffix rewrite applied when saving locally, e.g. [".gguf_file", ".gguf"]. */
  renameSuffix?: readonly [string, string];
  destDir: string;
  concurrency?: number;
  signal?: AbortSignal;
  hfBaseUrl?: string;
  onProgress?: (progress: TransferProgress) => void;
}

interface VerifiedManifest {
  repo: string;
  subpath?: string;
  files: Record<string, { size: number; mtimeMs: number; sha256?: string }>;
}

const VERIFIED_FILE = ".ping-verified.json";
const SKIP_FILES = new Set([".gitattributes", "README.md", ".gitignore"]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function hfHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": `pmndre-ping/${PACKAGE_VERSION}`,
  };
  const token = process.env.HF_TOKEN?.trim() || process.env.HUGGING_FACE_HUB_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Resumable single-file HTTP downloader with `.part` staging, Range resume,
 * exponential backoff retries, and optional SHA-256 verification.
 */
export async function downloadFile(opts: DownloadFileOptions): Promise<void> {
  const { url, destPath, expectedSize, expectedSha256, signal, onBytes } = opts;
  const maxRetries = opts.retries ?? 5;
  const partPath = `${destPath}.part`;

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  // Fast check if final file already exists with right size.
  if (fs.existsSync(destPath)) {
    const stat = fs.statSync(destPath);
    if (expectedSize === undefined || stat.size === expectedSize) {
      if (!expectedSha256) return;
      const digest = await sha256File(destPath);
      if (digest === expectedSha256) return;
      // Corrupted file on disk: remove and re-download.
      fs.unlinkSync(destPath);
    } else {
      fs.unlinkSync(destPath);
    }
  }

  let attempt = 0;
  while (true) {
    attempt++;
    try {
      let existingBytes = 0;
      if (fs.existsSync(partPath)) {
        const st = fs.statSync(partPath);
        if (expectedSize !== undefined && st.size > expectedSize) {
          fs.unlinkSync(partPath);
        } else {
          existingBytes = st.size;
        }
      }

      // If `.part` is already at exact expected size, skip HTTP and verify directly.
      if (expectedSize !== undefined && existingBytes === expectedSize && existingBytes > 0) {
        if (expectedSha256) {
          const digest = await sha256File(partPath);
          if (digest !== expectedSha256) {
            fs.unlinkSync(partPath);
            throw new Error(`SHA-256 mismatch on ${path.basename(destPath)}`);
          }
        }
        fs.renameSync(partPath, destPath);
        return;
      }

      const reqHeaders: Record<string, string> = {
        "user-agent": `pmndre-ping/${PACKAGE_VERSION}`,
        ...opts.headers,
      };
      if (existingBytes > 0) {
        reqHeaders.range = `bytes=${existingBytes}-`;
      }

      const res = await fetch(url, {
        headers: reqHeaders,
        redirect: "follow",
        signal,
      });

      if (res.status === 416 && existingBytes > 0) {
        // Range not satisfiable: discard partial file and retry from 0.
        try { fs.unlinkSync(partPath); } catch {}
        throw new Error(`HTTP 416 Range Not Satisfiable for ${path.basename(destPath)}`);
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }

      const append = res.status === 206 && existingBytes > 0;
      if (!append && existingBytes > 0) {
        // Server ignored Range and sent full file from byte 0.
        if (onBytes) onBytes(-existingBytes);
        existingBytes = 0;
      }

      if (!res.body) {
        throw new Error(`Empty response body for ${url}`);
      }

      const writeStream = fs.createWriteStream(partPath, { flags: append ? "a" : "w" });
      const nodeStream = Readable.fromWeb(res.body as any);

      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          nodeStream.destroy();
          writeStream.destroy();
          reject(signal?.reason ?? new Error("Download aborted"));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });

        nodeStream.on("data", (chunk: Buffer) => {
          if (onBytes) onBytes(chunk.length);
        });
        nodeStream.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          writeStream.destroy();
          reject(err);
        });
        writeStream.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          nodeStream.destroy();
          reject(err);
        });
        writeStream.on("finish", () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
        nodeStream.pipe(writeStream);
      });

      const finalStat = fs.statSync(partPath);
      if (expectedSize !== undefined && finalStat.size !== expectedSize) {
        throw new Error(
          `Incomplete download for ${path.basename(destPath)}: got ${finalStat.size} of ${expectedSize} bytes`,
        );
      }

      if (expectedSha256) {
        const digest = await sha256File(partPath);
        if (digest !== expectedSha256) {
          fs.unlinkSync(partPath);
          throw new Error(
            `SHA-256 verification failed for ${path.basename(destPath)} (expected ${expectedSha256.slice(0, 12)}, got ${digest.slice(0, 12)})`,
          );
        }
      }

      fs.renameSync(partPath, destPath);
      return;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= maxRetries) {
        throw new Error(
          `Failed to download ${path.basename(destPath)} after ${attempt} attempts: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const backoffMs = Math.min(15_000, 500 * 2 ** (attempt - 1));
      await sleep(backoffMs, signal);
    }
  }
}

/**
 * List all files in a Hugging Face repo (optionally scoped to `subpath`).
 */
export async function listHfFiles(
  repo: string,
  subpath?: string,
  hfBaseUrl = "https://huggingface.co",
  signal?: AbortSignal,
): Promise<HfTreeFile[]> {
  const base = hfBaseUrl.replace(/\/+$/, "");
  const treePath = subpath ? `${repo}/tree/main/${subpath}` : `${repo}/tree/main`;
  const url = `${base}/api/models/${treePath}?recursive=true`;
  const res = await fetch(url, { headers: hfHeaders(), signal });
  if (!res.ok) {
    throw new Error(`Failed to list Hugging Face repo ${repo}: HTTP ${res.status} ${res.statusText}`);
  }
  const items = (await res.json()) as Array<{
    type?: string;
    path?: string;
    size?: number;
    lfs?: { oid?: string; size?: number };
  }>;

  const files: HfTreeFile[] = [];
  for (const item of items) {
    if (item.type !== "file" || !item.path) continue;
    const baseName = path.posix.basename(item.path);
    if (SKIP_FILES.has(baseName)) continue;
    files.push({
      path: item.path,
      size: item.lfs?.size ?? item.size ?? 0,
      sha256: item.lfs?.oid,
    });
  }
  return files;
}

function readVerifiedManifest(destDir: string): VerifiedManifest | null {
  const file = path.join(destDir, VERIFIED_FILE);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as VerifiedManifest;
  } catch {
    return null;
  }
}

function writeVerifiedManifest(destDir: string, manifest: VerifiedManifest): void {
  const file = path.join(destDir, VERIFIED_FILE);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, file);
}

/** Check if a model directory already has a complete verified manifest on disk. */
export function isModelCached(destDir: string): boolean {
  const manifest = readVerifiedManifest(destDir);
  if (!manifest || Object.keys(manifest.files).length === 0) return false;
  for (const [rel, meta] of Object.entries(manifest.files)) {
    const full = path.join(destDir, rel);
    try {
      const st = fs.statSync(full);
      if (st.size !== meta.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Download and verify all files of a Hugging Face model repo (or subpath)
 * with resumable transfers, concurrency, disk space check, and live progress.
 */
export async function pullHfModel(opts: PullModelOptions): Promise<{
  destDir: string;
  files: HfTreeFile[];
  totalBytes: number;
  downloadedBytes: number;
}> {
  const hfBase = (opts.hfBaseUrl ?? "https://huggingface.co").replace(/\/+$/, "");
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  fs.mkdirSync(opts.destDir, { recursive: true });

  const allFiles = await listHfFiles(opts.repo, opts.subpath, hfBase, opts.signal);
  const includeSet = opts.includeFiles && opts.includeFiles.length > 0 ? new Set(opts.includeFiles) : null;
  const toLocalRel = (filePath: string): string => {
    let rel = opts.subpath && filePath.startsWith(`${opts.subpath}/`)
      ? filePath.slice(opts.subpath.length + 1)
      : filePath;
    if (opts.renameSuffix && rel.endsWith(opts.renameSuffix[0])) {
      rel = rel.slice(0, -opts.renameSuffix[0].length) + opts.renameSuffix[1];
    }
    return rel;
  };
  const files = includeSet
    ? allFiles.filter((f) => {
        const rawRel = opts.subpath && f.path.startsWith(`${opts.subpath}/`)
          ? f.path.slice(opts.subpath.length + 1)
          : f.path;
        return includeSet.has(rawRel) || includeSet.has(path.posix.basename(rawRel));
      })
    : allFiles;
  if (files.length === 0) {
    throw new Error(`No downloadable files found in ${opts.repo}${opts.subpath ? `/${opts.subpath}` : ""}`);
  }

  const prevManifest = readVerifiedManifest(opts.destDir);
  const nextManifest: VerifiedManifest = {
    repo: opts.repo,
    subpath: opts.subpath,
    files: { ...(prevManifest?.files ?? {}) },
  };

  // Compute what is already complete vs remaining.
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  let bytesAlreadyOnDisk = 0;
  let filesDone = 0;
  const pending: HfTreeFile[] = [];

  for (const f of files) {
    const relPath = toLocalRel(f.path);
    const localPath = path.join(opts.destDir, relPath);
    const verified = nextManifest.files[relPath];
    let ok = false;
    if (fs.existsSync(localPath)) {
      const st = fs.statSync(localPath);
      if (st.size === f.size) {
        if (verified && verified.size === f.size && Math.abs(verified.mtimeMs - st.mtimeMs) < 2) {
          ok = true;
        } else if (!f.sha256) {
          nextManifest.files[relPath] = { size: st.size, mtimeMs: st.mtimeMs };
          ok = true;
        }
      }
    }
    if (ok) {
      bytesAlreadyOnDisk += f.size;
      filesDone++;
    } else {
      // Account for partial bytes already downloaded.
      const partPath = `${localPath}.part`;
      if (fs.existsSync(partPath)) {
        const pst = fs.statSync(partPath);
        if (pst.size <= f.size) bytesAlreadyOnDisk += pst.size;
      }
      pending.push(f);
    }
  }

  // Disk space check before downloading remaining bytes.
  const remainingBytes = Math.max(0, totalBytes - bytesAlreadyOnDisk);
  const neededGb = remainingBytes / 1024 ** 3 + 0.5;
  const freeDiskGb = getFreeDiskGb(opts.destDir);
  if (freeDiskGb > 0 && remainingBytes > 100 * 1024 * 1024 && freeDiskGb < neededGb) {
    throw new Error(
      `Not enough free disk space in ${opts.destDir}: need ~${neededGb.toFixed(1)} GB, only ${freeDiskGb.toFixed(1)} GB available`,
    );
  }

  let bytesDone = bytesAlreadyOnDisk;
  let downloadedThisRun = 0;
  let currentFile = pending[0]?.path;
  const startedAt = Date.now();
  let lastEmit = 0;

  const emitProgress = (force = false) => {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 150) return;
    lastEmit = now;
    const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
    const speedBps = downloadedThisRun / elapsedSec;
    const left = Math.max(0, totalBytes - bytesDone);
    const etaSec = speedBps > 1024 ? Math.ceil(left / speedBps) : null;
    const percent = totalBytes > 0 ? Math.min(100, Math.round((bytesDone / totalBytes) * 1000) / 10) : 100;
    opts.onProgress({
      phase: "downloading",
      label: opts.repo,
      bytesDone,
      bytesTotal: totalBytes,
      filesDone,
      filesTotal: files.length,
      speedBps,
      etaSec,
      percent,
      currentFile,
    });
  };

  emitProgress(true);

  if (pending.length > 0) {
    // Download smaller metadata/config files first, then larger shards.
    pending.sort((a, b) => a.size - b.size);

    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const idx = cursor++;
        const file = pending[idx]!;
        const relPath = toLocalRel(file.path);
        const localPath = path.join(opts.destDir, relPath);
        const encodedPath = file.path.split("/").map(encodeURIComponent).join("/");
        const url = `${hfBase}/${opts.repo}/resolve/main/${encodedPath}`;
        currentFile = relPath;

        await downloadFile({
          url,
          destPath: localPath,
          expectedSize: file.size,
          expectedSha256: file.sha256,
          headers: hfHeaders(),
          signal: opts.signal,
          onBytes: (delta) => {
            bytesDone = Math.max(0, bytesDone + delta);
            downloadedThisRun = Math.max(0, downloadedThisRun + delta);
            emitProgress(false);
          },
        });

        const st = fs.statSync(localPath);
        nextManifest.files[relPath] = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha256: file.sha256,
        };
        filesDone++;
        writeVerifiedManifest(opts.destDir, nextManifest);
        emitProgress(true);
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, () => worker());
    await Promise.all(workers);
  }

  writeVerifiedManifest(opts.destDir, nextManifest);
  emitProgress(true);

  return {
    destDir: opts.destDir,
    files,
    totalBytes,
    downloadedBytes: downloadedThisRun,
  };
}
