import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MODEL_PREFIX, titleCase } from './config.mjs';

export const SLOT_FIRST = 1200;
export const SLOT_LAST = 1650;

// Matches the Antigravity frontend `eX()` regex `i9b` for stripping standard thinking suffixes.
export const STANDARD_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

function writePrivateJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function variantsFor(modelConfig) {
  const group = `${MODEL_PREFIX}${modelConfig.id}`;
  const label = modelConfig.label;
  const efforts = modelConfig.efforts || [];
  if (!efforts.length) {
    return {
      group,
      label,
      efforts: [],
      variants: [
        {
          id: group,
          group,
          label,
          effort: undefined,
          modelConfig,
        },
      ],
    };
  }
  return {
    group,
    label,
    efforts,
    variants: efforts.map((effort) => ({
      id: `${group}-${effort}`,
      group,
      label: `${label} (${titleCase(effort)})`,
      effort,
      modelConfig,
    })),
  };
}

export function resolveVariant(modelId, models) {
  if (!modelId || typeof modelId !== 'string' || !modelId.startsWith(MODEL_PREFIX)) {
    return undefined;
  }
  for (const modelConfig of models || []) {
    const found = variantsFor(modelConfig).variants.find((item) => item.id === modelId);
    if (found) return found;
  }
  return undefined;
}

export function placeholderNumber(value) {
  const match = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(value || '');
  return match ? Number(match[1]) : undefined;
}

export class SlotTable {
  constructor(filePath, { logger = console } = {}) {
    this.file = filePath || null;
    this.logger = logger;
    this.slots = {};
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (Number.isInteger(v) && v >= SLOT_FIRST && v <= SLOT_LAST) {
              this.slots[k] = v;
            }
          }
        }
      } catch (err) {
        this.logger?.error?.(
          `[antigravity-bridge] Failed to read slot table ${this.file} (${err.message}); starting fresh.`
        );
      }
    }
  }

  assign(ids, reserved = []) {
    const reservedSet = new Set(reserved);
    const activeSet = new Set(ids);
    const nextSlots = { ...this.slots };
    const assignedThisPass = new Set();
    let changed = false;

    // Preserve existing non-conflicting bindings first.
    for (const id of ids) {
      const existing = nextSlots[id];
      if (
        Number.isInteger(existing) &&
        existing >= SLOT_FIRST &&
        existing <= SLOT_LAST &&
        !reservedSet.has(existing) &&
        !assignedThisPass.has(existing)
      ) {
        assignedThisPass.add(existing);
      }
    }

    const persistedUsed = new Set(Object.values(nextSlots));

    for (const id of ids) {
      const existing = nextSlots[id];
      if (
        Number.isInteger(existing) &&
        existing >= SLOT_FIRST &&
        existing <= SLOT_LAST &&
        !reservedSet.has(existing) &&
        assignedThisPass.has(existing)
      ) {
        // Check that no earlier id in `ids` took the same duplicate slot
        const ownerIdx = ids.findIndex((other) => nextSlots[other] === existing);
        if (ownerIdx === ids.indexOf(id)) continue;
      }

      if (existing !== undefined && reservedSet.has(existing)) {
        this.logger?.error?.(
          `[antigravity-bridge] External model ${id} slot M${existing} is now used by official catalog; reassigning.`
        );
      }

      // First pass: prefer slots not used by any official or previously persisted entry.
      let chosen = -1;
      for (let num = SLOT_FIRST; num <= SLOT_LAST; num += 1) {
        if (!reservedSet.has(num) && !assignedThisPass.has(num) && !persistedUsed.has(num)) {
          chosen = num;
          break;
        }
      }

      // Second pass: recycle slots held only by inactive (removed) model IDs.
      if (chosen < 0) {
        const inactiveEntries = Object.entries(nextSlots).filter(([oldId]) => !activeSet.has(oldId));
        for (const [oldId, oldNum] of inactiveEntries) {
          if (!reservedSet.has(oldNum) && !assignedThisPass.has(oldNum)) {
            delete nextSlots[oldId];
            persistedUsed.delete(oldNum);
            chosen = oldNum;
            break;
          }
        }
      }

      if (chosen < 0) {
        throw new Error(
          `External model placeholder slots exhausted (M${SLOT_FIRST}..M${SLOT_LAST})`
        );
      }

      nextSlots[id] = chosen;
      assignedThisPass.add(chosen);
      persistedUsed.add(chosen);
      changed = true;
    }

    if (changed) {
      if (this.file) writePrivateJsonAtomic(this.file, nextSlots);
      this.slots = nextSlots;
    }
    return Object.fromEntries(ids.map((id) => [id, this.slots[id]]));
  }
}

export function catalogueEntry(variant, slot) {
  const { modelConfig } = variant;
  return {
    displayName: variant.label,
    model: `MODEL_PLACEHOLDER_M${slot}`,
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    supportsImages: Boolean(modelConfig.supportsImages),
    supportsThinking: Boolean(variant.effort),
    recommended: true,
    // Declare exact physical window sizes so context-unlock computes MaxTokens - MaxOutputTokens accurately.
    maxTokens: modelConfig.contextTokens,
    maxOutputTokens: modelConfig.maxOutputTokens,
    quotaInfo: { remainingFraction: 1 },
  };
}

export function injectCatalogue(catalogue, config, slotTable, { logger = console } = {}) {
  const officialModels = catalogue?.models || {};
  const officialGroups = catalogue?.groupedModels || {};
  const officialDisplayNames = new Set(
    Object.values(officialGroups)
      .map((g) => g?.displayName)
      .filter((name) => typeof name === 'string')
  );

  const reserved = Object.values(officialModels)
    .map((entry) => placeholderNumber(entry?.model))
    .filter(Number.isInteger);

  const groups = (config?.models || [])
    .map(variantsFor)
    .filter((group) => {
      const idClash =
        group.group in officialGroups ||
        group.variants.some((variant) => variant.id in officialModels);
      const displayClash = group.efforts.length > 0 && officialDisplayNames.has(group.label);
      if (idClash || displayClash) {
        logger?.error?.(
          `[antigravity-bridge] External model "${group.label}" clashes with an official catalog entry; skipped.`
        );
        return false;
      }
      return true;
    });

  const variants = groups.flatMap((group) => group.variants);
  if (!variants.length) {
    return { catalogue, variants: new Map() };
  }

  const slots = slotTable.assign(
    variants.map((variant) => variant.id),
    reserved
  );

  const models = { ...officialModels };
  for (const variant of variants) {
    models[variant.id] = catalogueEntry(variant, slots[variant.id]);
  }

  const groupedModels = { ...officialGroups };
  for (const group of groups.filter((item) => item.efforts.length > 0)) {
    groupedModels[group.group] = {
      displayName: group.label,
      supportedThinkingLevels: group.efforts.map((effort) => ({
        thinkingSuffix: effort,
        thinkingDisplayName: titleCase(effort),
      })),
    };
  }

  const injectedIds = variants.map((variant) => variant.id);
  const agentModelSorts = (catalogue?.agentModelSorts || []).map((sort) => {
    const [first, ...rest] = sort.groups || [];
    const existingIds = Array.isArray(first?.modelIds) ? first.modelIds : [];
    const mergedIds = [...existingIds];
    for (const id of injectedIds) {
      if (!mergedIds.includes(id)) mergedIds.push(id);
    }
    return {
      ...sort,
      groups: [{ ...(first || {}), modelIds: mergedIds }, ...rest],
    };
  });

  return {
    catalogue: {
      ...catalogue,
      models,
      groupedModels,
      agentModelSorts,
    },
    variants: new Map(variants.map((variant) => [variant.id, variant])),
  };
}

/**
 * Computes the set of role whitelist IDs required for Antigravity frontend's
 * `eX()` filter (`d.has(f.modelId.replace(/-(low|medium|high|xhigh|max)$/, ""))`).
 * Includes both base IDs (`agy-ext-<id>`) and full variant IDs for any non-standard
 * effort suffix (such as `none` or `ultra`).
 */
export function roleIdsForConfig(config) {
  const orchestrators = [];
  const executors = [];
  const orchSet = new Set();
  const execSet = new Set();

  for (const modelConfig of config?.models || []) {
    const roles = modelConfig.roles || [];
    if (!roles.length) continue;
    const { variants } = variantsFor(modelConfig);
    const matchedKeys = [];
    for (const variant of variants) {
      const normalized = variant.id.replace(STANDARD_EFFORT_SUFFIX, '');
      if (!matchedKeys.includes(normalized)) matchedKeys.push(normalized);
    }
    if (roles.includes('orchestrator')) {
      for (const key of matchedKeys) {
        if (!orchSet.has(key)) {
          orchSet.add(key);
          orchestrators.push(key);
        }
      }
    }
    if (roles.includes('executor')) {
      for (const key of matchedKeys) {
        if (!execSet.has(key)) {
          execSet.add(key);
          executors.push(key);
        }
      }
    }
  }
  return { orchestrators, executors };
}

export function injectExperiments(experimentsResponse, config) {
  const { orchestrators, executors } = roleIdsForConfig(config);
  if (!orchestrators.length && !executors.length) {
    return experimentsResponse;
  }

  const out = structuredClone(experimentsResponse || {});
  if (!Array.isArray(out.flags)) {
    out.flags = [];
  }

  let rolesFlag = out.flags.find((flag) => flag && flag.name === 'orchestrator-model-roles');
  let rolesObj = { orchestrators: [], executors: [] };
  if (rolesFlag && typeof rolesFlag.stringValue === 'string' && rolesFlag.stringValue.trim()) {
    try {
      const parsed = JSON.parse(rolesFlag.stringValue);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rolesObj = {
          ...parsed,
          orchestrators: Array.isArray(parsed.orchestrators) ? [...parsed.orchestrators] : [],
          executors: Array.isArray(parsed.executors) ? [...parsed.executors] : [],
        };
      }
    } catch {
      // Preserve fallback structure if upstream sent malformed stringValue.
    }
  }

  for (const id of orchestrators) {
    if (!rolesObj.orchestrators.includes(id)) rolesObj.orchestrators.push(id);
  }
  for (const id of executors) {
    if (!rolesObj.executors.includes(id)) rolesObj.executors.push(id);
  }

  if (rolesFlag) {
    rolesFlag.stringValue = JSON.stringify(rolesObj);
  } else {
    out.flags.push({
      name: 'orchestrator-model-roles',
      stringValue: JSON.stringify(rolesObj),
    });
  }

  if (config?.enableOrchestratorSelection !== false) {
    const enableFlag = out.flags.find((flag) => flag && flag.name === 'enable-orchestrator-model-selection');
    if (enableFlag) {
      enableFlag.boolValue = true;
    } else {
      out.flags.push({
        name: 'enable-orchestrator-model-selection',
        boolValue: true,
      });
    }
  }

  return out;
}
