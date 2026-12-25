import {
  normalizeModelId,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
} from "../upstream/penro-policy.js";
import { DEFAULT_ACTIVE_WORK_HYSTERESIS, resolvePreset } from "../upstream/penro-presets.js";
import type { RateTuple } from "../upstream/penro-rates.js";
import type { FoldConservatism } from "../types.js";

export interface ModelRateProfile {
  modelFamily: string;
  rates: RateTuple;
  uncachedInputPerM: number;
  cachedReadPerM: number;
  outputPerM: number;
  pricingCliffTokens: number | undefined;
  defaultContextWindow: number;
}

/**
 * Maps Antigravity Gemini 3 model IDs (`gemini-3-pro`, `gemini-3.1-pro-preview`, `gemini-3-flash`, etc.)
 * onto their Gemini Pro / Flash reference tariff cards while leaving every model already in
 * upstream `penro-rates.js` `MODEL_CATALOG` 100% untouched.
 */
export function mapAntigravityCatalogAlias(modelId?: string): string | undefined {
  if (!modelId) return modelId;
  const bare = normalizeModelId(modelId);
  if (/^gemini-3(?:\.\d+)?-flash-lite\b/.test(bare)) return "gemini-2.5-flash-lite";
  if (/^gemini-3(?:\.\d+)?-flash\b/.test(bare)) return "gemini-2.5-flash";
  if (/^gemini-3(?:\.\d+)?-pro\b/.test(bare)) return "gemini-2.5-pro";
  return modelId;
}

export function getModelRateProfile(modelId?: string): ModelRateProfile {
  const mapped = mapAntigravityCatalogAlias(modelId);
  const rates = resolvePriceRates(mapped);
  const cliff = resolvePricingCliff(mapped);
  const norm = normalizeModelId(modelId);
  const isGemini = norm.startsWith("gemini-");

  return {
    modelFamily: norm || "default",
    rates,
    uncachedInputPerM: rates[0],
    cachedReadPerM: rates[1],
    outputPerM: rates[2],
    pricingCliffTokens: cliff,
    defaultContextWindow: isGemini ? 1_048_576 : 200_000,
  };
}

export interface ConservatismTierOptions {
  preset?: string;
  activeWorkHysteresis?: number;
}

export type ConservatismTier = {
  lambda: number;
  activeWorkHysteresis: number;
  fidelityContract: boolean;
};

function validHysteresis(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Resolves a conservatism tier honoring the live Penro preset. `paper-v1`
 * pins `activeWorkHysteresis` to the upstream default; other presets use
 * the settings hysteresis when it is a positive finite number, else the
 * model tier default (2). `fidelityContract` here is the model tier value;
 * preset-level correction to false for `paper-v1` happens in the caller,
 * matching `PenroSessionController.configure`.
 */
export function resolveConservatismTier(
  modelId?: string,
  override: FoldConservatism = "auto",
  options: ConservatismTierOptions = {}
): ConservatismTier {
  const base = resolveModelConservatism(modelId, override);
  let preset: ReturnType<typeof resolvePreset> | undefined;
  if (options.preset !== undefined) {
    try {
      preset = resolvePreset(options.preset);
    } catch {
      preset = undefined;
    }
  }
  const hysteresis = validHysteresis(options.activeWorkHysteresis) ?? base.activeWorkHysteresis;
  if (preset === "paper-v1") {
    return {
      lambda: base.lambda,
      activeWorkHysteresis: DEFAULT_ACTIVE_WORK_HYSTERESIS,
      fidelityContract: base.fidelityContract,
    };
  }
  return { ...base, activeWorkHysteresis: hysteresis };
}

export { normalizeModelId, resolveModelConservatism, resolvePriceRates, resolvePricingCliff };
