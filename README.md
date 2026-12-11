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

## Quick start

```bash
npm install -g @pmndre/ping   # binary is `pingd` so it won't shadow system `ping`
pingd setup                   # pick models to download or remove
pingd endpoints               # print Pine models.json for installed models
pingd                         # start idle scheduler on http://127.0.0.1:7464/v1
```

## How it works

- **Setup (`pingd setup`):** inspects CPU, RAM/VRAM, GPU, and free disk, then opens a multi-select list of fitting builds (`Space` toggles; `Enter` downloads checked models and deletes unchecked installed or partial ones).
  - **Qwen4-35B-A3B** (35B MoE, 3B active): stronger reasoning, knowledge, and tool use. Picked when an in-RAM build fits comfortably (24+ GB Apple Silicon, 16+ GB CUDA, or 16 GB Apple Silicon with a raised GPU limit).
  - **Inkling-2-Mini** (26.4B MoE, 5.4B active): smaller footprint with fast drafted decode and prefill via a 179 MB 4-bit DSpark drafter on Apple Silicon and Linux CUDA. Picked on tighter RAM/VRAM (avoids SSD splitting), low disk, or CPU-only machines.
- **Scheduler (`pingd`):** boots idle at 0 GB loaded (exits if nothing is installed). Loads a model on the first OpenAI request, keeps it warm across calls, finishes in-flight work before swapping, and unloads after 15 min idle (`--idle-timeout`).
- **Runtimes:** isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) with speculative drafting (and SSD-split builds) on Apple Silicon and Linux CUDA (falls back to `llama.cpp`); prebuilt `llama-server` ([llama.cpp](https://github.com/ggml-org/llama.cpp)) + Unsloth Dynamic GGUFs on Windows, Intel Mac, AMD, and CPU. Downloads resume on disconnect and verify SHA-256. Data lives in `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).
- **Apple Silicon GPU limit:** macOS caps GPU-wired RAM at ~75%. `pingd setup` can reserve a fixed amount for macOS & apps (or keep the default without `sudo`), showing the split and updating recommendations live (e.g. reserving 2 GB on a 16 GB Mac unlocks in-RAM Qwen4 `11.8 GB`). On launch, `pingd` / `pingd start` applies `sudo sysctl iogpu.wired_limit_mb=<MB>` behind a process-bound root guard that restores `0` on exit, crash, or `SIGKILL`. Linux/Windows have no live equivalent: discrete GPUs already use 100% VRAM, and APU/iGPU pools require a reboot (`amdgpu.gttsize` / `ttm.pages_limit` or BIOS).

## Commands

```bash
pingd                                   # Start idle on-demand scheduler
pingd setup                             # Select models to download or remove
pingd endpoints                         # Print Pine models.json (or GET /ping/endpoints)
pingd start [--wait] | status | stop    # Manage background daemon
pingd models | doctor | logs            # List variants, inspect hardware, or view logs
pingd pull -m <model> --variant <name>  # Download a variant non-interactively
pingd rm [-m <model> --variant <name>]  # Remove a variant (--cache or --all to wipe)

-p, --port <n>                          # Port to listen on (default: 7464)
--host <addr>                           # Bind address (default: 127.0.0.1)
--idle-timeout <minutes>                # Unload active model after N idle minutes (default: 15, 0 keeps loaded)
-m, --model <id>                        # Model for pull/rm: auto, inkling-2-mini (inkling), qwen4-35b-a3b (qwen4)
--variant <name>                        # Specific variant for pull/rm (e.g. 11.8gb, 8.9gb, 5.4gb)
--engine <kind>                         # Runtime backend: auto, lamq, or llama (default: auto)
--tier <size>                           # Size tier for pull: auto, tiny, small, medium, large (--tiny shorthand)
--router-mode <mode>                    # LAMQ split-model routing: stock, balanced, or fast
--context <tokens>                      # Context window size override
--home <dir>                            # Data directory (default: ~/.ping or %LOCALAPPDATA%\ping)
--wait                                  # Wait until ready (for start)
--offline                               # Refuse network downloads
--json                                  # Emit JSON or NDJSON output
-q, --quiet                             # Suppress interactive progress output
-n, --lines <n>                         # Number of log lines for logs (default: 60)
--cache                                 # Remove only temp archives and .part files (for rm)
--all                                   # Remove runtime, cache, and all models (for rm)
-h, --help                              # Show help
-v, --version                           # Show version
```

## Embedding

Zero runtime dependencies (Node 20+). Embed as a child process or import directly:

- **Subprocess:** inspect with `pingd models --json`, manage models with `pingd pull`/`rm`, run `pingd serve --idle-timeout 15 --port <n> --json`, read live status via stdout NDJSON, SSE `GET /ping/events`, or `GET /ping/status`, and wire up the provider via `GET /ping/endpoints` (or `/v1/models` + `/props`).
- **In-process:**

```ts
import { PingServer } from "@pmndre/ping";

const server = new PingServer(
  { host: "127.0.0.1", port: 0, idleTimeoutMin: 15 },
  { onStatus: (status) => { /* active model, loading state, activity */ } },
);
const { url, ready } = await server.start();
await ready; // idle at 0 GB; POST `${url}/v1/chat/completions` for any installed model
```

## License

MIT. Weights are Apache-2.0 (`thinkingmachines/Inkling-2-Mini`, `Qwen/Qwen4-35B-A3B`).
