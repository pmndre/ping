import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PACKAGE_VERSION,
  parseSha256Sums,
  resolveManagedAppDir,
  resolvePingPaths,
  upgradePing,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeFakeBundle(version: string, marker = "ok"): { archive: Buffer; sums: string } {
  const dir = makeTmpDir("ping-bundle-");
  try {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "ping", version, type: "module", private: true }) + "\n",
    );
    fs.writeFileSync(
      path.join(dir, "dist", "cli.js"),
      `#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log(${JSON.stringify(version)});\nelse console.log(${JSON.stringify(marker)});\n`,
    );
    const outPath = path.join(dir, "ping-dist.tar.gz");
    execFileSync("tar", ["-czf", outPath, "-C", dir, "dist", "package.json"], {
      windowsHide: true,
    });
    const archive = fs.readFileSync(outPath);
    const sums = `${sha256(archive)}  ping-dist.tar.gz\n`;
    return { archive, sums };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function startFileServer(
  routes: Record<string, Buffer | string>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const key = req.url ?? "/";
    const payload = routes[key];
    if (payload === undefined) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("parseSha256Sums matches filenames with optional asterisk or path prefix", () => {
  const digest = "a".repeat(64);
  const content = [
    "# comment",
    `${"b".repeat(64)}  other.tar.gz`,
    `${digest.toUpperCase()}  *release/ping-dist.tar.gz`,
  ].join("\n");
  assert.equal(parseSha256Sums(content, "ping-dist.tar.gz"), digest);
  assert.equal(parseSha256Sums(content, "missing.tar.gz"), null);
});

test("resolveManagedAppDir distinguishes source checkout from managed install", () => {
  const home = makeTmpDir("ping-managed-");
  try {
    const paths = resolvePingPaths(home);
    const fromRepo = resolveManagedAppDir(paths, path.join(repoRoot, "dist"));
    assert.equal(fromRepo.managed, false);
    assert.equal(fromRepo.sourceCheckout, repoRoot);

    fs.mkdirSync(path.join(paths.appDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(paths.appDir, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const fromManaged = resolveManagedAppDir(paths, path.join(paths.appDir, "dist"));
    assert.equal(fromManaged.managed, true);
    assert.equal(fromManaged.appDir, paths.appDir);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("upgradePing verifies SHA-256, swaps app dir atomically, and skips when up to date", async () => {
  const home = makeTmpDir("ping-upgrade-test-");
  const appDir = path.join(home, "app");
  fs.mkdirSync(path.join(appDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(appDir, "dist", "cli.js"), "console.log('old');\n");

  const v2 = makeFakeBundle("0.2.0", "new-v2");
  const srv = await startFileServer({
    "/SHA256SUMS": v2.sums,
    "/ping-dist.tar.gz": v2.archive,
  });

  try {
    const first = await upgradePing({
      home,
      appDir,
      releaseBaseUrl: srv.url,
    });
    assert.equal(first.updated, true);
    assert.equal(first.currentVersion, "0.1.0");
    assert.equal(first.nextVersion, "0.2.0");
    const installedPkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
    assert.equal(installedPkg.version, "0.2.0");

    // Second run with same version should be a no-op.
    const second = await upgradePing({
      home,
      appDir,
      releaseBaseUrl: srv.url,
    });
    assert.equal(second.updated, false);
    assert.equal(second.currentVersion, "0.2.0");

    // Force reinstall succeeds.
    const forced = await upgradePing({
      home,
      appDir,
      releaseBaseUrl: srv.url,
      force: true,
    });
    assert.equal(forced.updated, true);
  } finally {
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("upgradePing rejects corrupted checksum without disturbing existing install", async () => {
  const home = makeTmpDir("ping-upgrade-bad-");
  const appDir = path.join(home, "app");
  fs.mkdirSync(path.join(appDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(appDir, "dist", "cli.js"), "console.log('intact');\n");

  const v2 = makeFakeBundle("0.2.0");
  const srv = await startFileServer({
    "/SHA256SUMS": `${"0".repeat(64)}  ping-dist.tar.gz\n`,
    "/ping-dist.tar.gz": v2.archive,
  });

  try {
    await assert.rejects(
      () => upgradePing({ home, appDir, releaseBaseUrl: srv.url, retries: 1 }),
      /SHA-256 verification failed/i,
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
    assert.equal(pkg.version, "0.1.0");
    assert.match(fs.readFileSync(path.join(appDir, "dist", "cli.js"), "utf8"), /intact/);
  } finally {
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("pack-release.mjs builds a verifiable, runnable ping-dist.tar.gz bundle", () => {
  const outDir = makeTmpDir("ping-pack-out-");
  const extractDir = makeTmpDir("ping-pack-extract-");
  try {
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "pack-release.mjs"), "--out-dir", outDir],
      { cwd: repoRoot, windowsHide: true },
    );

    const archivePath = path.join(outDir, "ping-dist.tar.gz");
    const sumsText = fs.readFileSync(path.join(outDir, "SHA256SUMS"), "utf8");
    const expected = parseSha256Sums(sumsText, "ping-dist.tar.gz");
    assert.equal(expected, sha256(fs.readFileSync(archivePath)));

    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { windowsHide: true });
    const ver = execFileSync(
      process.execPath,
      [path.join(extractDir, "dist", "cli.js"), "--version"],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    assert.equal(ver, PACKAGE_VERSION);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

if (process.platform !== "win32") {
  test("install.sh installs bundled node + ping bundle, writes shim, and survives rm --all", async () => {
    const sandbox = makeTmpDir("ping-install-sh-");
    const outDir = path.join(sandbox, "release");
    const fakeHome = path.join(sandbox, "home");
    const pingHome = path.join(fakeHome, ".ping");
    const binDir = path.join(fakeHome, ".local", "bin");
    fs.mkdirSync(fakeHome, { recursive: true });

    // 1. Pack the real ping-dist.tar.gz bundle.
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "pack-release.mjs"), "--out-dir", outDir],
      { cwd: repoRoot, windowsHide: true },
    );

    // 2. Build a tiny local Node tarball wrapping the current node binary so the test needs no internet.
    const nodeVersion = "v22.24.0";
    const osTag = process.platform === "darwin" ? "darwin" : "linux";
    const archTag = process.arch === "arm64" ? "arm64" : "x64";
    const nodeBase = `node-${nodeVersion}-${osTag}-${archTag}`;
    const nodeStage = path.join(sandbox, "node-stage");
    fs.mkdirSync(path.join(nodeStage, nodeBase, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(nodeStage, nodeBase, "bin", "node"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      { mode: 0o755 },
    );
    const nodeArchiveName = `${nodeBase}.tar.gz`;
    const nodeArchivePath = path.join(sandbox, nodeArchiveName);
    execFileSync("tar", ["-czf", nodeArchivePath, "-C", nodeStage, nodeBase]);
    const nodeArchive = fs.readFileSync(nodeArchivePath);
    const nodeSums = `${sha256(nodeArchive)}  ${nodeArchiveName}\n`;

    const srv = await startFileServer({
      [`/${nodeVersion}/SHASUMS256.txt`]: nodeSums,
      [`/${nodeVersion}/${nodeArchiveName}`]: nodeArchive,
      "/release/SHA256SUMS": fs.readFileSync(path.join(outDir, "SHA256SUMS")),
      "/release/ping-dist.tar.gz": fs.readFileSync(path.join(outDir, "ping-dist.tar.gz")),
    });

    try {
      const env = {
        ...process.env,
        HOME: fakeHome,
        SHELL: "/bin/zsh",
        PING_HOME: pingHome,
        PING_BIN_DIR: binDir,
        PING_NODE_VERSION: nodeVersion,
        PING_NODE_DIST_URL: srv.url,
        PING_RELEASE_URL: `${srv.url}/release`,
      };

      const { stdout } = await execFileAsync("sh", [path.join(repoRoot, "install.sh")], {
        env,
        encoding: "utf8",
      });
      assert.match(stdout, new RegExp(`Installed ping v${PACKAGE_VERSION.replace(/\./g, "\\.")}`));

      const shim = path.join(binDir, "pingd");
      assert.ok(fs.existsSync(shim));
      assert.equal((await execFileAsync(shim, ["--version"], { env, encoding: "utf8" })).stdout.trim(), PACKAGE_VERSION);
      assert.match(fs.readFileSync(path.join(fakeHome, ".zshrc"), "utf8"), new RegExp(binDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      // Re-running install.sh should reuse the cached Node runtime.
      const { stdout: rerun } = await execFileAsync("sh", [path.join(repoRoot, "install.sh")], {
        env,
        encoding: "utf8",
      });
      assert.match(rerun, /Using bundled Node/);

      // Running `pingd rm --all` should wipe models/cache/inference runtimes while preserving the install.
      fs.mkdirSync(path.join(pingHome, "models", "dummy"), { recursive: true });
      fs.mkdirSync(path.join(pingHome, "runtime", "lamq"), { recursive: true });
      const { stdout: rmOut } = await execFileAsync(shim, ["rm", "--all"], { env, encoding: "utf8" });
      assert.match(rmOut, /kept pingd install/);
      assert.equal(fs.existsSync(path.join(pingHome, "models")), false);
      assert.equal(fs.existsSync(path.join(pingHome, "runtime", "lamq")), false);
      assert.equal(fs.existsSync(path.join(pingHome, "app", "dist", "cli.js")), true);
      assert.equal(fs.existsSync(path.join(pingHome, "runtime", "node", "node")), true);
      assert.equal((await execFileAsync(shim, ["--version"], { env, encoding: "utf8" })).stdout.trim(), PACKAGE_VERSION);
    } finally {
      await srv.close();
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
