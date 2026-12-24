import {
  normalizeModelId,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
} from "../upstream/penro-policy.js";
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

export function resolveConservatismTier(modelId?: string, override: FoldConservatism = "auto") {
  return resolveModelConservatism(modelId, override);
}

export { normalizeModelId, resolveModelConservatism, resolvePriceRates, resolvePricingCliff };
