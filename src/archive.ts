import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Extract a .tar.gz, .tgz, or .zip archive into `destDir` using OS-native tools
 * (zero npm dependencies; works on macOS, Linux, and Windows 10/11).
 */
export async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  const lower = archivePath.toLowerCase();

  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", destDir], {
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return;
  }

  if (lower.endsWith(".zip")) {
    if (process.platform === "win32") {
      try {
        // Windows 10 1803+ ships bsdtar which extracts .zip reliably and fast.
        await execFileAsync("tar", ["-xf", archivePath, "-C", destDir], {
          windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        });
        return;
      } catch {
        const escapedSrc = archivePath.replace(/'/g, "''");
        const escapedDst = destDir.replace(/'/g, "''");
        await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
          ],
          { windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
        );
        return;
      }
    }

    // macOS / Linux: prefer unzip, fall back to bsdtar or python3 zipfile.
    try {
      await execFileAsync("unzip", ["-oq", archivePath, "-d", destDir], {
        maxBuffer: 10 * 1024 * 1024,
      });
      return;
    } catch {
      await execFileAsync("tar", ["-xf", archivePath, "-C", destDir], {
        maxBuffer: 10 * 1024 * 1024,
      });
      return;
    }
  }

  throw new Error(`Unsupported archive format: ${path.basename(archivePath)}`);
}

/** Recursively find a file by exact basename inside `rootDir`. */
export function findFileRecursive(rootDir: string, targetNames: readonly string[]): string | null {
  const lowerSet = new Set(targetNames.map((n) => n.toLowerCase()));
  const stack: string[] = [rootDir];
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
      } else if (entry.isFile() && lowerSet.has(entry.name.toLowerCase())) {
        return full;
      }
    }
  }
  return null;
}
