export function isValidServiceTierString(value, { allowEmpty = true } = {}) {
  return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= 256 && value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value);
}

export function fallbackDisplayName(id) {
  if (id === "priority" || id === "fast") return "Fast";
  return id;
}

export function modelServiceTiers(raw) {
  const modern = Object.hasOwn(raw, "serviceTiers") && Array.isArray(raw.serviceTiers);
  const legacy = Array.isArray(raw.additionalSpeedTiers);
  const entries = modern ? raw.serviceTiers : (legacy ? raw.additionalSpeedTiers.map(id => ({ id })) : []);
  const tiers = new Map();
  for (const entry of entries) {
    const id = entry?.id;
    if (!id || !isValidServiceTierString(id) || /^(default|standard)$/i.test(id) || tiers.has(id)) continue;
    tiers.set(id, { id, name: typeof entry.name === "string" && entry.name || fallbackDisplayName(id),
      description: typeof entry.description === "string" ? entry.description : "" });
  }
  return { serviceTiersKnown: modern || legacy, serviceTiers: [...tiers.values()],
    defaultServiceTier: raw.defaultServiceTier ?? null };
}

export function normalizeServiceTierForModel(raw, modelDef) {
  if (!raw) return "";
  if (/^(default|standard)$/i.test(raw)) return "default";
  const tiers = modelDef?.serviceTiers || [];
  if (tiers.some(t => t.id === raw)) return raw;
  const folded = raw.toLowerCase();
  if (folded !== "fast" && folded !== "priority") return raw;
  const alias = folded === "fast" ? "priority" : "fast";
  return tiers.find(t => t.id.toLowerCase() === folded)?.id ??
    tiers.find(t => t.id.toLowerCase() === alias)?.id ?? raw;
}

export function extractUpstreamServiceTier(obj, modelDef) {
  if (!obj || !Object.hasOwn(obj, "serviceTier")) return { present: false, value: undefined };
  const raw = obj.serviceTier;
  return { present: true, value: raw && isValidServiceTierString(raw) ? normalizeServiceTierForModel(raw, modelDef) : null };
}

export function targetModelDef(catalog, model) {
  const id = model || catalog.configuredModel;
  return catalog.models.find(m => id ? m.id === id : m.isDefault);
}

export function validateSelection(catalog, values, { changedKeys, scope, boundModel, defaults = {} }) {
  const keys = new Set(changedKeys);
  if (!keys.has("model") && !keys.has("effort") && !keys.has("serviceTier")) return values;
  const target = values.model || (scope === "global" ? "" : boundModel || defaults.model);
  const model = targetModelDef(catalog, target);
  if ((keys.has("model") || keys.has("effort")) && values.effort) {
    const candidates = model ? [model] : catalog.models;
    if (!candidates.some(m => m.supportedReasoningEfforts?.includes(values.effort))) {
      throw Object.assign(new Error("模型不支持该思考强度。"), { statusCode: 400 });
    }
  }
  if ((!keys.has("model") && !keys.has("serviceTier")) || !Object.hasOwn(values, "serviceTier")) return values;
  if (!isValidServiceTierString(values.serviceTier)) {
    throw Object.assign(new Error("Invalid serviceTier."), { statusCode: 400 });
  }
  const serviceTier = normalizeServiceTierForModel(values.serviceTier, model);
  if (serviceTier && serviceTier !== "default") {
    if (model?.serviceTiersKnown && !model.serviceTiers.some(t => t.id === serviceTier)) {
      throw Object.assign(new Error("模型不支持该速度档位。"), { statusCode: 400 });
    }
    if (!model?.serviceTiersKnown && scope !== "dispatch") {
      throw Object.assign(new Error("无法验证该模型的速度档位。"), { statusCode: !model && !catalog.catalogComplete ? 503 : 400 });
    }
  }
  return { ...values, serviceTier };
}
