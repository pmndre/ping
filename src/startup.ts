import { probeHardware } from "./hardware.js";
import { type InstalledModelEntry, listInstalledModels } from "./installed.js";
import { type PingPaths, resolvePingPaths } from "./paths.js";
import type { EnginePreference, HardwareProfile, ServeOptions } from "./types.js";

export type SetupRunOutcome = "cancelled" | "empty" | "ready";

export type EnsureModelsResult =
  | { action: "start"; ranSetup: boolean }
  | {
      action: "stop";
      exitCode: 0 | 1;
      reason: "cancelled" | "empty" | "missing";
      error?: string;
    };

export interface EnsureModelsDeps {
  isInteractive?: boolean;
  probeHardware?: (home: string) => Promise<HardwareProfile>;
  listInstalledModels?: (
    paths: PingPaths,
    hardware: HardwareProfile,
    enginePref?: EnginePreference,
    contextOverride?: number,
  ) => InstalledModelEntry[];
  runFirstStartSetup: (opts: ServeOptions) => Promise<SetupRunOutcome>;
}

/**
 * Resolve whether `pingd` / `pingd serve` / `pingd start` already has installed
 * models, should run interactive first-start setup before starting the idle
 * scheduler, or should exit without starting.
 */
export async function ensureModelsForStart(
  opts: ServeOptions,
  deps: EnsureModelsDeps,
): Promise<EnsureModelsResult> {
  const paths = resolvePingPaths(opts.home);
  const probe = deps.probeHardware ?? probeHardware;
  const listInstalled = deps.listInstalledModels ?? listInstalledModels;
  const hardware = await probe(paths.home);
  const installed = listInstalled(paths, hardware, opts.engine ?? "auto", opts.context);

  if (installed.length > 0) {
    return { action: "start", ranSetup: false };
  }

  const interactive =
    deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const canRunSetup = interactive && !opts.json && !opts.quiet && !opts.offline;

  if (!canRunSetup) {
    const error = opts.offline
      ? "No models installed yet and --offline is set. Run `pingd` (or `pingd setup`) online to download models."
      : "No models installed yet. Run `pingd` in an interactive terminal, `pingd setup`, or `pingd pull` to download models.";
    return { action: "stop", exitCode: 1, reason: "missing", error };
  }

  const outcome = await deps.runFirstStartSetup(opts);
  if (outcome === "cancelled") {
    return { action: "stop", exitCode: 0, reason: "cancelled" };
  }
  if (outcome === "empty") {
    return { action: "stop", exitCode: 0, reason: "empty" };
  }

  const installedAfter = listInstalled(paths, hardware, opts.engine ?? "auto", opts.context);
  if (installedAfter.length === 0) {
    return {
      action: "stop",
      exitCode: 1,
      reason: "missing",
      error: "Setup completed without an installed model. Run `pingd setup` or `pingd pull` to install one.",
    };
  }

  return { action: "start", ranSetup: true };
}
