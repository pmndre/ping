import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractArchive } from "./archive.js";
import { downloadFile } from "./download.js";
import { ensureDir, resolvePingPaths, type PingPaths } from "./paths.js";
import { PACKAGE_VERSION } from "./types.js";

export const GITHUB_REPO = "pmndre/ping";
export const RELEASE_ARCHIVE_NAME = "ping-dist.tar.gz";
export const RELEASE_SUMS_NAME = "SHA256SUMS";
export const DEFAULT_RELEASE_BASE_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download`;

export interface UpgradeOptions {
  home?: string;
  /** Override target app directory (defaults to managed install dir). */
  appDir?: string;
  /** Optional version tag to install (e.g. "v0.2.0" or "0.2.0"). Defaults to latest release. */
  tag?: string;
  /** Override release download base URL (useful for mirrors or tests). */
  releaseBaseUrl?: string;
  /** Reinstall even when the downloaded version matches the current version. */
  force?: boolean;
  /** Download retry attempts (default 3). */
  retries?: number;
  signal?: AbortSignal;
}

export interface UpgradeResult {
  updated: boolean;
  currentVersion: string;
  nextVersion: string;
  appDir: string;
  archiveUrl: string;
}

export interface ManagedInstallInfo {
  appDir: string;
  managed: boolean;
  sourceCheckout?: string;
}

/** Parse a standard `SHA256SUMS` file and return the lowercase hex digest for `filename`. */
export function parseSha256Sums(content: string, filename: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const [, digest, rawName] = match;
    if (!digest || !rawName) continue;
    const base = path.posix.basename(rawName.trim().replace(/\\/g, "/"));
    if (base === filename || rawName.trim() === filename) {
      return digest.toLowerCase();
    }
  }
  return null;
}

/**
 * Locate the managed `app` directory for self-upgrades, or detect when `pingd` is
 * being run directly from a source git checkout.
 */
export function resolveManagedAppDir(
  paths: PingPaths,
  cliModuleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): ManagedInstallInfo {
  const envAppDir = process.env.PING_APP_DIR?.trim();
  if (envAppDir) {
    return { appDir: path.resolve(envAppDir), managed: true };
  }

  const parentDir = path.resolve(cliModuleDir, "..");
  if (
    fs.existsSync(path.join(parentDir, "src", "cli.ts")) ||
    fs.existsSync(path.join(parentDir, ".git"))
  ) {
    return { appDir: paths.appDir, managed: false, sourceCheckout: parentDir };
  }

  if (
    path.basename(parentDir) === "app" &&
    fs.existsSync(path.join(parentDir, "package.json"))
  ) {
    return { appDir: parentDir, managed: true };
  }

  if (fs.existsSync(paths.appDir)) {
    return { appDir: paths.appDir, managed: true };
  }

  return { appDir: paths.appDir, managed: false };
}

function readPackageVersion(dir: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof raw.version === "string" && raw.version.length > 0 ? raw.version : null;
  } catch {
    return null;
  }
}

function resolveReleaseBaseUrl(opts: UpgradeOptions): string {
  const explicit = opts.releaseBaseUrl?.trim() || process.env.PING_RELEASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  if (opts.tag?.trim()) {
    const cleanTag = opts.tag.trim().replace(/^v?/, "v");
    return `https://github.com/${GITHUB_REPO}/releases/download/${encodeURIComponent(cleanTag)}`;
  }
  return DEFAULT_RELEASE_BASE_URL;
}

/**
 * Download the latest (or pinned) `ping-dist.tar.gz` release bundle from GitHub Releases,
 * verify its SHA-256 checksum, and atomically replace `~/.ping/app`.
 */
export async function upgradePing(opts: UpgradeOptions = {}): Promise<UpgradeResult> {
  const paths = resolvePingPaths(opts.home);

  let appDir: string;
  if (opts.appDir) {
    appDir = path.resolve(opts.appDir);
  } else {
    const info = resolveManagedAppDir(paths);
    if (!info.managed && !opts.force) {
      if (info.sourceCheckout) {
        throw new Error(
          `pingd is running from a source checkout (${info.sourceCheckout}). Update with \`git pull && npm run build\`, or install the standalone bundle with install.sh / install.ps1.`,
        );
      }
      throw new Error(
        `No managed ping installation found at ${info.appDir}. Reinstall with install.sh / install.ps1.`,
      );
    }
    appDir = info.appDir;
  }

  const baseUrl = resolveReleaseBaseUrl(opts);
  const sumsUrl = `${baseUrl}/${RELEASE_SUMS_NAME}`;
  const archiveUrl = `${baseUrl}/${RELEASE_ARCHIVE_NAME}`;

  const sumsRes = await fetch(sumsUrl, {
    headers: { "user-agent": `pmndre-ping/${PACKAGE_VERSION}` },
    redirect: "follow",
    signal: opts.signal ?? AbortSignal.timeout(30_000),
  });
  if (!sumsRes.ok) {
    throw new Error(`Failed to fetch release checksums from ${sumsUrl}: HTTP ${sumsRes.status}`);
  }
  const sumsText = await sumsRes.text();
  const expectedSha256 = parseSha256Sums(sumsText, RELEASE_ARCHIVE_NAME);
  if (!expectedSha256) {
    throw new Error(`Checksum for ${RELEASE_ARCHIVE_NAME} not found in ${sumsUrl}`);
  }

  const parentDir = path.dirname(appDir);
  ensureDir(parentDir);
  const workDir = fs.mkdtempSync(path.join(parentDir, ".ping-upgrade-"));
  const archivePath = path.join(workDir, RELEASE_ARCHIVE_NAME);
  const stageDir = path.join(workDir, "app");

  try {
    await downloadFile({
      url: archiveUrl,
      destPath: archivePath,
      expectedSha256,
      retries: opts.retries ?? 3,
      signal: opts.signal,
    });

    await extractArchive(archivePath, stageDir);

    const cliPath = path.join(stageDir, "dist", "cli.js");
    if (!fs.existsSync(cliPath)) {
      throw new Error("Downloaded release archive is missing dist/cli.js");
    }
    try {
      fs.chmodSync(cliPath, 0o755);
    } catch {}

    const nextVersion = readPackageVersion(stageDir);
    if (!nextVersion) {
      throw new Error("Downloaded release archive is missing a valid package.json version");
    }

    const currentVersion = readPackageVersion(appDir) ?? PACKAGE_VERSION;
    if (currentVersion === nextVersion && !opts.force) {
      return {
        updated: false,
        currentVersion,
        nextVersion,
        appDir,
        archiveUrl,
      };
    }

    const backupDir = path.join(parentDir, `.app.bak.${process.pid}.${Date.now()}`);
    const hadExisting = fs.existsSync(appDir);

    try {
      if (hadExisting) {
        fs.renameSync(appDir, backupDir);
      }
      fs.renameSync(stageDir, appDir);
    } catch (err) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(appDir)) {
        try {
          fs.renameSync(backupDir, appDir);
        } catch {}
      }
      throw err;
    }

    if (hadExisting && fs.existsSync(backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {}
    }

    return {
      updated: true,
      currentVersion,
      nextVersion,
      appDir,
      archiveUrl,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}
