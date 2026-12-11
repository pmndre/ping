<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="ping" width="320">
  </picture>
</h1>

Run a local AI scheduler with one command.
It is compatible with any OpenAI client. Ideally pair it to [Pine](https://github.com/pmndre/pine) for full agentic usage and tool calls without cloud subscriptions or complicated local setups.

<p align="center">
  <img src="docs/images/terminal.png" alt="pingd on-demand scheduler running in macOS terminal" width="780">
</p>

## Quick start

Install globally (the binary is called `pingd` so it won't shadow your system `ping`), pick the models you want, and start the scheduler:

```bash
npm install -g @pmndre/ping
pingd setup

# Print out all configured model endpoints (copy it into your harness or ADE)
pingd endpoints

# Start scheduler
pingd
```

`pingd setup` checks your RAM or VRAM, GPU, and free disk space, then opens a multi-select checklist of every variant that fits your machine (hardware-recommended pick first):

- **Qwen4-35B-A3B:** 35B MoE (3B active), stronger on reasoning, broad knowledge, and agentic tool use. Recommended when an all-in-RAM build fits comfortably in memory and on disk (for example, 24+ GB Apple Silicon or 16+ GB CUDA, or 16 GB Apple Silicon with a raised GPU memory limit).
- **Inkling-2-Mini:** 26.4B MoE (5.4B active), smaller footprint and fast drafted decode and prefill with a 179 MB 4-bit DSpark drafter on Apple Silicon and Linux CUDA. Recommended on tighter RAM or VRAM (where Qwen4 would have to stream from SSD), low free disk space, or modest CPU-only machines.

Toggle models with `Space` and press `Enter` to commit. Newly checked models download right away, and unchecking an installed or partially downloaded model removes it from disk.

### macOS GPU memory limit (Apple Silicon)

By default, macOS caps GPU-wired unified memory at roughly 75% of physical RAM. On Apple Silicon, `pingd setup` adds a first step where you can choose how much RAM to keep for macOS and desktop apps (or stick with the macOS default with no `sudo`):

- Each preset shows the exact split (for example, on a 24 GB Mac, keeping 4 GB for macOS & apps gives `ping` 20 GB; on a 16 GB Mac, keeping 2 GB gives `ping` 14 GB).
- Model recommendations shift right away based on the split you pick. Leaving 2 GB for macOS on a 16 GB Mac, for instance, unlocks full in-RAM `Qwen4-35B-A3B` (`11.8 GB`) instead of SSD splitting.
- When `pingd` (or `pingd start`) launches, it applies `sudo sysctl iogpu.wired_limit_mb=<MB>` using a tiny root guard bound to the `pingd` process. When `pingd` exits, or even if it crashes or receives `SIGKILL`, the guard restores macOS's default (`0`) automatically.

Linux and Windows don't have a live `sysctl` equivalent: discrete NVIDIA/AMD GPUs already dedicate 100% of their hardware VRAM, and unified-memory AMD APUs or Windows iGPUs adjust their GPU pool through kernel module parameters (`amdgpu.gttsize` / `ttm.pages_limit`) or BIOS/UEFI settings that require a reboot.

Once at least one model is installed, `pingd` starts the idle scheduler at `http://127.0.0.1:7464/v1` with 0 GB loaded (if nothing is installed yet, it exits and points you to `pingd setup`). Send an OpenAI request naming any installed model and `ping` loads it on demand, keeps it warm across repeated requests, finishes any in-flight request before unloading and switching to a different model, and unloads again after 15 minutes of inactivity (configurable with `--idle-timeout`).

Need the Pine `models.json` config for your installed models? Run `pingd endpoints` (or fetch `GET /ping/endpoints`).

## How it works

`ping` checks your CPU, RAM, GPU, and free disk space, then picks the fastest runtime:

- **Apple Silicon & Linux CUDA:** sets up an isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) runtime with speculative drafting (and SSD-split builds for smaller machines). Falls back to `llama.cpp` if anything goes wrong.
- **Windows, Intel Mac, AMD & CPU:** downloads prebuilt `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) with Unsloth Dynamic GGUF weights.

Downloads resume if interrupted and verify SHA-256 hashes. Everything stays inside `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).

## Commands

```bash
pingd                                   # Start the idle on-demand scheduler
pingd setup                             # Select models to download or remove
pingd endpoints                         # Print Pine models.json for installed models
pingd start --wait                      # Run the scheduler in the background
pingd status                            # Show live scheduler status and connections
pingd stop                              # Stop the background daemon
pingd models                            # List variants that fit this machine
pingd pull -m <model> --variant <name>  # Download a single variant non-interactively
pingd rm -m <model> --variant <name>    # Remove a specific installed variant
pingd rm --cache                        # Remove temp archives and partial downloads
pingd rm --all                          # Delete runtime, cache, and all models
pingd doctor                            # Inspect hardware, disk space, and installed models
pingd logs                              # Show recent daemon logs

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

## Embedding in an app

Bundling `ping` inside a host app like Pine? Skip the interactive picker. Run `pingd` as a managed child process or import `@pmndre/ping` straight into Node 20+ with zero runtime dependencies.

### Managed child process

1. **Inspect and install models.** Run `pingd models --json` to list what fits the machine, what's recommended, and what's installed, then install or remove models with `pingd pull -m <model> --variant <name>` and `pingd rm -m <model> --variant <name>`.
2. **Start the scheduler.** Spawn `pingd serve --idle-timeout 15 --port <n> --json` as a managed child process so your app owns its lifecycle and cleans it up on quit. It binds immediately at 0 GB loaded and switches between installed models per request.
3. **Stream progress and status.** Read NDJSON `PingStatus` lines from stdout, subscribe to SSE `GET /ping/events`, or poll `GET /ping/status` to watch `loading`, `ready`, `idle`, and live request `activity`.
4. **Wire up the provider.** Fetch `GET /ping/endpoints` (or inspect `GET /v1/models` and `GET /props`) and register `http://127.0.0.1:<port>/v1` automatically.

### In-process (Node / TypeScript)

If your host app is already Node or TypeScript, you don't need a subprocess at all: instantiate `PingServer` directly.

```ts
import { PingServer } from "@pmndre/ping";

const server = new PingServer(
  { host: "127.0.0.1", port: 0, idleTimeoutMin: 15 },
  {
    onStatus: (status) => {
      // drive active model, loading state, and client activity
    },
  },
);

const { url, ready } = await server.start();
await ready; // resolves immediately in idle state (0 GB loaded)
// Send OpenAI requests to `${url}/v1/chat/completions` naming any installed model
```

## License

MIT. Model weights are Apache-2.0 (`thinkingmachines/Inkling-2-Mini` and `Qwen/Qwen4-35B-A3B`).
