import fs from "node:fs";
import path from "node:path";
import {
  getModelFamily,
  listFittingFamilies,
  listFittingVariants,
  MODEL_CATALOG,
  resolveEngineAndDevice,
} from "./catalog.js";
import { isModelCached } from "./download.js";
import { type PingPaths, readSavedConfig, resolveModelDir, resolveModelSpecDir } from "./paths.js";
import type { EnginePreference, HardwareProfile, ModelFamilyId, ModelSpec } from "./types.js";

export type ModelDiskState = "installed" | "partial" | "none";

export interface InstalledModelEntry {
  /** Exposed OpenAI model id (e.g. "qwen4-35b-a3b", or "qwen4-35b-a3b:14.0gb" when multiple variants are installed). */
  id: string;
  family: ModelFamilyId;
  variant: string;
  model: ModelSpec;
  dir: string;
  context: number;
  recommended: boolean;
  isPrimaryForFamily: boolean;
}

function hasAnyFiles(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile()) return true;
      if (e.isDirectory() && hasAnyFiles(path.join(dir, e.name))) return true;
    }
  } catch {}
  return false;
}

export function getModelDiskState(paths: PingPaths, model: ModelSpec): ModelDiskState {
  const dir = resolveModelSpecDir(paths, model);
  if (isModelCached(dir)) return "installed";
  if (hasAnyFiles(dir)) return "partial";
  return "none";
}

/**
 * List all fully installed models compatible with this machine's selected engine,
 * ordered with the hardware-recommended family first.
 */
export function listInstalledModels(
  paths: PingPaths,
  hardware: HardwareProfile,
  enginePref: EnginePreference = "auto",
  contextOverride?: number,
): InstalledModelEntry[] {
  const saved = readSavedConfig(paths);
  const effEnginePref: EnginePreference =
    enginePref !== "auto" ? enginePref : (saved?.engine ?? "auto");
  const { engine, device } = resolveEngineAndDevice(hardware, effEnginePref);
  const families = listFittingFamilies(hardware, effEnginePref);
  const savedSet = new Set((saved?.models ?? []).map((m) => `${m.family}:${m.variant}`));

  const result: InstalledModelEntry[] = [];

  for (const fam of families) {
    const fittingVariants = listFittingVariants(hardware, fam.family.id, effEnginePref);
    const recVariant = fittingVariants[0]?.model.variant;

    const compatible = MODEL_CATALOG.filter((m) => {
      if (m.family !== fam.family.id || m.engine !== engine) return false;
      if (m.devices && (device === "mlx" || device === "cuda") && !m.devices.includes(device)) return false;
      return getModelDiskState(paths, m) === "installed";
    });

    // Order within a family: saved selection first, then hardware-recommended, then largest non-split.
    compatible.sort((a, b) => {
      const aSaved = savedSet.has(`${a.family}:${a.variant}`) ? 1 : 0;
      const bSaved = savedSet.has(`${b.family}:${b.variant}`) ? 1 : 0;
      if (aSaved !== bSaved) return bSaved - aSaved;
      if (a.variant === recVariant) return -1;
      if (b.variant === recVariant) return 1;
      const aSplit = a.isSplit ? 1 : 0;
      const bSplit = b.isSplit ? 1 : 0;
      if (aSplit !== bSplit) return aSplit - bSplit;
      return b.peakRamGb - a.peakRamGb;
    });

    const familyDefaultId = getModelFamily(fam.family.id).defaultModelId;
    compatible.forEach((model, idx) => {
      const isPrimary = idx === 0;
      result.push({
        id: isPrimary ? familyDefaultId : `${familyDefaultId}:${model.variant}`,
        family: model.family,
        variant: model.variant,
        model,
        dir: resolveModelSpecDir(paths, model),
        context: contextOverride ?? model.defaultContext,
        recommended: fam.recommended && model.variant === recVariant,
        isPrimaryForFamily: isPrimary,
      });
    });
  }

  return result;
}

/** Delete a model's cached or partial download directory. Returns true if anything was removed. */
export function removeModelFiles(paths: PingPaths, model: ModelSpec): boolean {
  const dir = resolveModelSpecDir(paths, model);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/**
 * Remove a shared speculative drafter directory if no installed or partial model
 * still references that drafter repo.
 */
export function pruneUnusedDrafters(paths: PingPaths): string[] {
  const referenced = new Set<string>();
  const allDrafters = new Set<string>();
  for (const m of MODEL_CATALOG) {
    if (!m.drafterRepo) continue;
    allDrafters.add(m.drafterRepo);
    if (getModelDiskState(paths, m) !== "none") {
      referenced.add(m.drafterRepo);
    }
  }
  const removed: string[] = [];
  for (const repo of allDrafters) {
    if (referenced.has(repo)) continue;
    const dir = resolveModelDir(paths, repo);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(repo);
    }
  }
  return removed;
}
