/**
 * @fileoverview Antigravity 本地自定义模型（Custom Models）身份与单价注册表。
 *
 * 背景：CLI 轨迹 protobuf 中的模型字段是**每套安装独立分配**的枚举号
 * （`1000 + n` -> `MODEL_PLACEHOLDER_Mn`）。官方模型由随包 `pricing-catalog.json`
 * 的 `placeholders` 表还原，而用户在 Antigravity 中添加的自定义模型枚举号
 * 只存在于本机 `~/.gemini/{antigravity,antigravity-ide,antigravity-cli,antigravity-idea}/`
 * 下的 `custom_model_identities.json` 与 `custom_models.json`，因此默认会退化为
 * 无身份、无单价的裸占位符。
 *
 * 安全原则：
 * 1. 仅补齐/覆盖**确凿证据**支持的条目：仍在 `custom_models.json` 中登记的自定义模型
 *    可覆盖同名占位符（本机枚举命名空间以其为准，实测 M419 在本机为 DeepSeek 而非官方表的 Argon Low）；
 *    已从 `custom_models.json` 删除、仅存留于 `custom_model_identities.json` 的历史模型
 *    只允许填充官方表未收录的键，绝不覆盖官方条目；
 * 2. 用户未在 `custom-model-pricing.json` 中显式配置单价的自定义模型严格保持未定价
 *    （`pricing: null` / `costUsd: null`），绝不借用其他模型单价；
 * 3. 任一文件缺失、JSON 损坏或字段类型异常时静默降级为空注册表，不影响主流程。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, PRODUCT_DATA_ROOTS } from './config.mjs';

/** 用户可编辑的自定义模型单价表（USD / 1M Tokens），与官方目录同口径。 */
export const CUSTOM_MODEL_PRICING_FILE = join(DATA_DIR, 'custom-model-pricing.json');

const IDENTITIES_FILE_NAME = 'custom_model_identities.json';
const MODELS_FILE_NAME = 'custom_models.json';

/** 自定义模型枚举号映射上限，防御异常文件导致的内存膨胀。 */
const MAX_REGISTRY_ENTRIES = 4096;

/** @type {{ fingerprint: string, registry: Map<string, object>, reserved: Set<number> } | null} */
let registryCache = null;
/** @type {{ fingerprint: string, pricing: Record<string, object> } | null} */
let pricingCache = null;

function readJsonFile(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function fileFingerprint(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return '';
    const st = statSync(filePath);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return '';
  }
}

function cleanString(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 将模型资源名（`models/deepai-glm-5.3-flash`）转为可读的规范 slug。
 *
 * @param {string} resourceName
 * @returns {string}
 */
function slugFromResourceName(resourceName) {
  return cleanString(resourceName, 200)
    .replace(/^models\//i, '')
    .replace(/^custom\//i, '')
    .toLowerCase()
    .replace(/[^a-z0-9.+-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 依据模型名/展示名推断自定义模型所属家族，复用官方家族的四种取值。
 * 注意：自定义步骤在 protobuf 中的 `apiProvider` 常被上报为
 * `API_PROVIDER_GOOGLE_GEMINI`（宿主统一走 Gemini 通道），因此**绝不能**用
 * provider 推断自定义模型家族，只能看名称。
 *
 * @param {...string} parts 模型 ID、外部模型名与展示名
 * @returns {'Gemini'|'Claude'|'GPT'|'Other'}
 */
export function inferCustomModelFamily(...parts) {
  const text = parts
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (/\bclaude\b|\banthropic\b|\bsonnet\b|\bopus\b|\bhaiku\b|\bfable\b/.test(text)) {
    return 'Claude';
  }
  if (/\bgpt\b|\bopenai\b|\bluna\b|\bo[134](?:[-_.]|$)/.test(text)) return 'GPT';
  if (/\bgemini\b|\bbard\b/.test(text)) return 'Gemini';
  return 'Other';
}

/**
 * 由 `custom_models.json` 条目构造注册表记录（不含枚举号）。
 *
 * @param {object} model
 * @returns {object|null}
 */
function buildRegistryRecord(model) {
  const name = cleanString(model?.name, 200);
  if (!name) return null;
  const provider = cleanString(model?.provider, 40).toLowerCase();
  // identities 中也会登记官方模型资源名（如 models/google/gemini-4-hydrogen），
  // 只有 provider 为 custom 的条目才是用户自定义模型。
  if (provider && provider !== 'custom') return null;
  const externalModelName = cleanString(model?.externalModelName, 120);
  const displayName = cleanString(model?.displayName, 120);
  const resourceSlug = slugFromResourceName(name);
  const modelId = externalModelName || resourceSlug || name;
  const label =
    displayName ||
    (externalModelName ? externalModelName.replace(/[-_.]+/g, ' ').trim() : '') ||
    resourceSlug ||
    name;
  if (!modelId || !label) return null;
  return {
    modelId,
    label,
    resourceName: name,
    resourceSlug,
    externalModelName,
    provider: 'custom',
    apiFormat: cleanString(model?.apiFormat, 40).toLowerCase(),
    contextWindow: finiteNumber(model?.contextWindow),
    maxOutputTokens: finiteNumber(model?.maxOutputTokens),
    isCustom: true,
    hasActiveConfig: true,
  };
}

/**
 * 计算自定义模型相关文件的变更指纹（仅 stat，不读内容），供目录按需重建使用。
 *
 * @returns {string}
 */
export function getCustomCatalogFingerprint() {
  const roots = Array.isArray(PRODUCT_DATA_ROOTS) ? PRODUCT_DATA_ROOTS : [];
  return (
    roots
      .map(
        (root) =>
          `${root}|${fileFingerprint(join(root, IDENTITIES_FILE_NAME))}|${fileFingerprint(join(root, MODELS_FILE_NAME))}`
      )
      .join(';') +
    `||${CUSTOM_MODEL_PRICING_FILE}|${fileFingerprint(CUSTOM_MODEL_PRICING_FILE)}`
  );
}

/**
 * 加载并缓存本机自定义模型枚举注册表。
 *
 * @param {{ refresh?: boolean }} [options]
 * @returns {{ registry: Map<string, object>, reserved: Set<number> }}
 *   `registry` 以 `MODEL_PLACEHOLDER_M<n>` 为键；`reserved` 为宿主声明保留的官方枚举号集合。
 */
export function loadCustomModelRegistry({ refresh = false } = {}) {
  const roots = Array.isArray(PRODUCT_DATA_ROOTS) ? PRODUCT_DATA_ROOTS : [];
  const fingerprint = roots
    .map(
      (root) =>
        `${root}|${fileFingerprint(join(root, IDENTITIES_FILE_NAME))}|${fileFingerprint(join(root, MODELS_FILE_NAME))}`
    )
    .join(';');
  if (!refresh && registryCache && registryCache.fingerprint === fingerprint) {
    return { registry: registryCache.registry, reserved: registryCache.reserved };
  }

  const registry = new Map();
  const reserved = new Set();
  for (const root of roots) {
    const identities = readJsonFile(join(root, IDENTITIES_FILE_NAME));
    if (!identities || typeof identities !== 'object') continue;
    const assignments =
      identities.assignments && typeof identities.assignments === 'object'
        ? identities.assignments
        : {};
    const modelsByName = readCustomModelsFromRoot(root);
    if (Array.isArray(identities.reserved)) {
      for (const n of identities.reserved) {
        const num = Number(n);
        if (Number.isFinite(num) && num > 0) reserved.add(num);
      }
    }
    for (const [resourceName, enumNumber] of Object.entries(assignments)) {
      const num = Number(enumNumber);
      if (!Number.isFinite(num) || num <= 0) continue;
      const key = `MODEL_PLACEHOLDER_M${Math.floor(num)}`;
      if (registry.has(key) || registry.size >= MAX_REGISTRY_ENTRIES) continue;
      const configured = modelsByName.get(resourceName);
      if (configured) {
        const record = buildRegistryRecord(configured);
        if (record) registry.set(key, record);
        continue;
      }
      // 模型已从 custom_models.json 删除，但历史轨迹仍带该枚举号：仅还原身份名，
      // 标记为无活动配置，调用方不得据此覆盖官方占位符条目。
      const slug = slugFromResourceName(resourceName);
      if (!slug) continue;
      registry.set(key, {
        modelId: slug,
        label: slug.replace(/[-_.]+/g, ' ').trim(),
        resourceName,
        resourceSlug: slug,
        externalModelName: slug,
        provider: 'custom',
        apiFormat: '',
        contextWindow: null,
        maxOutputTokens: null,
        isCustom: true,
        hasActiveConfig: false,
      });
    }
  }

  registryCache = { fingerprint, registry, reserved };
  return { registry, reserved };
}

/** 读取单个产品根目录的 `custom_models.json`，返回 `name -> 配置` 表。 */
function readCustomModelsFromRoot(root) {
  const raw = readJsonFile(join(root, MODELS_FILE_NAME));
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
  const byName = new Map();
  for (const item of list) {
    const name = cleanString(item?.name, 200);
    if (name) byName.set(name, item);
  }
  return byName;
}

/**
 * 查询某个模型键是否由本机自定义模型占用。
 *
 * @param {string} modelKey 步骤模型键（`MODEL_PLACEHOLDER_M<n>` 或自定义模型 ID）
 * @returns {object|null}
 */
export function getCustomModelEntry(modelKey) {
  const raw = String(modelKey || '').trim();
  if (!raw) return null;
  const { registry } = loadCustomModelRegistry();
  if (/^MODEL_PLACEHOLDER_M\d+$/i.test(raw)) {
    return registry.get(raw.toUpperCase()) || null;
  }
  for (const entry of registry.values()) {
    if (
      entry.modelId === raw ||
      entry.externalModelName === raw ||
      entry.resourceSlug === raw ||
      entry.resourceName === raw
    ) {
      return entry;
    }
  }
  return null;
}

/**
 * 判断给定模型键是否指向用户自定义模型，用于阻止 protobuf 的
 * `API_PROVIDER_GOOGLE_GEMINI` 把 DeepSeek / GLM / GPT 等自定义模型误归入 Gemini 家族。
 *
 * @param {string} modelKey
 * @returns {boolean}
 */
export function isCustomModelKey(modelKey) {
  return Boolean(getCustomModelEntry(modelKey));
}

/**
 * 校验并清洗单条自定义单价：数值必须为原生 number、非负且 <= 10000。
 *
 * @param {unknown} entry
 * @returns {object|null}
 */
export function sanitizeCustomPricingEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { input, cache, output } = entry;
  for (const rate of [input, cache, output]) {
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 10000) {
      return null;
    }
  }
  const short = cleanString(entry.short, 40);
  const family = cleanString(entry.family, 40);
  const cleaned = { input, cache, output };
  const imageOutput = entry.imageOutput;
  if (typeof imageOutput === 'number' && Number.isFinite(imageOutput) && imageOutput >= 0) {
    cleaned.imageOutput = Math.min(imageOutput, 10000);
  }
  if (short) cleaned.short = short;
  if (family) cleaned.family = family;
  return cleaned;
}

/**
 * 读取用户手工维护的自定义模型单价表。
 *
 * 文件格式（USD / 1M Tokens，与官方目录完全一致）：
 *
 * ```json
 * {
 *   "version": 1,
 *   "pricing": {
 *     "glm-5.3-flash": { "input": 0, "cache": 0, "output": 0, "short": "glm-5.3-flash", "family": "Other" },
 *     "MODEL_PLACEHOLDER_M419": { "input": 0.25, "cache": 0.03, "output": 1 }
 *   }
 * }
 * ```
 *
 * 键可为外部模型名、资源名 slug 或 `MODEL_PLACEHOLDER_M<n>`。与官方目录不同，
 * 此处允许 `input/cache/output` 全为 0：自定义模型常经本地代理转发免费额度，
 * 全 0 是用户显式声明的真实价格而非「未定价」占位。
 *
 * @param {{ refresh?: boolean }} [options]
 * @returns {Record<string, object>} 已清洗的 `键 -> 单价条目`
 */
export function loadCustomModelPricing({ refresh = false } = {}) {
  const fingerprint = fileFingerprint(CUSTOM_MODEL_PRICING_FILE);
  if (!refresh && pricingCache && pricingCache.fingerprint === fingerprint) {
    return pricingCache.pricing;
  }
  const raw = readJsonFile(CUSTOM_MODEL_PRICING_FILE);
  const source = raw?.pricing && typeof raw.pricing === 'object' ? raw.pricing : raw;
  const pricing = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [k, v] of Object.entries(source)) {
      const key = String(k || '').trim();
      const entry = sanitizeCustomPricingEntry(v);
      if (!key || !entry) continue;
      pricing[key] = entry;
    }
  }
  pricingCache = { fingerprint, pricing };
  return pricing;
}

/**
 * 生成供 `rebuildActiveCatalog()` 合并的自定义目录覆盖层。
 *
 * @param {{ refresh?: boolean }} [options]
 * @returns {{ placeholders: Record<string, object>, pricing: Record<string, object>, customKeys: string[] }}
 */
export function buildCustomCatalogOverlay({ refresh = false } = {}) {
  const { registry } = loadCustomModelRegistry({ refresh });
  const userPricing = loadCustomModelPricing({ refresh });
  const placeholders = {};
  const pricing = {};
  const customKeys = [];
  for (const [key, entry] of registry.entries()) {
    if (!entry?.isCustom) continue;
    customKeys.push(key);
    placeholders[key] = {
      modelId: entry.modelId,
      label: entry.label,
      isCustom: true,
      hasActiveConfig: Boolean(entry.hasActiveConfig),
    };
    if (!entry.hasActiveConfig) continue;
    const lookupKeys = [key, entry.modelId, entry.externalModelName, entry.resourceSlug].filter(
      (v, i, arr) => v && arr.indexOf(v) === i
    );
    let matched = null;
    for (const lk of lookupKeys) {
      if (userPricing[lk]) {
        matched = userPricing[lk];
        break;
      }
    }
    if (!matched) continue;
    const record = {
      input: matched.input,
      cache: matched.cache,
      output: matched.output,
      ...(matched.imageOutput !== undefined ? { imageOutput: matched.imageOutput } : {}),
      short: matched.short || entry.externalModelName || entry.resourceSlug || entry.modelId,
      family:
        matched.family ||
        inferCustomModelFamily(entry.modelId, entry.externalModelName, entry.label),
      isCustomPricing: true,
    };
    for (const lk of lookupKeys) pricing[lk] = record;
  }
  return { placeholders, pricing, customKeys };
}

/**
 * 返回本机自定义模型声明的总上下文窗口（`custom_models.json` 的 `contextWindow`）。
 *
 * 键与宿主模型枚举号一致（`MODEL_PLACEHOLDER_M<n>`），供展示层读取真实窗口使用；
 * 宿主上报的 `maxTokens - maxOutputTokens` 只是压缩阈值，不能当作模型窗口展示。
 *
 * @returns {Map<string, number>}
 */
export function getCustomContextWindows() {
  const windows = new Map();
  for (const [key, entry] of loadCustomModelRegistry().registry.entries()) {
    const declared = Number(entry?.contextWindow);
    if (entry?.isCustom && Number.isSafeInteger(declared) && declared > 0) {
      windows.set(key, declared);
    }
  }
  return windows;
}

/**
 * 返回自定义注册表规模摘要，供设置页与诊断接口展示。
 *
 * @returns {object}
 */
export function getCustomModelStatus() {
  const { registry, reserved } = loadCustomModelRegistry();
  const userPricing = loadCustomModelPricing();
  const active = Array.from(registry.values()).filter((e) => e.hasActiveConfig);
  return {
    roots: Array.isArray(PRODUCT_DATA_ROOTS) ? PRODUCT_DATA_ROOTS : [],
    trackedCount: registry.size,
    activeCount: active.length,
    reservedCount: reserved.size,
    pricedCount: active.filter((e) => userPricing[e.modelId] || userPricing[e.externalModelName])
      .length,
    pricingFile: CUSTOM_MODEL_PRICING_FILE,
    pricingFileExists: existsSync(CUSTOM_MODEL_PRICING_FILE),
    models: active.map((e) => ({
      modelId: e.modelId,
      label: e.label,
      externalModelName: e.externalModelName,
      apiFormat: e.apiFormat,
      contextWindow: e.contextWindow,
      maxOutputTokens: e.maxOutputTokens,
      family: inferCustomModelFamily(e.modelId, e.externalModelName, e.label),
    })),
  };
}
