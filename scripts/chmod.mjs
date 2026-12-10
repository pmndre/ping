import fs from "node:fs";
import path from "node:path";

const cli = path.resolve("dist/src/cli.js");
const flat = path.resolve("dist/cli.js");
if (fs.existsSync(cli)) {
  try { fs.chmodSync(cli, 0o755); } catch {}
}
if (fs.existsSync(flat)) {
  try { fs.chmodSync(flat, 0o755); } catch {}
}
