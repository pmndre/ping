import {
  listFittingFamilies,
  listFittingVariants,
  resolveEngineAndDevice,
} from "./catalog.js";
import { getModelDiskState, type ModelDiskState } from "./installed.js";
import type { PingPaths } from "./paths.js";
import type { EnginePreference, HardwareProfile, ModelSpec } from "./types.js";
import { clipAnsi } from "./ui.js";

export interface SetupCommit {
  selected: ModelSpec[];
  toInstall: ModelSpec[];
  toRemove: ModelSpec[];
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

/**
 * Interactive single-screen multi-select manager for `pingd setup`.
 *
 * - Groups all fitting variants by model family (hardware-recommended first).
 * - Pre-checks currently installed (or partially downloaded) models; on a fresh
 *   machine with nothing installed, pre-checks the hardware-recommended variant.
 * - Space toggles selection; Enter commits (downloads newly checked models and
 *   deletes unchecked installed/partial models); Ctrl+C or Esc cancels.
 */
export async function runInteractiveSetup(opts: {
  hardware: HardwareProfile;
  paths: PingPaths;
  enginePref?: EnginePreference;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}): Promise<SetupCommit | null> {
  const { hardware, paths, enginePref = "auto" } = opts;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const useColor = process.env.NO_COLOR === undefined && Boolean(stdout.isTTY);
  const c = colors(useColor);
  const { engine, device } = resolveEngineAndDevice(hardware, enginePref);
  const engineLabel = engine === "lamq" ? `LookAtMyQuant (${device})` : `llama.cpp (${device})`;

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

  const hwBanner = `${c.bold("ping")} ${c.dim("setup")}  ${c.gray("·")}  ${hardware.gpu.name} · ${hardware.totalRamGb} GB RAM · ${hardware.freeDiskGb} GB free · ${c.cyan(engineLabel)}`;
  const initialCols = Math.max(36, (stdout.columns || 80) - 1);
  stdout.write(`${clipAnsi(hwBanner, initialCols)}\n\n`);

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
    return { selected, toInstall, toRemove };
  };

  const render = (committed?: SetupCommit) => {
    const maxCols = Math.max(36, (stdout.columns || 80) - 1);
    const maxRows = Math.max(10, (stdout.rows || 24) - 4);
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
