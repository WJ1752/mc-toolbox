import { store } from './store.js'
import { pingServer, parseAddress } from './mc-ping.js'
import { DEFAULT_SETTINGS } from './defaults.js'

const monitors = () => store.get('monitors', { items: [] })
const runtime = new Map() // id -> { history, current, fails, streakFails, lastAttempt, checking, totalChecks, totalOk }
const activeChecks = new Map()
const requestedChecks = new Map()

// 轮询间隔的合法区间（秒）。旧实现把下限硬编码成 5 秒，导致「1 秒轮询」被静默改回 5 秒。
const MIN_INTERVAL = 1
const MAX_INTERVAL = 3600
// 调度器节拍（ms）。必须明显小于 MIN_INTERVAL*1000，否则 1 秒轮询会被 1000ms 定时器的相位抖动推迟到 2 秒。
// 250ms 让 1 秒间隔实际落在 1.00–1.25 秒；定时器 unref，4 次/秒的空转成本可以忽略。
const TICK_MS = 250

// 把任意输入规范成 [MIN_INTERVAL, MAX_INTERVAL] 内的有限数字：字符串会被转成数字，NaN/0/负数回落到 fallback，再回落到默认值。
function clampInterval(value, fallback = DEFAULT_SETTINGS.monitor.defaultInterval) {
  const n = Number(value)
  const f = Number(fallback)
  const base = Number.isFinite(n) && n > 0 ? n : Number.isFinite(f) && f > 0 ? f : DEFAULT_SETTINGS.monitor.defaultInterval
  return Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, base))
}

let tickTimer = null
let historyTimer = null
let running = false

function settingsNow() {
  return store.get('settings', DEFAULT_SETTINGS)
}

const METRICS = ['latency', 'players', 'loss']
function pickMetric(...vals) {
  for (const v of vals) if (METRICS.includes(v)) return v
  return 'latency'
}

function ensureRuntime(id) {
  if (!runtime.has(id)) {
    runtime.set(id, {
      history: [],
      current: null,
      fails: 0,
      streakFails: 0,
      lastAttempt: 0,
      checking: false,
      targetRevision: 0,
      historyRevision: 0,
      totalChecks: 0,
      totalOk: 0
    })
  }
  return runtime.get(id)
}

function loadHistory() {
  const h = store.get('history', { byId: {} })
  for (const [id, arr] of Object.entries(h.byId || {})) {
    const r = ensureRuntime(id)
    r.history = Array.isArray(arr) ? arr.slice(-Math.max(60, settingsNow().monitor.historyPoints)) : []
  }
}

function persistHistory(force = false) {
  if (!force) {
    if (!historyTimer) {
      historyTimer = setTimeout(() => persistHistory(true), 15000)
      historyTimer.unref?.()
    }
    return
  }
  clearTimeout(historyTimer)
  historyTimer = null
  const byId = {}
  for (const [id, r] of runtime.entries()) byId[id] = r.history
  store.set('history', { byId, updatedAt: Date.now() })
}

export function statsOf(r) {
  const h = r.history
  const okPoints = h.filter((p) => p.ok)
  const lat = okPoints.map((p) => p.ms).filter((n) => typeof n === 'number')
  const jitter = lat.length > 1
    ? lat.slice(1).reduce((sum, value, i) => sum + Math.abs(value - lat[i]), 0) / (lat.length - 1)
    : null
  const total = h.length || 1
  const recent = h.slice(-60)
  const recentOk = recent.filter((p) => p.ok).length
  return {
    total: h.length,
    uptime: h.length ? +((okPoints.length / total) * 100).toFixed(2) : null,
    uptimeRecent: recent.length ? +((recentOk / recent.length) * 100).toFixed(2) : null,
    avg: lat.length ? +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(1) : null,
    min: lat.length ? +Math.min(...lat).toFixed(1) : null,
    max: lat.length ? +Math.max(...lat).toFixed(1) : null,
    jitter: jitter == null ? null : +jitter.toFixed(1),
    loss: h.length ? +(((h.length - okPoints.length) / total) * 100).toFixed(2) : 0,
    streakFails: r.streakFails,
    totalChecks: r.totalChecks,
    totalOk: r.totalOk
  }
}

async function runCheck(mon, r) {
  const { targetRevision, historyRevision } = r
  r.checking = true
  r.lastAttempt = Date.now()
  try {
    const s = settingsNow()
    let result
    try {
      result = await pingServer({
        host: mon.host,
        port: mon.port,
        type: mon.type || 'auto',
        timeout: s.network.timeout,
        retries: s.network.retries,
        settings: s.network
      })
    } catch (e) {
      result = { ok: false, error: e.message, latency: null, data: null }
    }
    if (runtime.get(mon.id) !== r || r.targetRevision !== targetRevision) return
    const point = {
      t: Date.now(),
      ok: result.ok ? 1 : 0,
      ms: result.ok && result.latency != null ? Number(result.latency) : null,
      players: result.data?.players?.online ?? null
    }
    if (result.ok) {
      r.streakFails = 0
    } else {
      r.streakFails++
    }
    r.current = {
      ok: !!result.ok,
      offline: r.streakFails >= (s.monitor.offlineAfter || 2),
      latency: point.ms,
      edition: result.edition || null,
      error: result.ok ? null : result.error || '请求失败',
      players: result.data?.players || null,
      version: result.data?.version || null,
      motd: result.data?.motd || null,
      checkedAt: point.t,
      resolved: { host: result.resolvedHost, port: result.resolvedPort, ip: result.ip, viaSrv: result.viaSrv }
    }
    if (r.historyRevision === historyRevision) {
      r.totalChecks++
      if (result.ok) r.totalOk++
      r.history.push(point)
      const cap = Math.max(60, s.monitor.historyPoints)
      if (r.history.length > cap) r.history.splice(0, r.history.length - cap)
      persistHistory()
    }
  } catch (e) {
    // 单个监测项的异常不能让该项永久停在「检查中」，也不能让 tick 中断。
    if (runtime.get(mon.id) === r && r.targetRevision === targetRevision) {
      r.current = { ...(r.current || {}), ok: false, error: e.message || '检查失败', checkedAt: Date.now() }
    }
  } finally {
    r.checking = false
  }
}

function startCheck(mon) {
  const r = ensureRuntime(mon.id)
  const task = runCheck(mon, r).finally(() => {
    activeChecks.delete(mon.id)
    tick()
  })
  activeChecks.set(mon.id, { task, revision: r.targetRevision })
  return task
}

function requestCheck(id) {
  const active = activeChecks.get(id)
  if (active && active.revision === runtime.get(id)?.targetRevision) return active.task
  const pending = requestedChecks.get(id)
  if (pending) return pending.task
  let complete
  const task = new Promise(resolve => { complete = resolve })
  requestedChecks.set(id, { task, complete })
  tick()
  return task
}

function tick() {
  if (!running && !requestedChecks.size) return
  const s = settingsNow()
  const items = monitors().items
  let free = Math.max(1, s.network.concurrency || 8) - activeChecks.size
  if (free <= 0) return
  for (const [id, request] of requestedChecks) {
    if (activeChecks.has(id)) continue
    requestedChecks.delete(id)
    const mon = items.find(item => item.id === id)
    if (!mon) { request.complete(); continue }
    void startCheck(mon).then(request.complete)
    if (--free <= 0) return
  }
  if (!running) return
  const now = Date.now()
  const due = items.filter((m) => {
    if (m.paused === true || activeChecks.has(m.id)) return false
    // 每次都从库里现算间隔，不缓存：编辑后下一拍就生效，无需重启引擎。
    const interval = clampInterval(m.interval, s.monitor.defaultInterval) * 1000
    return now - ensureRuntime(m.id).lastAttempt >= interval
  }).sort((a, b) => runtime.get(a.id).lastAttempt - runtime.get(b.id).lastAttempt)
  for (const mon of due.slice(0, free)) void startCheck(mon)
}

export function startEngine() {
  loadHistory()
  running = settingsNow().monitor.autoStart === true
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
  if (running) {
    tickTimer = setInterval(tick, TICK_MS)
    tickTimer.unref?.()
    setTimeout(tick, TICK_MS)
  }
}

export function stopEngine() {
  running = false
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
  persistHistory(true)
}

export function isRunning() {
  return running
}

export function setRunning(v) {
  running = !!v
  if (running && !tickTimer) {
    tickTimer = setInterval(tick, TICK_MS)
    tickTimer.unref?.()
    setTimeout(tick, 50)
  } else if (!running && tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  return running
}

export function listMonitors() {
  return monitors().items.map((m) => ({ ...m }))
}

export function addMonitor(data) {
  const s = settingsNow()
  const parsed = parseAddress(data.host, data.port || null)
  const mon = {
    id: 'm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: (data.name || '').trim() || parsed.host + (parsed.port ? ':' + parsed.port : ''),
    host: parsed.host,
    port: parsed.port,
    type: data.type || s.network.defaultType || 'auto',
    interval: clampInterval(data.interval, s.monitor.defaultInterval),
    color: data.color || null,
    metric: pickMetric(data.metric, s.monitor.defaultMetric),
    createdAt: Date.now(),
    paused: false
  }
  const db = monitors()
  db.items.push(mon)
  store.set('monitors', db)
  ensureRuntime(mon.id)
  void requestCheck(mon.id)
  return mon
}

export function updateMonitor(id, patch) {
  const db = monitors()
  const idx = db.items.findIndex((m) => m.id === id)
  if (idx < 0) return null
  const mon = db.items[idx]
  const previousTarget = [mon.host, mon.port, mon.type]
  const allowed = ['name', 'host', 'port', 'type', 'interval', 'color', 'paused', 'metric']
  for (const k of allowed) {
    if (patch[k] === undefined) continue
    if (k === 'metric' && !METRICS.includes(patch[k])) continue
    if (k === 'interval') {
      // 以当前值兜底：写入的一定是 [1,3600] 内的数字，字符串 / NaN 不会落库。
      db.items[idx].interval = clampInterval(patch.interval, db.items[idx].interval)
      continue
    }
    db.items[idx][k] = patch[k]
  }
  if ([mon.host, mon.port, mon.type].some((value, i) => value !== previousTarget[i])) {
    const r = ensureRuntime(id)
    r.targetRevision++
    r.current = null
    r.streakFails = 0
    r.lastAttempt = 0
  }
  store.set('monitors', db)
  return db.items[idx]
}

// 一键把「所有」监测项的主显示指标统一为某一种
export function setAllMetric(metric) {
  if (!METRICS.includes(metric)) return 0
  const db = monitors()
  let changed = 0
  for (const m of db.items) {
    if ((m.metric || 'latency') !== metric) {
      m.metric = metric
      changed++
    }
  }
  if (changed) store.set('monitors', db)
  return changed
}

export function reorderMonitors(ids) {
  const db = monitors()
  const map = new Map(db.items.map((m) => [m.id, m]))
  const next = []
  for (const id of ids || []) {
    const m = map.get(id)
    if (m) {
      next.push(m)
      map.delete(id)
    }
  }
  for (const m of map.values()) next.push(m)
  db.items = next
  store.set('monitors', db)
  return db.items
}

export function removeMonitor(id) {
  const db = monitors()
  const before = db.items.length
  db.items = db.items.filter((m) => m.id !== id)
  // 没删到东西要如实返回，否则「清空历史」被 :id 路由抢走时前端毫不知情。
  if (db.items.length === before) return false
  store.set('monitors', db)
  requestedChecks.get(id)?.complete()
  requestedChecks.delete(id)
  runtime.delete(id)
  const h = store.get('history', { byId: {} })
  if (h.byId) delete h.byId[id]
  store.set('history', h)
  return true
}

export async function checkNow(id) {
  if (!monitors().items.some((m) => m.id === id)) return null
  await requestCheck(id)
  const mon = monitors().items.find((m) => m.id === id)
  return mon ? snapshotOne(mon) : null
}

export function snapshotOne(mon) {
  const r = ensureRuntime(mon.id)
  return {
    ...mon,
    status: r.current,
    checking: r.checking,
    stats: statsOf(r),
    history: r.history.slice(-Math.max(60, settingsNow().monitor.chartRange || 120))
  }
}

export function snapshot() {
  const items = monitors().items
  return {
    running,
    serverTime: Date.now(),
    items: items.map(snapshotOne)
  }
}

export function clearHistory(id) {
  if (id) {
    const r = runtime.get(id)
    if (r) {
      r.history = []
      r.totalChecks = 0
      r.totalOk = 0
      r.historyRevision++
    }
  } else {
    for (const r of runtime.values()) {
      r.history = []
      r.totalChecks = 0
      r.totalOk = 0
      r.historyRevision++
    }
  }
  persistHistory(true)
  return true
}

export { persistHistory }
