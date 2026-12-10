<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="ping" width="360">
  </picture>
</h1>

Run a local **Qwen4-35B-A3B** server with one command. Built for [Pine](https://github.com/pmndre/pine) so local AI works right away with no cloud key, and compatible with any OpenAI client.

## Quick start

```bash
npx @pmndre/ping
```

Or install it globally (the binary is called `pingd` so it won't shadow your system `ping`):

```bash
npm install -g @pmndre/ping
pingd start --wait
```

That gives you an OpenAI API at `http://127.0.0.1:7464/v1` (model: `qwen4-35b-a3b`) and a live status page at `http://127.0.0.1:7464/`.

Need a Pine `models.json` snippet? Run `pingd pine-config` or copy it straight from the status page.

## How it works

`ping` checks your CPU, RAM, GPU, and free disk space, then downloads whatever fits best:

- **Apple Silicon & Linux CUDA:** sets up an isolated [LookAtMyQuant](https://github.com/ShinMegamiBoson/lookatmyquant) runtime and scales from 3.5 GB peak RAM (SSD split) up to 14 GB (in RAM for full speed). Falls back to `llama.cpp` if anything goes wrong.
- **Windows, Intel Mac, AMD & CPU:** downloads prebuilt `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) with Unsloth Dynamic GGUF weights.

Downloads resume if interrupted and verify SHA-256 hashes. Everything stays inside `~/.ping` (`%LOCALAPPDATA%\ping` on Windows).

## Commands

```bash
pingd                 # Run in the foreground
pingd --tiny          # Force the 3.5 GB peak-RAM tier
pingd start --wait    # Run in the background and wait until ready
pingd status          # Show live status
pingd stop            # Stop the background daemon
pingd doctor          # Show detected hardware and chosen tier
pingd pine-config     # Print Pine models.json config
pingd rm --all        # Delete all downloaded files
```

Common flags: `--tier auto|tiny|small|medium|large`, `--engine auto|lamq|llama`, `--router-mode stock|balanced|fast`, `--idle-timeout <minutes>`, `--port <n>`.

## License

MIT. Model weights are Apache-2.0 (`Qwen/Qwen4-35B-A3B`).
