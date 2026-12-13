<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="ping" width="320">
  </picture>
</h1>

One-command local AI scheduler. Works with any OpenAI client, and pairs with [Pine](https://github.com/pmndre/pine) for local agentic tool use with no cloud keys or manual setup.

<p align="center">
  <img src="docs/images/terminal.png" alt="pingd on-demand scheduler running in macOS terminal" width="780">
</p>

## Install

No Node, npm, or dev tools needed. The installer fetches a private, official Node runtime into `~/.ping` (`%LOCALAPPDATA%\ping` on Windows), verifies SHA-256 checksums, and puts `pingd` on your `PATH` (named `pingd` so it doesn't shadow system `ping`).

**macOS & Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/pmndre/ping/main/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/pmndre/ping/main/install.ps1 | iex
```

Update anytime with `pingd upgrade` (replaces only the app bundle and reuses the cached Node runtime). To uninstall, remove `~/.local/bin/pingd` and `~/.ping` (or `%LOCALAPPDATA%\ping` on Windows).

## Quick start

```bash
pingd                         # runs setup on first start, then starts idle scheduler on http://127.0.0.1:7464/v1
pingd endpoints               # print Pine models.json for installed models
```

## How it works

- **First start & setup (`pingd` / `pingd setup`):** when no models are installed, `pingd` (or `pingd start`) runs interactive setup automatically and then starts the idle scheduler right away. Setup checks CPU, RAM/VRAM, GPU, and free disk, then opens a multi-select list of fitting builds (`Space` toggles; `Enter` downloads checked models and removes unchecked installed or partial ones). Run `pingd setup` anytime later to add or remove models.
  - **Qwen4-35B-A3B** (35B MoE, 3B active): stronger reasoning, knowledge, and tool use. Picked when an in-RAM build fits comfortably (24+ GB Apple Silicon, 16+ GB CUDA, or 16 GB Apple Silicon with a raised GPU limit).
  - **Inkling-2-Mini** (26.4B MoE, 5.4B active): smaller footprint with fast drafted decode and prefill via a 179 MB 4-bit DSpark drafter on Apple Silicon and Linux CUDA. Picked on tighter RAM/VRAM (avoids SSD splitting), low disk, or CPU-only machines.
- **Scheduler (`pingd`):** once models are installed (or right after first-start setup), boots idle at 0 GB loaded. Non-interactive, `--json`, `--quiet`, and `--offline` runs exit if nothing is installed. Loads a model on the first OpenAI request, keeps it warm across calls, finishes in-flight work before swapping, and unloads after 15 min idle (`--idle-timeout`).
- **Config & discovery:** bind address (`host`) and `port` live in `~/.ping/config.json` (`%LOCALAPPDATA%\ping\config.json` on Windows; defaults `127.0.0.1` and `7464`). `pingd` reads them before starting rather than taking CLI flags, so other local services can discover the endpoint straight from that file.
- **Runtimes:** isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) with speculative drafting (and SSD-split builds) on Apple Silicon and Linux CUDA (falls back to `llama.cpp`); prebuilt `llama-server` ([llama.cpp](https://github.com/ggml-org/llama.cpp)) + Unsloth Dynamic GGUFs on Windows, Intel Mac, AMD, and CPU. Downloads pull public Hugging Face repos with no account needed, resume on disconnect, and verify SHA-256. Data lives in `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).
- **Apple Silicon GPU limit:** macOS caps GPU-wired RAM at ~75%. Setup can reserve a fixed amount for macOS & apps (or keep the default without `sudo`), showing the split and updating recommendations live (e.g. reserving 2 GB on a 16 GB Mac unlocks in-RAM Qwen4 `11.8 GB`). On launch, `pingd` / `pingd start` applies `sudo sysctl iogpu.wired_limit_mb=<MB>` behind a process-bound root guard that restores `0` on exit, crash, or `SIGKILL`. Linux/Windows have no live equivalent: discrete GPUs already use 100% VRAM, and APU/iGPU pools require a reboot (`amdgpu.gttsize` / `ttm.pages_limit` or BIOS).

## Commands

```bash
pingd                                   # Start idle scheduler (runs setup on first start)
pingd setup                             # Add or remove models (automatic on first start)
pingd endpoints                         # Print Pine models.json (or GET /ping/endpoints)
pingd start [--wait] | status | stop    # Manage background daemon (setup on first start)
pingd models | doctor | logs            # List variants, inspect hardware, or view logs
pingd pull -m <model> --variant <name>  # Download a variant non-interactively
pingd rm [-m <model> --variant <name>]  # Remove a variant (--cache or --all to wipe)
pingd upgrade [vX.Y.Z]                  # Update pingd from GitHub Releases (--force)

--idle-timeout <min>                    # Unload after N idle min (default: 15, 0 off)
-m, --model <id>                        # Model for pull/rm: auto, inkling, qwen4
--variant <name>                        # Variant for pull/rm (11.8gb, 8.9gb, 5.4gb)
--engine <kind>                         # Backend: auto, lamq, or llama (default: auto)
--tier <size>                           # Tier: auto|tiny|small|medium|large (--tiny)
--router-mode <mode>                    # LAMQ split routing: stock, balanced, or fast
--context <tokens>                      # Context window size override
--home <dir>                            # Data dir (~/.ping or %LOCALAPPDATA%\ping)
--wait                                  # Wait until ready (for start)
--offline                               # Refuse network downloads
--json                                  # Emit JSON or NDJSON output
-q, --quiet                             # Suppress interactive progress output
-n, --lines <n>                         # Log lines to show (default: 60)
--cache                                 # Remove temp archives and .part files (rm)
--all                                   # Delete runtimes, cache, and models (rm)
--force                                 # Reinstall even if up to date (upgrade)
-h, --help                              # Show help
-v, --version                           # Show version
```

## Embedding

Zero runtime dependencies. Drive `pingd` as a subprocess from any language: set `host` and `port` in `config.json`, inspect variants with `pingd models --json`, manage weights with `pingd pull`/`rm`, run `pingd serve --idle-timeout 15 --json`, read live status via stdout NDJSON, SSE `GET /ping/events`, or `GET /ping/status`, and wire up clients via `GET /ping/endpoints` (or `/v1/models` + `/props`).

For in-process Node use, clone the repo, run `npm run build`, and import `PingServer` from `./dist/index.js`:

```ts
import { PingServer } from "./dist/index.js";

const server = new PingServer(
  { host: "127.0.0.1", port: 0, idleTimeoutMin: 15 },
  { onStatus: (status) => { /* active model, loading state, activity */ } },
);
const { url, ready } = await server.start();
await ready; // idle at 0 GB; POST `${url}/v1/chat/completions` for any installed model
```

## License

MIT. Weights are Apache-2.0 (`thinkingmachines/Inkling-2-Mini`, `Qwen/Qwen4-35B-A3B`).
