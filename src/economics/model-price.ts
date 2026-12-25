import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogDate, modelAliases, priceGroups, type ModelPrice, type TokenPrice } from "./pricing-catalog.js";
import { normalizeModelId } from "../upstream/penro-rates.js";

const bundled = new Map<string, ModelPrice>();
for (const [names, price] of priceGroups) {
  for (const name of names) bundled.set(name, price);
}

function validPrice(price: TokenPrice | undefined): price is TokenPrice {
  return !!price && [price.input, price.cache, price.output].every(n => Number.isFinite(n) && n >= 0 && n <= 10_000)
    && price.input > 0 && price.cache <= price.input;
}

// Use newer local data when available. The panel also works offline.
function readCatalog(file: string) {
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 1_048_576) return;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const updated = Date.parse(data.updatedAt);
    if (data.schemaVersion === 1 && updated >= Date.parse(catalogDate) && data.pricing) {
      return { updated, pricing: data.pricing as Record<string, ModelPrice>, aliases: data.placeholders };
    }
  } catch {
    // A partially written cache is transient. The packaged prices remain usable.
  }
}

let cachedHome = "";
let expires = 0;
let prices = bundled;
let aliases = new Map(Object.entries(modelAliases));

function refreshPrices() {
  const home = process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini");
  const now = Date.now();
  if (cachedHome === home && now < expires) return;
  cachedHome = home;
  expires = now + 60_000;
  const dataDir = process.env.USAGE_MONITOR_DATA_DIR || path.join(home, "antigravity/sidecar_data/usage-monitor/panel/data");
  const sources = [
    readCatalog(path.join(home, "config/plugins/usage-monitor/pricing-catalog.json")),
    readCatalog(path.join(dataDir, "remote_pricing_cache.json")),
  ].filter(source => source !== undefined).sort((a, b) => a.updated - b.updated);
  prices = new Map(bundled);
  aliases = new Map(Object.entries(modelAliases));
  for (const source of sources) {
    for (const [name, price] of Object.entries(source.pricing)) {
      if (validPrice(price)) prices.set(name, price);
    }
    for (const [key, entry] of Object.entries(source.aliases ?? {})) {
      if (entry && typeof entry === "object" && "modelId" in entry && typeof entry.modelId === "string") {
        aliases.set(key, entry.modelId);
      }
    }
  }
}

export function modelPrice(model: string, at = Date.now()): TokenPrice | undefined {
  if (!model || typeof model !== "string") return;
  refreshPrices();
  const raw = model.trim().split("/").at(-1) ?? "";
  const id = aliases.get(raw.toUpperCase()) ?? raw.toLowerCase().replace(/[ ()_]+/g, "-").replace(/-$/, "");
  const tier = normalizeModelId(id);
  const base = tier.replace(/-(?:extra-low|xhigh|high|medium|low|max|thinking|tiered|latest|00[1-9])$/, "");
  const price = prices.get(id) ?? prices.get(tier) ?? prices.get(tier.replace(/\./g, "-"))
    ?? prices.get(base) ?? prices.get(base.replace(/\./g, "-"));
  if (!price || !Array.isArray(price.phases)) return price;
  return price.phases.find(phase => validPrice(phase)
    && (phase.from === undefined || (typeof phase.from === "string" && Date.parse(phase.from) <= at))
    && (phase.until === undefined || (typeof phase.until === "string" && at < Date.parse(phase.until)))) ?? price;
}
