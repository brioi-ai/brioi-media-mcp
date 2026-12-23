import { billableReferenceSeconds } from './media-limits.mjs'
import bundledCatalog from '../catalog/media-catalog.json' with { type: 'json' }

const DEFAULT_CATALOG_URL = 'https://brioi.com/tools/media-catalog.json'
const DEFAULT_PRICING_URL = 'https://brioi.com/pricing/data.json'
const CACHE_TTL_MS = 10 * 60 * 1000

const cache = {
  catalog: { value: null, expiresAt: 0 },
  pricing: { value: null, expiresAt: 0 },
}

export function resetCatalogCache() {
  cache.catalog = { value: null, expiresAt: 0 }
  cache.pricing = { value: null, expiresAt: 0 }
}

export function getBundledCatalog() {
  return bundledCatalog
}

function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '')
}

export async function loadCatalog({
  catalogUrl = process.env.BRIOI_MEDIA_CATALOG_URL || DEFAULT_CATALOG_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE_CATALOG === '1',
} = {}) {
  const now = Date.now()
  if (cache.catalog.value && now < cache.catalog.expiresAt) {
    return cache.catalog.value
  }
  if (!skipRemote && catalogUrl) {
    try {
      const res = await fetchImpl(catalogUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      })
      if (res.ok) {
        const remote = await res.json()
        if (remote && Array.isArray(remote.models) && remote.models.length > 0) {
          // Keep model limits when a CDN still serves a pre-update catalog.
          let value = remote
          if ((remote.revision ?? 0) < bundledCatalog.revision) {
            const models = new Map(bundledCatalog.models.map(m => [m.id, m]))
            for (const model of remote.models) {
              const local = models.get(model.id)
              const limits = Object.fromEntries(Object.entries(local ?? {}).filter(([key]) =>
                /^(maxRef|minPrompt|maxPrompt|exclusiveFrames|supportsFirst|supportsRef)/.test(key)))
              models.set(model.id, { ...local, ...model, ...limits })
            }
            value = { ...remote, models: [...models.values()] }
          }
          // Newer remote catalogs can omit protocols known only to this binary.
          const extra = bundledCatalog.models.filter(m => m.protocol === 'midjourney' && !value.models.some(r => r.id === m.id))
          if (extra.length) value = { ...value, models: [...value.models, ...extra] }
          cache.catalog = { value, expiresAt: now + CACHE_TTL_MS }
          return value
        }
      }
    } catch {
      // Fallback silently to embedded catalog.
    }
  }
  cache.catalog = { value: bundledCatalog, expiresAt: now + 60_000 }
  return bundledCatalog
}

export async function loadPricing({
  pricingUrl = process.env.BRIOI_PRICING_URL || DEFAULT_PRICING_URL,
  fetchImpl = fetch,
  skipRemote = process.env.BRIOI_OFFLINE_CATALOG === '1',
} = {}) {
  const now = Date.now()
  if (cache.pricing.value && now < cache.pricing.expiresAt) {
    return cache.pricing.value
  }
  if (!skipRemote && pricingUrl) {
    try {
      const res = await fetchImpl(pricingUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      })
      if (res.ok) {
        const data = await res.json()
        if (data && typeof data === 'object') {
          cache.pricing = { value: data, expiresAt: now + CACHE_TTL_MS }
          return data
        }
      }
    } catch {
      // Optional enrichment only.
    }
  }
  return null
}

export function findPricingRow(pricingData, modelId) {
  if (!pricingData || !modelId) return null
  if (Array.isArray(pricingData.models)) {
    return pricingData.models.find((m) => m?.id === modelId) || null
  }
  if (pricingData.models && typeof pricingData.models === 'object') {
    return pricingData.models[modelId] || null
  }
  return null
}

export function formatPricingHint(row) {
  if (!row || typeof row !== 'object') return null
  if (row.billing === 'per_second' || row.billing === 'second') {
    const perSec = row.perSecondCny || row.perSecond || null
    if (perSec && typeof perSec === 'object') {
      const entries = Object.entries(perSec)
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
        .map(([k, v]) => (k === '*' ? `¥${Number(v.toFixed(3))}/s` : `${k}: ¥${Number(v.toFixed(3))}/s`))
      if (entries.length) return entries.join(', ')
    }
    if (typeof row.startingRateCny === 'number') {
      return `¥${Number(row.startingRateCny.toFixed(3))}/s 起`
    }
  }
  if (row.billing === 'per_call' || row.billing === 'call') {
    if (Array.isArray(row.perCallTiersCny) && row.perCallTiersCny.length > 0) {
      const entries = row.perCallTiersCny
        .filter((t) => t && typeof t.priceCny === 'number' && Number.isFinite(t.priceCny))
        .map((t) => `${String(t.label || '').replace(/（默认）/, '')}: ¥${Number(t.priceCny.toFixed(3))}/张`)
      if (entries.length) return entries.join(', ')
    }
    const tiers = row.tiersCny || row.tiers || null
    if (tiers && typeof tiers === 'object') {
      const entries = Object.entries(tiers)
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
        .map(([k, v]) => `${k}: ¥${Number(v.toFixed(3))}/张`)
      if (entries.length) return entries.join(', ')
    }
    const perCall = row.perCallCny ?? row.perCall ?? row.startingRateCny
    if (typeof perCall === 'number') {
      return `¥${Number(perCall.toFixed(3))}/张`
    }
  }
  if (typeof row.displayZh === 'string' && row.displayZh.trim()) {
    return row.displayZh.trim()
  }
  return null
}

function secondRate(map, resolution) {
  if (!map || typeof map !== 'object') return null
  const key = Object.keys(map).find(k => k.toLowerCase() === String(resolution || '').toLowerCase()) ?? '*'
  const rate = map[key]
  return Number.isFinite(rate) && rate > 0 ? rate : null
}

export function estimateVideoCny(row, {
  modelId = row?.id, resolution, duration, referenceVideoSeconds, hasRefVideo = referenceVideoSeconds != null,
} = {}) {
  if (!row || typeof row !== 'object') return null
  const input = billableReferenceSeconds(modelId, hasRefVideo, referenceVideoSeconds)
  if (input === null) return null
  const baseMap = row.perSecondCny || row.perSecond
  const refMap = row.referenceVideoPerSecondCny || row.referenceVideoPerSecond
  const outputRate = secondRate(hasRefVideo && !input && refMap ? refMap : baseMap, resolution)
  const inputRate = input && (refMap || modelId === 'happywan-prime') ? secondRate(refMap, resolution) : outputRate
  if (!outputRate || !inputRate) return null
  return Number((outputRate * Number(duration ?? 5) + inputRate * input).toFixed(2))
}

export function resolveModelSpec(catalog, inputModel, kind, availableModelIds = null) {
  const models = Array.isArray(catalog?.models) ? catalog.models : []
  const pool = kind ? models.filter((m) => m.kind === kind) : models
  const raw = String(inputModel || '').trim()

  if (!raw) {
    const defaultId = kind === 'video' ? catalog?.defaultVideoModel : catalog?.defaultImageModel
    if (availableModelIds && availableModelIds.size > 0) {
      if (defaultId && availableModelIds.has(defaultId)) {
        const hit = pool.find((m) => m.id === defaultId)
        if (hit) return hit
      }
      const firstFeatured = pool.find((m) => m.featured && availableModelIds.has(m.id))
      if (firstFeatured) return firstFeatured
      const firstAny = pool.find((m) => availableModelIds.has(m.id))
      if (firstAny) return firstAny
    }
    return pool.find((m) => m.id === defaultId) || pool.find((m) => m.featured) || pool[0] || null
  }

  const exact = pool.find((m) => m.id.toLowerCase() === raw.toLowerCase())
  if (exact) return exact

  const needle = normalizeToken(raw)
  const mj = pool.find(m => m.protocol === 'midjourney' && [m.id, m.title, ...m.aliases].some(
    alias => normalizeToken(alias).replaceAll('-', '') === needle.replaceAll('-', '')))
  if (mj) return mj
  const aliasHit = pool.find((m) => {
    if (normalizeToken(m.id) === needle) return true
    if (normalizeToken(m.title) === needle) return true
    return Array.isArray(m.aliases) && m.aliases.some((a) => normalizeToken(a) === needle)
  })
  if (aliasHit) return aliasHit

  // A partial MJ match must never spend credits on another action or /v1/images.
  if (/^(?:mj|midjourney)/i.test(raw)) return null
  // Fuzzy substring match on aliases or IDs for colloquial requests (e.g. "即梦5.5", "可灵4.5")
  const fuzzyHit = pool.find((m) => {
    if (m.protocol === 'midjourney') return false
    if (normalizeToken(m.id).includes(needle) || needle.includes(normalizeToken(m.id))) return true
    return Array.isArray(m.aliases) && m.aliases.some((a) => {
      const na = normalizeToken(a)
      return na.length >= 2 && (needle.includes(na) || na.includes(needle))
    })
  })
  if (fuzzyHit) return fuzzyHit

  // Allow pass-through for brand-new models present in user's /v1/models even before catalog update
  if (availableModelIds && availableModelIds.has(raw)) {
    return {
      id: raw,
      kind: kind || (/(video|seedance|kling|pixverse|happywan|sora|veo|wan)/i.test(raw) ? 'video' : 'image'),
      protocol: kind === 'video' ? 'video_v1_ref' : 'openai_async_image',
      featured: false,
      title: raw,
      summary: '动态发现的模型（以 Brioi 文档参数为准）',
      supportsEdit: true,
    }
  }

  return null
}

export function checkHighCostGuardrail(spec, params = {}) {
  if (!spec || params.confirm_high_cost === true) return null
  if (spec.kind === 'image') {
    const size = String(params.size || params.resolution || '').toUpperCase()
    const highSizes = (spec.highCostSizes || ['8K']).map((s) => s.toUpperCase())
    if (size && highSizes.includes(size)) {
      return `请求了高价档位（${spec.id} @ ${size}）。请先向用户说明该档位费用较高，获得用户确认后再传 confirm_high_cost: true 重试。`
    }
  }
  if (spec.kind === 'video') {
    const res = String(params.resolution || spec.defaultResolution || '').toLowerCase()
    const dur = Number(params.duration ?? spec.defaultDuration ?? 5)
    const highRes = (spec.highCostResolutions || ['4k', '2k']).map((r) => r.toLowerCase())
    const reasons = []
    if (res && highRes.includes(res)) reasons.push(`高分辨率 ${res}`)
    if (Number.isFinite(dur) && dur > 10) reasons.push(`较长时长 ${dur} 秒`)
    if (reasons.length > 0) {
      return `本次视频请求包含高消耗参数（${spec.id}：${reasons.join('、')}）。请先向用户告知预计费用并确认，确认后再传 confirm_high_cost: true 提交。`
    }
  }
  return null
}
