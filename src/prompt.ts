import {
  listFittingFamilies,
  listFittingVariants,
  resolveEngineAndDevice,
} from "./catalog.js";
import { getModelDiskState, type ModelDiskState } from "./installed.js";
import {
  buildMacosMemoryPresets,
  MACOS_WIRED_LIMIT_KEY,
  type MacosMemoryPreset,
  supportsMacosWiredLimit,
  withMacosMemoryLimit,
} from "./memory-limit.js";
import type { PingPaths } from "./paths.js";
import type { EnginePreference, HardwareProfile, ModelSpec } from "./types.js";
import { clipAnsi } from "./ui.js";

export interface SetupCommit {
  selected: ModelSpec[];
  toInstall: ModelSpec[];
  toRemove: ModelSpec[];
  /** Apple Silicon only: minimum GB reserved for macOS & apps (undefined = macOS default). */
  macosOsReserveGb?: number;
}

interface MultiItem {
  model: ModelSpec;
  groupTitle: string;
  diskState: ModelDiskState;
  recommendedVariant: boolean;
  recommendedFamily: boolean;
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
    red: wrap("\x1b[31m"),
    gray: wrap("\x1b[90m"),
  };
}

function pickInitialPresetIndex(
  presets: MacosMemoryPreset[],
  hardware: HardwareProfile,
  savedOsReserveGb?: number,
): number {
  if (savedOsReserveGb !== undefined) {
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < presets.length; i++) {
      const p = presets[i]!;
      if (p.osReserveGb === undefined) continue;
      const diff = Math.abs(p.osReserveGb - savedOsReserveGb);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestDiff <= 0.6) return bestIdx;
  }

  // If the kernel already has a custom wired limit set externally, highlight the closest preset.
  if (hardware.macosMemory?.customLimitActive) {
    const activeReserve = hardware.macosMemory.osReserveGb;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < presets.length; i++) {
      const p = presets[i]!;
      if (p.osReserveGb === undefined) continue;
      const diff = Math.abs(p.osReserveGb - activeReserve);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestDiff <= 0.6) return bestIdx;
  }

  return 0;
}

/**
 * Step 1 (Apple Silicon only): choose how much unified RAM to reserve for macOS
 * & apps vs unlock for ping via `sysctl iogpu.wired_limit_mb=<MB>`.
 * Shows a live preview of how the top model recommendation shifts for each option.
 */
async function promptMacosMemoryLimit(opts: {
  hardware: HardwareProfile;
  enginePref: EnginePreference;
  savedOsReserveGb?: number;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  c: ReturnType<typeof colors>;
}): Promise<MacosMemoryPreset | null> {
  const { hardware, enginePref, savedOsReserveGb, stdin, stdout, c } = opts;
  const presets = buildMacosMemoryPresets(hardware.totalRamGb);
  if (presets.length <= 1) return presets[0] ?? null;

  // Precompute top model pick for each preset so users see recommendations shift live.
  const previewByPreset = presets.map((preset) => {
    const simHw = withMacosMemoryLimit(hardware, { osReserveGb: preset.osReserveGb });
    const topFamily = listFittingFamilies(simHw, enginePref)[0];
    if (!topFamily) return "";
    return `${topFamily.family.name} ${topFamily.recommendedVariant.shortLabel}${topFamily.recommendationReason ? ` — ${topFamily.recommendationReason}` : ""}`;
  });

  let cursor = pickInitialPresetIndex(presets, hardware, savedOsReserveGb);
  let renderedLines = 0;

  const render = (chosen?: MacosMemoryPreset) => {
    const maxCols = Math.max(36, (stdout.columns || 80) - 1);
    const lines: string[] = [];

    if (chosen) {
      const detail =
        chosen.wiredLimitMb > 0
          ? `${chosen.gpuLimitGb} GB for ping · ${chosen.osReserveGb} GB for macOS & apps (${MACOS_WIRED_LIMIT_KEY}=${chosen.wiredLimitMb})`
          : `macOS default (~${chosen.gpuLimitGb} GB for ping · ~${Math.round((hardware.totalRamGb - chosen.gpuLimitGb) * 10) / 10} GB for macOS & apps)`;
      lines.push(`${c.green("✓")} ${c.bold("macOS GPU memory:")} ${c.cyan(detail)}`);
    } else {
      lines.push(`${c.cyan("?")} ${c.bold("macOS GPU memory limit")} ${c.dim(`(${hardware.totalRamGb} GB unified RAM)`)}:`);

      for (let i = 0; i < presets.length; i++) {
        const preset = presets[i]!;
        const active = i === cursor;
        const pointer = active ? c.cyan("❯") : " ";
        const label = active ? c.bold(c.cyan(preset.label)) : preset.label;
        const currentBadge =
          hardware.macosMemory?.wiredLimitMb &&
          preset.wiredLimitMb > 0 &&
          Math.abs(hardware.macosMemory.wiredLimitMb - preset.wiredLimitMb) <= 256
            ? ` ${c.green("[active]")}`
            : "";
        lines.push(`  ${pointer} ${label}${currentBadge}  ${c.dim(preset.summary)}`);
      }

      const focused = presets[cursor]!;
      const preview = previewByPreset[cursor]!;
      lines.push("");
      if (focused.wiredLimitMb > 0) {
        lines.push(
          `    ${c.dim(`At startup: sudo sysctl ${MACOS_WIRED_LIMIT_KEY}=${focused.wiredLimitMb} (resets on reboot)`)}`,
        );
      } else {
        lines.push(`    ${c.dim("Keeps macOS default (~75% GPU cap); no sudo required.")}`);
      }
      if (preview) {
        lines.push(`    ${c.dim("Top model pick:")} ${c.green(preview)}`);
      }
      lines.push(`  ${c.gray("↑/↓ move · Enter continue · Ctrl+C cancel")}`);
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

    const onResize = () => render();
    if (typeof stdout.on === "function") {
      stdout.on("resize", onResize);
    }

    const cleanup = () => {
      stdin.off("data", onData);
      if (typeof stdout.off === "function") {
        stdout.off("resize", onResize);
      }
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");

      if (key === "\x03" || key === "\x1b") {
        cleanup();
        stdout.write("\n");
        resolve(null);
        return;
      }

      if (key === "\r" || key === "\n") {
        const chosen = presets[cursor]!;
        render(chosen);
        cleanup();
        resolve(chosen);
        return;
      }

      if (key === "\x1b[A" || key === "\x1bOA" || key === "k" || key === "K") {
        cursor = (cursor - 1 + presets.length) % presets.length;
        render();
        return;
      }

      if (key === "\x1b[B" || key === "\x1bOB" || key === "j" || key === "J") {
        cursor = (cursor + 1) % presets.length;
        render();
        return;
      }

      if (key === "\x1b[5~" || key === "\x1b[H") {
        cursor = 0;
        render();
        return;
      }

      if (key === "\x1b[6~" || key === "\x1b[F") {
        cursor = presets.length - 1;
        render();
      }
    };

    stdin.on("data", onData);
  });
}

/**
 * Interactive setup for `pingd setup`.
 *
 * - On Apple Silicon macOS, first asks how much unified RAM to reserve for macOS
 *   & apps (raising `iogpu.wired_limit_mb` at startup) and shifts model
 *   recommendations immediately based on the selected split.
 * - Then shows a single-screen multi-select checklist grouped by model family
 *   (hardware-recommended first): Space toggles, Enter commits (downloading
 *   newly checked models and removing unchecked installed/partial models).
 */
export async function runInteractiveSetup(opts: {
  hardware: HardwareProfile;
  paths: PingPaths;
  enginePref?: EnginePreference;
  savedOsReserveGb?: number;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}): Promise<SetupCommit | null> {
  const { paths, enginePref = "auto", savedOsReserveGb } = opts;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const useColor = process.env.NO_COLOR === undefined && Boolean(stdout.isTTY);
  const c = colors(useColor);
  const { engine, device } = resolveEngineAndDevice(opts.hardware, enginePref);
  const engineLabel = engine === "lamq" ? `LookAtMyQuant (${device})` : `llama.cpp (${device})`;

  const hwBanner = `${c.bold("ping")} ${c.dim("setup")}  ${c.gray("·")}  ${opts.hardware.gpu.name} · ${opts.hardware.totalRamGb} GB RAM · ${opts.hardware.freeDiskGb} GB free · ${c.cyan(engineLabel)}`;
  const initialCols = Math.max(36, (stdout.columns || 80) - 1);
  stdout.write(`${clipAnsi(hwBanner, initialCols)}\n\n`);

  // Step 1 (Apple Silicon only): macOS unified GPU memory ceiling.
  let hardware = opts.hardware;
  let macosOsReserveGb: number | undefined;
  if (supportsMacosWiredLimit(opts.hardware)) {
    const preset = await promptMacosMemoryLimit({
      hardware: opts.hardware,
      enginePref,
      savedOsReserveGb,
      stdin,
      stdout,
      c,
    });
    if (!preset) return null;
    macosOsReserveGb = preset.osReserveGb;
    hardware = withMacosMemoryLimit(opts.hardware, { osReserveGb: macosOsReserveGb });
    stdout.write("\n");
  }

  // Step 2: multi-select model manager (recomputed with Step 1's memory split).
  const families = listFittingFamilies(hardware, enginePref);
  const items: MultiItem[] = [];

  for (const f of families) {
    const recNote = f.recommended
      ? ` ${c.green("(recommended)")}${f.recommendationReason ? c.dim(` — ${f.recommendationReason}`) : ""}`
      : "";
    const groupTitle = `${c.bold(f.family.name)} ${c.dim(`[${f.family.id}]`)}${recNote}`;
    const variants = listFittingVariants(hardware, f.family.id, enginePref);
    for (const v of variants) {
      const m = v.model;
      const diskState = getModelDiskState(paths, m);
      const drafterSuffix = m.drafterDiskGb ? ` + ${Math.round(m.drafterDiskGb * 1000)} MB drafter` : "";
      items.push({
        model: m,
        groupTitle,
        diskState,
        recommendedVariant: v.recommended,
        recommendedFamily: f.recommended,
        meta: `~${m.peakRamGb} GB RAM · ${m.diskGb.toFixed(1)} GB disk${drafterSuffix}`,
        details: [
          m.summary,
          `Speed: ${m.speedNote}  ·  Reasoning: ${m.reasoningNote}`,
        ],
      });
    }
  }

  if (items.length === 0) {
    throw new Error("No compatible model variants found for this hardware.");
  }

  // Pre-check all installed or partially downloaded variants.
  // On a fresh machine (none installed/partial), pre-check the #1 hardware-recommended pick.
  const checked = new Set<string>();
  for (const item of items) {
    if (item.diskState === "installed" || item.diskState === "partial") {
      checked.add(item.model.id);
    }
  }
  if (checked.size === 0) {
    checked.add(items[0]!.model.id);
  }

  let cursor = 0;
  let scrollTop = 0;
  let renderedLines = 0;

  const computeCommit = (): SetupCommit => {
    const selected: ModelSpec[] = [];
    const toInstall: ModelSpec[] = [];
    const toRemove: ModelSpec[] = [];
    for (const item of items) {
      const isChecked = checked.has(item.model.id);
      if (isChecked) {
        selected.push(item.model);
        if (item.diskState !== "installed") {
          toInstall.push(item.model);
        }
      } else if (item.diskState === "installed" || item.diskState === "partial") {
        toRemove.push(item.model);
      }
    }
    return { selected, toInstall, toRemove, macosOsReserveGb };
  };

  const render = (committed?: SetupCommit) => {
    const maxCols = Math.max(36, (stdout.columns || 80) - 1);
    const maxRows = Math.max(10, (stdout.rows || 24) - 6);
    const lines: string[] = [];

    if (committed) {
      const summary =
        committed.selected.length > 0
          ? committed.selected.map((m) => `${m.family} (${m.variant})`).join(", ")
          : "none";
      lines.push(`${c.green("✓")} ${c.bold("Models:")} ${c.cyan(summary)}`);
    } else {
      const posBadge = items.length > 1 ? ` ${c.gray(`[${cursor + 1}/${items.length}]`)}` : "";
      lines.push(`${c.cyan("?")} ${c.bold("Select models to install or remove:")}${posBadge}`);

      // Reserve room for question(1), focused details(3), pending line(1), nav(1), indicators(2), group headers(2).
      const detailOverhead = 9;
      const maxVisible = Math.max(3, Math.min(items.length, maxRows - detailOverhead));

      if (cursor < scrollTop) {
        scrollTop = cursor;
      } else if (cursor >= scrollTop + maxVisible) {
        scrollTop = cursor - maxVisible + 1;
      }
      scrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, items.length - maxVisible)));

      const endIdx = Math.min(items.length, scrollTop + maxVisible);
      const hiddenAbove = scrollTop;
      const hiddenBelow = items.length - endIdx;

      if (hiddenAbove > 0) {
        lines.push(`  ${c.gray(`▲ ${hiddenAbove} more above`)}`);
      }

      let lastGroup = "";
      for (let i = scrollTop; i < endIdx; i++) {
        const item = items[i]!;
        if (item.groupTitle !== lastGroup) {
          lastGroup = item.groupTitle;
          lines.push(`  ${item.groupTitle}`);
        }
        const active = i === cursor;
        const isChecked = checked.has(item.model.id);
        const pointer = active ? c.cyan("❯") : " ";
        const box = isChecked ? c.green("[✓]") : c.gray("[ ]");
        const title = active ? c.bold(c.cyan(item.model.shortLabel)) : item.model.shortLabel;

        const badges: string[] = [];
        if (item.recommendedVariant) badges.push(c.green("(recommended)"));
        if (item.diskState === "installed") {
          badges.push(isChecked ? c.cyan("[installed]") : c.red("[remove]"));
        } else if (item.diskState === "partial") {
          badges.push(isChecked ? c.yellow("[resume]") : c.red("[remove partial]"));
        } else if (isChecked) {
          badges.push(c.green("[+ download]"));
        }

        const badgeStr = badges.length > 0 ? ` ${badges.join(" ")}` : "";
        lines.push(`  ${pointer} ${box} ${title}${badgeStr}  ${c.dim(item.meta)}`);
      }

      if (hiddenBelow > 0) {
        lines.push(`  ${c.gray(`▼ ${hiddenBelow} more below`)}`);
      }

      // Focused item details + pending diff summary
      const focused = items[cursor]!;
      lines.push("");
      for (const detail of focused.details) {
        lines.push(`    ${c.dim(detail)}`);
      }

      const pending = computeCommit();
      const diffParts: string[] = [];
      if (pending.toInstall.length > 0) {
        const dlGb = pending.toInstall.reduce((s, m) => s + m.diskGb + (m.drafterDiskGb ?? 0), 0);
        diffParts.push(c.green(`+${pending.toInstall.length} download (~${dlGb.toFixed(1)} GB)`));
      }
      if (pending.toRemove.length > 0) {
        const rmGb = pending.toRemove.reduce((s, m) => s + m.diskGb, 0);
        diffParts.push(c.red(`-${pending.toRemove.length} remove (~${rmGb.toFixed(1)} GB)`));
      }
      const pendingText =
        diffParts.length > 0
          ? diffParts.join(c.gray(" · "))
          : c.dim(`no disk changes (${pending.selected.length} installed)`);
      lines.push(`  ${c.dim("Changes:")} ${pendingText}`);
      lines.push(`  ${c.gray("↑/↓ move · Space toggle · Enter commit · Ctrl+C cancel")}`);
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

    const onResize = () => render();
    if (typeof stdout.on === "function") {
      stdout.on("resize", onResize);
    }

    const cleanup = () => {
      stdin.off("data", onData);
      if (typeof stdout.off === "function") {
        stdout.off("resize", onResize);
      }
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      stdout.write("\x1b[?25h");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");

      // Ctrl+C or Esc -> cancel
      if (key === "\x03" || key === "\x1b") {
        cleanup();
        stdout.write("\n");
        resolve(null);
        return;
      }

      // Space -> toggle focused checkbox
      if (key === " ") {
        const id = items[cursor]!.model.id;
        if (checked.has(id)) checked.delete(id);
        else checked.add(id);
        render();
        return;
      }

      // Enter -> commit
      if (key === "\r" || key === "\n") {
        const commit = computeCommit();
        render(commit);
        cleanup();
        resolve(commit);
        return;
      }

      // Up arrow or 'k'
      if (key === "\x1b[A" || key === "\x1bOA" || key === "k" || key === "K") {
        cursor = (cursor - 1 + items.length) % items.length;
        render();
        return;
      }

      // Down arrow or 'j'
      if (key === "\x1b[B" || key === "\x1bOB" || key === "j" || key === "J") {
        cursor = (cursor + 1) % items.length;
        render();
        return;
      }

      // PageUp / Home
      if (key === "\x1b[5~" || key === "\x1b[H") {
        cursor = 0;
        render();
        return;
      }

      // PageDown / End
      if (key === "\x1b[6~" || key === "\x1b[F") {
        cursor = items.length - 1;
        render();
      }
    };

    stdin.on("data", onData);
  });
}
