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

On first start, `ping` inspects your machine and walks you through picking a model and a size variant that fits your RAM or VRAM, with the recommended option first:

- **Inkling-2-Mini (recommended):** 26.4B MoE (5.4B active), paired with a 179 MB 4-bit DSpark drafter on Apple Silicon and Linux CUDA for fast decode and prefill.
- **Qwen4-35B-A3B:** 35B MoE (3B active), heavier on disk and prefill, strong on broad knowledge and agentic tool use.

It's saved to `~/.ping/config.json`. Run `pingd setup` any time to switch models or variants, or pass `--yes` to skip the prompt.

That gives you an OpenAI API at `http://127.0.0.1:7464/v1` and a live status page at `http://127.0.0.1:7464/`. Need a Pine `models.json` snippet? Run `pingd pine-config` or copy it straight from the status page.

## How it works

`ping` checks your CPU, RAM, GPU, and free disk space, then downloads whatever fits best:

- **Apple Silicon & Linux CUDA:** sets up an isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) runtime with speculative drafting (and SSD-split builds for smaller machines). Falls back to `llama.cpp` if anything goes wrong.
- **Windows, Intel Mac, AMD & CPU:** downloads prebuilt `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) with Unsloth Dynamic GGUF weights.

Downloads resume if interrupted and verify SHA-256 hashes. Everything stays inside `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).

## Commands

```bash
pingd                 # Run in the foreground (interactive picker on first start)
pingd setup           # Pick a model and variant interactively
pingd start --wait    # Run in the background and wait until ready
pingd models          # List models and variants that fit this machine
pingd status          # Show live status
pingd stop            # Stop the background daemon
pingd doctor          # Show detected hardware and chosen model/variant
pingd pine-config     # Print Pine models.json config
pingd rm --all        # Delete all downloaded files
```

Common flags: `--model inkling-2-mini|qwen4-35b-a3b`, `--variant <name>`, `--engine auto|lamq|llama`, `--yes`, `--idle-timeout <minutes>`, `--port <n>`.

## License

MIT. Model weights are Apache-2.0 (`thinkingmachines/Inkling-2-Mini` and `Qwen/Qwen4-35B-A3B`).
