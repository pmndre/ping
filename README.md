<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="ping" width="320">
  </picture>
</h1>

Run a local AI server with one command. Built for [Pine](https://github.com/pmndre/pine) so local models work right away without a cloud key, and compatible with any OpenAI client.

## Quick start

```bash
npx @pmndre/ping
```

Or install it globally (the binary is called `pingd` so it won't shadow your system `ping`):

```bash
npm install -g @pmndre/ping
pingd
```

On first start, `ping` checks your RAM or VRAM, GPU, and free disk space, then walks you through picking a model and size variant with the best match for your hardware first:

- **Qwen4-35B-A3B:** 35B MoE (3B active), stronger on reasoning, broad knowledge, and agentic tool use. Recommended automatically when an all-in-RAM build fits comfortably in memory and on disk (for example, 24+ GB Apple Silicon or 16+ GB CUDA).
- **Inkling-2-Mini:** 26.4B MoE (5.4B active), smaller footprint and fast drafted decode and prefill with a 179 MB 4-bit DSpark drafter on Apple Silicon and Linux CUDA. Recommended automatically on tighter RAM or VRAM (where Qwen4 would have to stream from SSD), low free disk space, or modest CPU-only machines.

It's saved to `~/.ping/config.json`. Run `pingd setup` any time to change the saved default, or skip the picker straight from the command line:

```bash
pingd -y                              # Use the auto-recommended model and variant
pingd -m qwen4                        # Use Qwen4 with the recommended variant for this machine
pingd -m inkling --variant 5.4gb      # Load a specific model and variant directly
pingd -m qwen4 --variant 11.8gb       # Works with start, pull, and doctor too
```

Run `pingd models` to see the exact variant names that fit your hardware. Explicit `--model`, `--variant`, or `--tier` flags override `~/.ping/config.json` for that run and don't overwrite it.

That gives you an OpenAI API at `http://127.0.0.1:7464/v1` and a live status page at `http://127.0.0.1:7464/`. Need a Pine `models.json` snippet? Run `pingd pine-config` or copy it straight from the status page.

## How it works

`ping` checks your CPU, RAM, GPU, and free disk space, then downloads whatever fits best:

- **Apple Silicon & Linux CUDA:** sets up an isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) runtime with speculative drafting (and SSD-split builds for smaller machines). Falls back to `llama.cpp` if anything goes wrong.
- **Windows, Intel Mac, AMD & CPU:** downloads prebuilt `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) with Unsloth Dynamic GGUF weights.

Downloads resume if interrupted and verify SHA-256 hashes. Everything stays inside `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).

## Commands

```bash
pingd                                   # Run in the foreground (picker on first start)
pingd --on-demand                       # Start idle scheduler; load/swap models per request
pingd -m <model> --variant <name>       # Run a specific variant without the picker
pingd setup                             # Pick a model and variant and save as default
pingd start --wait                      # Run in the background and wait until ready
pingd models                            # List models and variants that fit this machine
pingd pull -m <model> --variant <name>  # Download runtime and weights without starting
pingd status                            # Show live status and recent connections
pingd stop                              # Stop the background daemon
pingd doctor                            # Show detected hardware and chosen model/variant
pingd pine-config                       # Print Pine models.json config
pingd rm --all                          # Delete all downloaded files
```

Model shorthands: `inkling` (`inkling-2-mini`) and `qwen4` (`qwen4-35b-a3b`).

Other flags: `--on-demand`, `--idle-timeout <minutes>`, `--tier tiny|small|medium|large`, `--engine auto|lamq|llama`, `--yes`, `--context <tokens>`, `--port <n>`, `--offline`.

## Embedding in an app

Bundling `ping` inside a host app like Pine? Skip the terminal picker. Start `pingd --on-demand` (default idle unload: 15 minutes) and let it act as a lightweight model scheduler, or import `@pmndre/ping` straight into Node 20+ with zero runtime dependencies.

In `--on-demand` mode, `ping` binds HTTP right away with nothing loaded in RAM or VRAM, advertises every model that fits the machine on `/v1/models` and `/ping/pine-config`, and loads whichever model an incoming OpenAI request asks for (including explicit variants like `inkling-2-mini:5.4gb`). Keep sending requests to the same model and it stays warm in memory. Send a request for a different model while one is active and `ping` finishes the in-flight request first, unloads the old model, loads the new one, and unloads again after `--idle-timeout` minutes of inactivity.

### Managed child process

1. **Start the scheduler.** Spawn `pingd serve --on-demand --idle-timeout 15 --port <n> --json` as a managed child process (so your app owns its lifecycle and cleans it up on quit), or pass `-m <model> --variant <name>` if you want a specific model eager-loaded up front.
2. **Discover models (optional).** Run `pingd models --json` or read `GET /v1/models` to list what fits the machine, what's recommended, and what's cached.
3. **Stream progress.** Read NDJSON `PingStatus` lines from stdout, subscribe to SSE `GET /ping/events`, or poll `GET /ping/status` to watch `bootstrapping`, `downloading`, `loading`, `ready`, `idle`, and live request `activity`.
4. **Wire up the provider.** Fetch `GET /ping/pine-config` (returns every fitting model under one `ping` provider in `--on-demand` mode) and register `http://127.0.0.1:<port>/v1` automatically.

### In-process (Node / TypeScript)

If your host app is already Node or TypeScript, you don't need a subprocess at all: instantiate `PingServer` with `onDemand: true` directly.

```ts
import { PingServer } from "@pmndre/ping";

const server = new PingServer(
  {
    host: "127.0.0.1",
    port: 0,
    onDemand: true,
    idleTimeoutMin: 15,
  },
  {
    onStatus: (status) => {
      // drive download progress, active model, and client activity
    },
  },
);

const { url, ready } = await server.start();
await ready; // resolves immediately in idle state (0 GB loaded)
// Send OpenAI requests to `${url}/v1/chat/completions` with model: "qwen4-35b-a3b" or "inkling-2-mini"
```

## License

MIT. Model weights are Apache-2.0 (`thinkingmachines/Inkling-2-Mini` and `Qwen/Qwen4-35B-A3B`).
