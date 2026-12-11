import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { downloadFile, isModelCached, pullHfModel, sha256File } from "../src/download.js";

function sha256Buf(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test("pullHfModel downloads, verifies SHA-256, resumes partial files, and skips cached files", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-dl-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const files = new Map<string, Buffer>([
    ["config.json", Buffer.from(JSON.stringify({ model_type: "qwen4_moe" }))],
    ["weights.bin", crypto.randomBytes(128 * 1024)],
  ]);

  let failFirstWeights = true;
  let rangeHits = 0;
  let totalFetches = 0;

  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/models/testorg/testrepo/tree/main") {
      const payload = [
        { type: "file", path: "README.md", size: 10 },
        ...[...files.entries()].map(([name, buf]) => ({
          type: "file",
          path: name,
          size: buf.length,
          lfs: { oid: sha256Buf(buf), size: buf.length },
        })),
      ];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    const prefix = "/testorg/testrepo/resolve/main/";
    if (url.pathname.startsWith(prefix)) {
      const rel = decodeURIComponent(url.pathname.slice(prefix.length));
      const buf = files.get(rel);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      totalFetches++;

      if (rel === "weights.bin" && failFirstWeights) {
        failFirstWeights = false;
        res.writeHead(503);
        res.end("temporary overload");
        return;
      }

      const range = req.headers.range;
      if (range && range.startsWith("bytes=")) {
        rangeHits++;
        const start = Number(range.slice(6).split("-")[0]);
        const slice = buf.subarray(start);
        res.writeHead(206, {
          "content-length": slice.length,
          "content-range": `bytes ${start}-${buf.length - 1}/${buf.length}`,
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, { "content-length": buf.length });
      res.end(buf);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Pre-seed a valid partial file for weights.bin to exercise Range resume.
  const modelDir = path.join(tmpDir, "model");
  fs.mkdirSync(modelDir, { recursive: true });
  const fullWeights = files.get("weights.bin")!;
  fs.writeFileSync(path.join(modelDir, "weights.bin.part"), fullWeights.subarray(0, 40_000));

  const progressEvents: number[] = [];
  const res1 = await pullHfModel({
    repo: "testorg/testrepo",
    destDir: modelDir,
    hfBaseUrl: baseUrl,
    onProgress: (p) => progressEvents.push(p.percent),
  });

  assert.equal(rangeHits >= 1, true, "expected Range resume request");
  assert.equal(isModelCached(modelDir), true);
  assert.equal(await sha256File(path.join(modelDir, "weights.bin")), sha256Buf(fullWeights));
  assert.equal(res1.files.length, 2); // README.md skipped
  assert.equal(progressEvents[progressEvents.length - 1], 100);

  // Second pull should be a zero-network fast cache hit on files.
  const fetchesBefore = totalFetches;
  const res2 = await pullHfModel({
    repo: "testorg/testrepo",
    destDir: modelDir,
    hfBaseUrl: baseUrl,
  });
  assert.equal(totalFetches, fetchesBefore);
  assert.equal(res2.downloadedBytes, 0);
});

test("downloadFile rejects corrupted SHA-256 and cleans up partial file", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-corrupt-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const srv = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from("corrupted payload"));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = (srv.address() as { port: number }).port;

  const dest = path.join(tmpDir, "bad.bin");
  await assert.rejects(
    () =>
      downloadFile({
        url: `http://127.0.0.1:${port}/bad.bin`,
        destPath: dest,
        expectedSize: Buffer.byteLength("corrupted payload"),
        expectedSha256: "0".repeat(64),
        retries: 2,
      }),
    /SHA-256 verification failed/,
  );
  assert.equal(fs.existsSync(dest), false);
});

test("pullHfModel supports includeFiles filtering and renameSuffix rewriting", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ping-filter-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const wanted = Buffer.from("wanted-gguf-bytes");
  const ignored = Buffer.from("unused-other-quant");

  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/models/testorg/ggufrepo/tree/main/Mainline_Support") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            type: "file",
            path: "Mainline_Support/model-Q2.gguf_file",
            size: wanted.length,
            lfs: { oid: sha256Buf(wanted), size: wanted.length },
          },
          {
            type: "file",
            path: "Mainline_Support/model-Q4.gguf_file",
            size: ignored.length,
            lfs: { oid: sha256Buf(ignored), size: ignored.length },
          },
        ]),
      );
      return;
    }
    if (url.pathname === "/testorg/ggufrepo/resolve/main/Mainline_Support/model-Q2.gguf_file") {
      res.writeHead(200, { "content-length": wanted.length });
      res.end(wanted);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = (srv.address() as { port: number }).port;

  const modelDir = path.join(tmpDir, "inkling");
  const res = await pullHfModel({
    repo: "testorg/ggufrepo",
    subpath: "Mainline_Support",
    includeFiles: ["model-Q2.gguf_file"],
    renameSuffix: [".gguf_file", ".gguf"],
    destDir: modelDir,
    hfBaseUrl: `http://127.0.0.1:${port}`,
  });

  assert.equal(res.files.length, 1);
  assert.equal(fs.existsSync(path.join(modelDir, "model-Q2.gguf")), true);
  assert.equal(fs.existsSync(path.join(modelDir, "model-Q4.gguf")), false);
  assert.equal(isModelCached(modelDir), true);
});
