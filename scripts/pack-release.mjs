import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseOutDir(argv) {
  const idx = argv.indexOf("--out-dir");
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return path.join(rootDir, "release");
}

function copyRuntimeJs(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRuntimeJs(src, dst);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      fs.copyFileSync(src, dst);
      if (entry.name === "cli.js") {
        try { fs.chmodSync(dst, 0o755); } catch {}
      }
    }
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const typesSrc = fs.readFileSync(path.join(rootDir, "src", "types.ts"), "utf8");
const match = typesSrc.match(/export const PACKAGE_VERSION = "([^"]+)";/);
if (!match || match[1] !== pkg.version) {
  throw new Error(
    `Version mismatch: package.json has "${pkg.version}" but src/types.ts PACKAGE_VERSION has "${match?.[1] ?? "missing"}"`,
  );
}

const distDir = path.join(rootDir, "dist");
if (!fs.existsSync(path.join(distDir, "cli.js"))) {
  throw new Error("dist/cli.js is missing. Run `npm run build` first.");
}

const outDir = parseOutDir(process.argv.slice(2));
fs.mkdirSync(outDir, { recursive: true });

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-release-stage-"));
try {
  copyRuntimeJs(distDir, path.join(stageDir, "dist"));
  fs.writeFileSync(
    path.join(stageDir, "package.json"),
    JSON.stringify(
      {
        name: "ping",
        version: pkg.version,
        type: "module",
        private: true,
      },
      null,
      2,
    ) + "\n",
  );
  const licensePath = path.join(rootDir, "LICENSE");
  if (fs.existsSync(licensePath)) {
    fs.copyFileSync(licensePath, path.join(stageDir, "LICENSE"));
  }

  const archiveName = "ping-dist.tar.gz";
  const archivePath = path.join(outDir, archiveName);
  const entries = fs.readdirSync(stageDir).sort();
  execFileSync("tar", ["-czf", archivePath, "-C", stageDir, ...entries], {
    stdio: "inherit",
    windowsHide: true,
  });

  const digest = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex");
  const sumsPath = path.join(outDir, "SHA256SUMS");
  fs.writeFileSync(sumsPath, `${digest}  ${archiveName}\n`);

  const size = fs.statSync(archivePath).size;
  console.log(`packed ${archivePath} (${size} bytes, sha256=${digest})`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
