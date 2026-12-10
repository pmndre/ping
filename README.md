# ping

A minimal local AI daemon that downloads and serves a compact **Qwen4-35B-A3B** model with zero setup. It's built for [Pine](https://github.com/pmndre/pine) so new users get working local AI on first launch without a cloud key, and it works with any OpenAI-compatible client.

## Quick start

```bash
npx @pmndre/ping
```

Or install it globally. The CLI binary is called `pingd` so it won't shadow your system `ping` command:

```bash
npm install -g @pmndre/ping
pingd start --wait
```

Once it's ready, point Pine or any OpenAI client at `http://127.0.0.1:7464/v1` (model ID: `qwen4-35b-a3b`).

Or print a ready-to-paste Pine `models.json` snippet (the ready screen and web dashboard also let you copy it):

```bash
pingd pine-config
```

## How it works

`ping` checks your OS, CPU, RAM, GPU, and free disk space, then picks the fastest engine and quantization tier that fits comfortably in memory.

| Platform / Hardware | Engine | Default Qwen4-35B-A3B Tier | Peak RAM | Disk |
| --- | --- | --- | ---: | ---: |
| macOS Apple Silicon (8 to 16 GB RAM) | LookAtMyQuant (MLX) | `tiny` (`3.5-17.1GB` split) | ~3.5 GB | ~19.9 GB |
| macOS Apple Silicon (24 to 32 GB RAM) | LookAtMyQuant (MLX) | `medium` (`11.8GB`) | ~11.8 GB | ~19.8 GB |
| macOS Apple Silicon (36+ GB RAM) | LookAtMyQuant (MLX) | `large` (`14.0GB`) | ~14.0 GB | ~21.9 GB |
| Linux + NVIDIA CUDA | LookAtMyQuant (CUDA) | `tiny` / `small` / `medium` / `large` by VRAM | 3.5 to 14 GB | 19.8 to 22.1 GB |
| Windows (CUDA, Vulkan, CPU) | `llama-server` | Unsloth Dynamic GGUF (`UD-IQ1_S` to `UD-Q3_K_XL`) | 10.5 to 20.5 GB | 21.3 to 30.9 GB |
| Intel Mac / Linux AMD, Intel, CPU | `llama-server` | Unsloth Dynamic GGUF (`UD-IQ1_S` to `UD-Q3_K_XL`) | 10.5 to 20.5 GB | 21.3 to 30.9 GB |

- **No manual dependencies:** On Apple Silicon and Linux CUDA, `ping` sets up an isolated `uv` Python environment with [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant), and falls back to `llama.cpp` automatically if that fails. On Windows, Intel Macs, and non-NVIDIA Linux machines, it fetches the official prebuilt `llama-server` binary directly from [llama.cpp](https://github.com/ggml-org/llama.cpp).
- **Resumable, verified downloads:** Model shards download in parallel with HTTP Range resume and SHA-256 verification against Hugging Face LFS hashes.
- **Supervised daemon:** The server binds `127.0.0.1:7464` immediately so Pine can stream live download and load progress. If the backend crashes, `ping` restarts it automatically; if you pass `--idle-timeout <minutes>`, it unloads the model while idle and reloads it on the next request.

## Commands

```bash
pingd doctor              # Show detected hardware, chosen engine/tier, and cache state
pingd serve               # Run in the foreground (default command)
pingd serve --tiny        # Force the 3.5 GB peak-RAM split tier on Apple Silicon / CUDA
pingd start --wait        # Run in the background and wait until ready
pingd status              # Show live status (--json for scripts)
pingd stop                # Stop the background daemon
pingd pull                # Download runtime + model without starting the server
pingd models              # List all tiers and local cache state
pingd pine-config         # Print Pine-compatible models.json snippet
pingd logs                # Tail daemon logs
pingd rm                  # Delete cached models and temp files
pingd rm --cache          # Delete only temp archives and partial .part files
pingd rm --all            # Wipe the entire ping data directory
```

## HTTP endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /` | Live web dashboard showing download progress, hardware, and a test button |
| `POST /v1/chat/completions` | OpenAI chat completions (streaming SSE, tool calling, `reasoning_effort`) |
| `GET /v1/models` | Model metadata in OpenAI format |
| `GET /props` | Context window and reasoning capabilities for Pine auto-discovery |
| `GET /health` | `200` when ready or in idle standby, `503` while bootstrapping, downloading, or loading |
| `GET /ping/status` | JSON state snapshot (phase, download progress, speed, ETA, hardware, restarts) |
| `GET /ping/pine-config` | Pine-compatible `models.json` provider/model config ready to paste |
| `GET /ping/events` | Server-Sent Events stream of live status updates for onboarding UIs |

## Data storage & cleanup

Everything lives in one self-contained folder (override with `--home <dir>` or `PING_HOME`):

- **macOS / Linux:** `~/.ping/`
- **Windows:** `%LOCALAPPDATA%\ping\`

Layout: `runtime/` (isolated `uv` + LookAtMyQuant venv and/or `llama-server`), `models/` (SHA-256 verified weights), `cache/` (temp archives, deleted right after extraction), `ping.pid`, `state.json`, and `ping.log` (auto-rotated past 5 MB). On `Ctrl+C` or `pingd stop`, `ping` terminates the backend process tree cleanly and removes PID/state files while keeping `.part` files so interrupted downloads resume where they left off.

## Programmatic API

```ts
import { PingServer } from "@pmndre/ping";

const server = new PingServer({ port: 7464, tier: "tiny" });
const { url, ready } = await server.start();
await ready;
console.log(`Serving at ${url}/v1`);
```

## License

MIT. Model weights are distributed under Apache-2.0 (`Qwen/Qwen4-35B-A3B`).
