import {
  normalizeModelId,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
} from "../upstream/penro-policy.js";
import { policySettings } from "../upstream/penro-presets.js";
import { hybridSettings } from "../upstream/settings.js";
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

export function getModelRateProfile(modelId?: string): ModelRateProfile {
  // Use the same model identifier as PenroSessionController.configure for both lookups.
  const rates = resolvePriceRates(modelId);
  const cliff = resolvePricingCliff(modelId);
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

// Public callers expect the model tier's lambda and fidelity contract.
// DSH owns the effective hysteresis, including the paper baseline.
export function resolveConservatismTier(
  modelId?: string,
  override: FoldConservatism = "auto",
  options: ConservatismTierOptions = {}
): ConservatismTier {
  const base = resolveModelConservatism(modelId, override);
  const settings = hybridSettings({
    penroPreset: options.preset,
    activeWorkHysteresis: typeof options.activeWorkHysteresis === "number" ? options.activeWorkHysteresis : undefined,
  }, {});
  const { activeWorkHysteresis } = policySettings({
    preset: settings.penroPreset, activeWorkHysteresis: settings.activeWorkHysteresis,
  });
  return { ...base, activeWorkHysteresis };
}

export { normalizeModelId, resolveModelConservatism, resolvePriceRates, resolvePricingCliff };
