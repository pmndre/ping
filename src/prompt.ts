import {
  listFittingFamilies,
  listFittingVariants,
  resolveEngineAndDevice,
} from "./catalog.js";
import { isModelCached } from "./download.js";
import { type PingPaths, resolveModelDir } from "./paths.js";
import type {
  EnginePreference,
  HardwareProfile,
  ModelFamilyId,
  ModelSpec,
} from "./types.js";
import { clipAnsi } from "./ui.js";

export interface PickerChoice {
  family: ModelFamilyId;
  variant: string;
  model: ModelSpec;
}

interface SelectItem<T> {
  value: T;
  title: string;
  badge?: string;
  meta: string;
  details: string[];
}

function colors(enabled: boolean) {
  const wrap = (open: string, close = "\x1b[0m") =>
    enabled ? (s: string) => `${open}${s}${close}` : (s: string) => s;
  return {
    bold: wrap("\x1b[1m"),
    dim: wrap("\x1b[2m"),
    cyan: wrap("\x1b[36m"),
    green: wrap("\x1b[32m"),
    yellow: wrap("\x1b[33m"),
    gray: wrap("\x1b[90m"),
  };
}

function modelDirForSpec(paths: PingPaths, model: ModelSpec): string {
  return resolveModelDir(
    paths,
    model.repo,
    model.subpath,
    model.includeFiles ? model.variant : undefined,
  );
}

/**
 * Interactive single-select list rendered with flicker-free ANSI redraws.
 * Supports Up/Down, j/k, 1-9, Enter, Esc/Backspace (back), and Ctrl+C (cancel).
 */
async function promptSelect<T>(opts: {
  headerLines: string[];
  question: string;
  items: SelectItem<T>[];
  allowBack?: boolean;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}): Promise<{ action: "select"; value: T } | { action: "back" } | { action: "cancel" }> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const useColor = process.env.NO_COLOR === undefined && Boolean(stdout.isTTY);
  const c = colors(useColor);

  let cursor = 0;
  let renderedLines = 0;

  const render = (finalSelection?: SelectItem<T>) => {
    const maxCols = Math.max(36, (stdout.columns || 80) - 1);
    const lines: string[] = [];

    for (const h of opts.headerLines) {
      lines.push(h);
    }

    if (finalSelection) {
      lines.push(`${c.green("✓")} ${c.bold(opts.question)}  ${c.cyan(finalSelection.title)}`);
    } else {
      lines.push(`${c.cyan("?")} ${c.bold(opts.question)}`);
      lines.push("");

      opts.items.forEach((item, idx) => {
        const active = idx === cursor;
        const pointer = active ? c.cyan("❯") : " ";
        const num = c.dim(`${idx + 1}.`);
        const title = active ? c.bold(c.cyan(item.title)) : c.bold(item.title);
        const badge = item.badge ? ` ${item.badge}` : "";
        const meta = item.meta ? `  ${c.dim(item.meta)}` : "";
        lines.push(`${pointer} ${num} ${title}${badge}${meta}`);
        for (const detail of item.details) {
          lines.push(`     ${active ? detail : c.dim(detail)}`);
        }
        if (idx < opts.items.length - 1) {
          lines.push("");
        }
      });

      lines.push("");
      const nav = opts.allowBack
        ? "↑/↓ move · Enter select · Esc back · Ctrl+C cancel"
        : "↑/↓ move · Enter select · Ctrl+C cancel";
      lines.push(`  ${c.gray(nav)}`);
    }

    const clipped = lines.map((l) => clipAnsi(l, maxCols));
    let out = "";
    if (renderedLines > 0) {
      out += `\x1b[${renderedLines}A\r`;
    }
    for (const l of clipped) {
      out += `\x1b[2K${l}\n`;
    }
    out += "\x1b[J";
    renderedLines = clipped.length;
    stdout.write(out);
  };

  return new Promise((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdout.write("\x1b[?25l");
    render();

    const cleanup = () => {
      stdin.off("data", onData);
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");

      // Ctrl+C
      if (key === "\x03") {
        cleanup();
        stdout.write("\n");
        resolve({ action: "cancel" });
        return;
      }

      // Enter
      if (key === "\r" || key === "\n") {
        const chosen = opts.items[cursor]!;
        render(chosen);
        cleanup();
        resolve({ action: "select", value: chosen.value });
        return;
      }

      // Esc or Backspace -> go back if allowed
      if ((key === "\x1b" || key === "\x7f" || key === "\b") && opts.allowBack) {
        // Clear current prompt block before returning to previous step.
        if (renderedLines > 0) {
          stdout.write(`\x1b[${renderedLines}A\r\x1b[J`);
          renderedLines = 0;
        }
        cleanup();
        resolve({ action: "back" });
        return;
      }

      // Up arrow or 'k'
      if (key === "\x1b[A" || key === "k" || key === "K") {
        cursor = (cursor - 1 + opts.items.length) % opts.items.length;
        render();
        return;
      }

      // Down arrow or 'j'
      if (key === "\x1b[B" || key === "j" || key === "J") {
        cursor = (cursor + 1) % opts.items.length;
        render();
        return;
      }

      // Number quick-jump 1..9
      if (key.length === 1 && key >= "1" && key <= "9") {
        const n = Number(key) - 1;
        if (n >= 0 && n < opts.items.length) {
          cursor = n;
          render();
        }
      }
    };

    stdin.on("data", onData);
  });
}

/**
 * Interactive two-step first-start setup:
 * 1) Choose model family (recommended first, valuing speed + reasoning)
 * 2) Choose variant that fits this machine (recommended first, with LookAtMyQuant speed & reasoning notes)
 */
export async function runInteractiveSetup(opts: {
  hardware: HardwareProfile;
  paths: PingPaths;
  enginePref?: EnginePreference;
  fixedModel?: ModelFamilyId;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}): Promise<PickerChoice | null> {
  const { hardware, paths, enginePref = "auto" } = opts;
  const stdout = opts.stdout ?? process.stdout;
  const useColor = process.env.NO_COLOR === undefined && Boolean(stdout.isTTY);
  const c = colors(useColor);
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const engineLabel = engine === "lamq" ? `LookAtMyQuant (${device})` : `llama.cpp (${device})`;

  const hwBanner = `${c.bold("ping")} ${c.dim("setup")}  ${c.gray("·")}  ${hardware.gpu.name} · ${hardware.totalRamGb} GB RAM · ${hardware.freeDiskGb} GB free · ${c.cyan(engineLabel)}`;
  const maxCols = Math.max(36, (stdout.columns || 80) - 1);
  stdout.write(`${clipAnsi(hwBanner, maxCols)}\n\n`);

  let selectedFamily: ModelFamilyId | null = opts.fixedModel ?? null;

  while (true) {
    // Step 1: Model family picker (unless pre-selected via --model)
    if (!selectedFamily) {
      const families = listFittingFamilies(hardware, enginePref);
      const familyItems: SelectItem<ModelFamilyId>[] = families.map((f) => {
        const recDisk = f.recommendedVariant.diskGb + (f.recommendedVariant.drafterDiskGb ?? 0);
        return {
          value: f.family.id,
          title: f.family.name,
          badge: f.recommended ? c.green("(recommended)") : undefined,
          meta: `${f.family.params} · best fit: ${f.recommendedVariant.shortLabel} (~${f.recommendedVariant.peakRamGb} GB RAM, ${recDisk.toFixed(1)} GB disk)`,
          details: [
            f.family.tagline,
            `Speed: ${f.family.speedNote}`,
            `Reasoning: ${f.family.reasoningNote}`,
          ],
        };
      });

      const res = await promptSelect({
        headerLines: [],
        question: "Choose a local model:",
        items: familyItems,
        allowBack: false,
        stdin: opts.stdin,
        stdout,
      });

      if (res.action === "cancel") return null;
      if (res.action === "select") {
        selectedFamily = res.value;
      }
    }

    // Step 2: Variant picker for the selected model (only variants that fit the machine)
    const variants = listFittingVariants(hardware, selectedFamily!, enginePref);
    const variantItems: SelectItem<ModelSpec>[] = variants.map((v) => {
      const m = v.model;
      const cached = isModelCached(modelDirForSpec(paths, m));
      const badges: string[] = [];
      if (v.recommended) badges.push(c.green("(recommended)"));
      if (cached) badges.push(c.yellow("[cached]"));
      const drafterSuffix = m.drafterDiskGb ? ` + ${Math.round(m.drafterDiskGb * 1000)} MB drafter` : "";
      const meta = `~${m.peakRamGb} GB RAM · ${m.diskGb.toFixed(1)} GB disk${drafterSuffix}`;
      return {
        value: m,
        title: m.shortLabel,
        badge: badges.length > 0 ? badges.join(" ") : undefined,
        meta,
        details: [
          m.summary,
          `Speed: ${m.speedNote}  ·  Reasoning: ${m.reasoningNote}`,
        ],
      };
    });

    const modelTitle = selectedFamily === "inkling-2-mini" ? "an Inkling-2-Mini" : "a Qwen4-35B-A3B";
    const budgetLabel =
      engine === "lamq" && device === "cuda"
        ? `${hardware.gpu.vramGb} GB VRAM`
        : `${hardware.totalRamGb} GB system`;

    const step2 = await promptSelect({
      headerLines: [],
      question: `Choose ${modelTitle} variant (${variants.length} fit your ${budgetLabel}):`,
      items: variantItems,
      allowBack: !opts.fixedModel,
      stdin: opts.stdin,
      stdout,
    });

    if (step2.action === "cancel") return null;
    if (step2.action === "back") {
      // Erase Step 1's summary line before re-rendering Step 1.
      stdout.write("\x1b[1A\r\x1b[2K");
      selectedFamily = null;
      continue;
    }

    stdout.write("\n");
    return {
      family: selectedFamily!,
      variant: step2.value.variant,
      model: step2.value,
    };
  }
}
