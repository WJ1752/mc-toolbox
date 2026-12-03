import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { PUBLIC_DIR, FEATURES_DIR, DATA_DIR, CONFIG_DIR, CLIENT_MODS_DIR, ROOT, safeJoin, getDirs } from './paths.js'
import { store } from './store.js'
import { deepMerge, upgradeClientModLibrary, DEFAULT_SETTINGS, DEFAULT_CLIENT_MODS } from './defaults.js'
import { scanFeatures, removeFeature } from './features.js'
import { pingServer } from './mc-ping.js'
import * as monitor from './monitor.js'
import { scanModsDir, listDir, moveModsToBackup, deleteMods, disableMods, enableMods, defaultBackupDir, guessModsDirs } from './mods.js'
import { startConvertJob, getConvertJob, cancelConvertJob, receiveUploadedPack, removeTempPack, protectModDependencies } from './pack-converter.js'
import { inspectPack, inspectMetadata } from './pack-preview.js'
import * as serverManager from './server-manager.js'
import { resolveServerJava, inspectServer } from './server-inspection.js'
import { resolveJava, requiredJava, discoverJavaRuntimes } from './server-launch.js'
import * as community from './community.js'
import { validateGameVersion } from './mc-versions.js'
import * as servercore from './servercore.js'
import * as saveeditor from './saveeditor.js'
import * as dirsMgmt from './dirs.js'
import * as region from './region.js'
import { setProxy } from './http.js'
import * as i18n from './i18n.js'
import * as javaRuntime from './java-runtime.js'
import { registerLauncherApi } from './launcher/api.js'
import { registerFriendsApi } from './friends/api.js'
import { AUTHOR, PRODUCT_VERSION } from './build-meta.js'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data)
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 20 * 1024 * 1024) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

const routes = []
const on = (method, pattern, handler) => routes.push({ method, pattern, handler })

// 启动器（MC launcher）路由：独立模块注册，避免把它和工具箱原有接口混在一起。
registerLauncherApi(on, { readBody })
registerFriendsApi(on, { readBody })

// 客户端心跳状态 —— server.js 用它判断「应用窗口是否还开着」。
// 为什么不用 Edge 子进程的 exit 事件：Edge/Chrome 多进程架构下，spawn 出来的
// msedge.exe 会把 URL 转交给已存在的主进程后立即自行退出（exit 0），
// 此时窗口其实还开着，若据此关服务就会「窗口在、后端死」，页面全部 failed to fetch。
export const clientHeartbeat = { last: 0, shutdown: false }

on('POST', '/api/heartbeat', async () => {
  clientHeartbeat.last = Date.now()
  // 刷新页面同样会触发 beforeunload → /api/shutdown；只要还有活着的页面在
  // 心跳，就撤销关机请求，否则 F5 一下后端就退出了。
  clientHeartbeat.shutdown = false
  return { ok: true }
})

// 前端 beforeunload 用 sendBeacon 调用（Content-Type 是 text/plain，readBody 会兜底为 {}）
on('POST', '/api/shutdown', async () => {
  clientHeartbeat.shutdown = true
  return { ok: true }
})

// ---------------- 整合包翻译（mc-i18n） ----------------
on('GET', '/api/i18n/status', async () => i18n.getStatus())
on('POST', '/api/i18n/start', async (req) => {
  const body = await readBody(req)
  return await i18n.start(body)
})
on('POST', '/api/i18n/stop', async () => await i18n.stop())

function match(pattern, url) {
  const p = pattern.split('/').filter(Boolean)
  const u = url.split('/').filter(Boolean)
  if (p.length !== u.length) return null
  const params = {}
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(u[i])
    else if (p[i] !== u[i]) return null
  }
  return params
}

// ---------------- 启动信息 ----------------
on('GET', '/api/bootstrap', async () => {
  const settings = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  const features = await scanFeatures()
  return { settings, features, version: PRODUCT_VERSION, author: AUTHOR }
})

// ---------------- 设置 ----------------
on('GET', '/api/settings', async () => deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS)))
on('PUT', '/api/settings', async (req) => {
  const body = await readBody(req)
  const current = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  const next = deepMerge(current, body)
  next.version = DEFAULT_SETTINGS.version
  await store.set('settings', next)
  if (body.community) community.configure(next.community)
  // 「启动后自动监测」在设置页是即时保存的开关；这里同步启停引擎，
  // 否则要重启整个工具箱才生效。
  if (!!next.monitor?.autoStart !== !!current.monitor?.autoStart) {
    try { monitor.setRunning(!!next.monitor?.autoStart) } catch {}
  }
  return next
})
on('POST', '/api/settings/reset', async () => {
  await store.set('settings', JSON.parse(JSON.stringify(DEFAULT_SETTINGS)))
  return store.get('settings')
})

// ---------------- 功能（磁贴） ----------------
on('GET', '/api/features', async () => ({ items: await scanFeatures() }))
on('POST', '/api/features/reload', async () => ({ items: await scanFeatures() }))
on('PUT', '/api/features/:id', async (req, params) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  s.features = s.features || {}
  s.features[params.id] = { ...(s.features[params.id] || {}), ...body }
  await store.set('settings', s)
  return { items: await scanFeatures() }
})
on('DELETE', '/api/features/:id', async (_req, params) => {
  const res = await removeFeature(params.id)
  return res.ok ? { items: await scanFeatures() } : res
})

// ---------------- 服务器探测 ----------------
on('POST', '/api/ping', async (req) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  if (!body.host) return { ok: false, error: '缺少主机地址' }
  const r = await pingServer({ ...body, settings: s.network })
  return r
})

// ---------------- 延迟监测 ----------------
on('GET', '/api/monitors', async () => monitor.snapshot())
on('POST', '/api/monitors', async (req) => {
  const body = await readBody(req)
  if (!body.host) return { error: '缺少主机地址' }
  return monitor.addMonitor(body)
})
on('POST', '/api/monitors/reorder', async (req) => {
  const body = await readBody(req)
  return { items: monitor.reorderMonitors(body.ids) }
})
// 一键把全部监测项的主显示指标统一为 latency | players | loss
on('POST', '/api/monitors/metric', async (req) => {
  const body = await readBody(req)
  if (!['latency', 'players', 'loss'].includes(body.metric)) return { error: '无效的指标：' + body.metric }
  return { ok: true, updated: monitor.setAllMetric(body.metric) }
})
on('PUT', '/api/monitors/:id', async (req, params) => {
  const body = await readBody(req)
  return monitor.updateMonitor(params.id, body)
})
on('DELETE', '/api/monitors/:id', async (_req, params) => ({ ok: monitor.removeMonitor(params.id) }))
on('POST', '/api/monitors/:id/check', async (_req, params) => ({ item: await monitor.checkNow(params.id) }))
on('POST', '/api/monitors/engine', async (req) => {
  const body = await readBody(req)
  return { running: monitor.setRunning(body.running !== false) }
})
on('DELETE', '/api/monitors/history', async (req, params, query) => {
  return { ok: monitor.clearHistory(query.id) }
})

// ---------------- 客户端转服务端 ----------------
on('GET', '/api/mods/client-list', async () => {
  const db = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  return { items: db.items }
})
on('POST', '/api/mods/client-list', async (req) => {
  const body = await readBody(req)
  if (!body.modid) return { error: '缺少 modid' }
  const db = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  const exists = db.items.find((x) => x.modid.toLowerCase() === String(body.modid).toLowerCase())
  if (exists) return { error: '该 modid 已存在', item: exists }
  const item = {
    id: 'u_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    modid: String(body.modid).trim(),
    name: body.name || body.modid,
    note: body.note || '',
    source: 'user',
    createdAt: Date.now()
  }
  db.items.push(item)
  await store.set('clientmods', db)
  return { item, items: db.items }
})
on('PUT', '/api/mods/client-list/:id', async (req, params) => {
  const body = await readBody(req)
  const db = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  const it = db.items.find((x) => x.id === params.id)
  if (!it) return { error: '记录不存在' }
  for (const k of ['modid', 'name', 'note']) if (body[k] !== undefined) it[k] = body[k]
  await store.set('clientmods', db)
  return { items: db.items }
})
on('DELETE', '/api/mods/client-list/:id', async (_req, params) => {
  const db = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  db.items = db.items.filter((x) => x.id !== params.id)
  await store.set('clientmods', db)
  return { items: db.items }
})
on('POST', '/api/mods/scan', async (req) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  const dir = body.dir || s.client2server.modsDir
  if (!dir) return { error: '未指定 mods 目录' }
  const items = await scanModsDir(dir, {
    recursive: s.client2server.scanSubdir,
    includeDisabled: s.client2server.includeDisabled
  })
  return { dir, items }
})
const applyingMods = new Set()
const modPathKey = (file) => process.platform === 'win32' ? file.toLowerCase() : file

on('POST', '/api/mods/apply', async (req) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  const files = Array.isArray(body.files) ? body.files : []
  if (!files.length) return { error: '没有选中任何文件' }
  // 客户端传的是绝对路径，必须以扫描目录为根做校验：否则任何本地页面都能
  // 用简单请求删改任意文件（服务只监听本机，挡不住浏览器里的跨站请求）。
  const scanRoot = path.resolve(String(body.dir || s.client2server.modsDir || ''))
  let safeFiles
  try {
    safeFiles = assertInsideRoot(scanRoot, files)
  } catch (e) {
    return { error: e.message }
  }
  const key = modPathKey(await fsp.realpath(scanRoot))
  if (applyingMods.has(key)) return { error: '此目录正在处理模组，请稍后重试' }
  applyingMods.add(key)
  try {
    if (body.mode === 'enable') return { mode: 'enable', ...await enableMods(safeFiles) }

    const items = await scanModsDir(scanRoot, { recursive: s.client2server.scanSubdir, includeDisabled: true })
    const selected = new Set(safeFiles.map(modPathKey))
    const candidates = new Set(items.filter(item => selected.has(modPathKey(item.path))).map(item => item.path))
    const { protectedBy } = protectModDependencies(items, candidates)
    const blocked = [...protectedBy].map(([file, dependents]) => ({ file, requiredBy: [...dependents] }))
    const protectedPaths = new Set(blocked.map(({ file }) => modPathKey(file)))
    const eligible = safeFiles.filter(file => !protectedPaths.has(modPathKey(file)))

    if (body.mode === 'delete') return { mode: 'delete', blocked, ...await deleteMods(eligible) }
    if (body.mode === 'disable') return { mode: 'disable', blocked, ...await disableMods(eligible) }

    // 备份目录只接受扫描目录内部的路径，避免把文件搬到任意位置。
    let backupDir = s.client2server.backupDir || defaultBackupDir(scanRoot)
    if (body.backupDir) {
      const candidate = path.resolve(String(body.backupDir))
      if (isInsideDir(scanRoot, candidate)) backupDir = candidate
    }
    const result = eligible.length ? await moveModsToBackup(eligible, backupDir) : { done: [], failed: [] }
    return { mode: 'backup', backupDir, blocked, ...result }
  } finally {
    applyingMods.delete(key)
  }
})

/** child 是否位于 parent 目录内部。 */
function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 校验每个路径都落在 root 之内（Windows 大小写不敏感）。 */
function assertInsideRoot(root, files) {
  const base = path.resolve(root)
  const out = []
  for (const file of files) {
    const target = path.resolve(String(file || ''))
    const rel = path.relative(base, target)
    const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    if (!inside || target.toLowerCase() === base.toLowerCase()) {
      throw new Error('文件不在扫描目录内，已拒绝操作：' + path.basename(String(file || '')))
    }
    out.push(target)
  }
  return out
}

function clientModIds() {
  const db = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  return (db.items || []).map((item) => item.modid).filter(Boolean)
}

on('POST', '/api/mods/convert', async (req) => {
  const body = await readBody(req)
  if (!body.source) return { error: '未指定客户端整合包或目录' }
  try {
    return startConvertJob({
      source: body.source,
      outputDir: body.outputDir,
      outputName: body.outputName,
      worldPreset: body.worldPreset || '',
      clientModIds: clientModIds(),
      curseForgeApiKey: store.get('settings', DEFAULT_SETTINGS).community?.cfApiKey || '',
      autoDetectEnv: body.autoDetectEnv !== undefined
        ? body.autoDetectEnv !== false
        : store.get('settings', DEFAULT_SETTINGS).client2server?.autoDetectEnv !== false,
      installServerCore: true,
      runtime: body.runtime || null,
      memory: body.memory || '4G',
      minMemory: body.minMemory || '1G',
      javaPath: body.javaPath || '',
      bundleJava: body.bundleJava === true
    })
  } catch (e) {
    return { error: e.message }
  }
})

on('POST', '/api/mods/inspect', async (req) => {
  const body = await readBody(req)
  return { runtime: body.records ? await inspectMetadata(body.records, body.summary) : await inspectPack(body.source) }
})
on('POST', '/api/mods/java', async (req) => {
  const body = await readBody(req)
  return { ...(await resolveJava(body.runtime, body.javaPath)), required: requiredJava(body.runtime) }
})
on('GET', '/api/java/list', async () => ({ items: await javaRuntime.listBundledJava() }))
on('GET', '/api/java/available', async () => ({ items: await discoverJavaRuntimes() }))
on('POST', '/api/java/download', async req => javaRuntime.startJavaDownload((await readBody(req)).major))
on('GET', '/api/java/download/:id', async (_req, p) => javaRuntime.getJavaJob(p.id) || { error: 'Java 下载任务不存在' })
on('POST', '/api/java/download/:id/cancel', async (_req, p) => ({ ok: javaRuntime.cancelJavaJob(p.id) }))
on('GET', '/api/mods/convert/jobs/:id', async (_req, params) => getConvertJob(params.id) || { error: '转换任务不存在' })
on('POST', '/api/mods/convert/jobs/:id/cancel', async (_req, params) => ({ ok: cancelConvertJob(params.id) }))

on('POST', '/api/mods/convert-upload', async (req, _params, query, res) => {
  let uploaded
  let job
  let disconnected = false
  res.once('close', () => {
    if (!res.writableFinished) {
      disconnected = true
      if (job) cancelConvertJob(job.id)
    }
  })
  try {
    const encodedName = String(req.headers['x-file-name'] || 'client-pack.zip')
    const name = decodeURIComponent(encodedName)
    uploaded = await receiveUploadedPack(req, name)
    if (disconnected) throw new Error('上传已中止')
    const ext = path.extname(name) || '.zip'
    const stem = path.basename(name, ext)
    job = startConvertJob({
      source: uploaded.file,
      outputDir: query.outputDir || '',
      outputName: query.outputName || `${stem}-server.zip`,
      worldPreset: query.worldPreset || '',
      clientModIds: clientModIds(),
      curseForgeApiKey: store.get('settings', DEFAULT_SETTINGS).community?.cfApiKey || '',
      autoDetectEnv: query.autoDetectEnv !== undefined
        ? query.autoDetectEnv !== 'false'
        : store.get('settings', DEFAULT_SETTINGS).client2server?.autoDetectEnv !== false,
      uploaded: true,
      installServerCore: true,
      runtime: { mc: query.mc || '', loader: query.loader || '', loaderVersion: query.loaderVersion || '' },
      memory: query.memory || '4G',
      minMemory: query.minMemory || '1G',
      javaPath: query.javaPath || '',
      bundleJava: query.bundleJava === 'true',
      cleanup: () => removeTempPack(uploaded.dir)
    })
    return job
  } catch (e) {
    if (uploaded) await removeTempPack(uploaded.dir)
    return { error: e.message }
  }
})

// ---------------- 独立开服管理磁贴 ----------------
on('POST', '/api/server-manager/inspect', async req => { const body = await readBody(req); return inspectServer(body.source, body.corePath) })
on('POST', '/api/server-manager/prepare', async req => serverManager.prepareServer(await readBody(req)))
on('GET', '/api/server-manager/prepare/:id', async (_req, p) => serverManager.getPreparation(p.id) || { error: '导入任务不存在' })
on('POST', '/api/server-manager/prepare/:id/cancel', async (_req, p) => ({ ok: serverManager.cancelPreparation(p.id) }))
on('POST', '/api/server-manager/upload', async (req, _p, query, res) => {
  let uploaded, job, disconnected = false
  res.once('close', () => { if (!res.writableFinished) { disconnected = true; if (job) serverManager.cancelPreparation(job.id) } })
  try {
    const name = decodeURIComponent(String(req.headers['x-file-name'] || 'server.zip'))
    uploaded = await receiveUploadedPack(req, name, { allowJar: true })
    if (disconnected) throw new Error('上传已中止')
    job = serverManager.prepareServer({ source: uploaded.file, destination: query.destination || '', name, uploaded: true, cleanup: () => removeTempPack(uploaded.dir) })
    return job
  } catch (e) { if (uploaded) await removeTempPack(uploaded.dir); return { error: e.message } }
})
on('POST', '/api/server-manager/java', async req => {
  const body = await readBody(req)
  return resolveServerJava(body.root, body.runtime, body.javaPath)
})
on('POST', '/api/server-manager/start', async req => serverManager.startServer(await readBody(req)))
on('GET', '/api/server-manager/sessions', async () => ({ items: serverManager.listServers() }))
on('GET', '/api/server-manager/sessions/:id', async (_req, p, q) => serverManager.getServer(p.id, q.after) || { error: '服务端会话不存在' })
on('POST', '/api/server-manager/sessions/:id/stop', async (req, p) => serverManager.stopServer(p.id, (await readBody(req)).force === true))
on('POST', '/api/server-manager/sessions/:id/command', async (req, p) => serverManager.sendServerCommand(p.id, (await readBody(req)).command))

// ---------------- 社区资源（Modrinth / CurseForge） ----------------
const cfKey = () => (deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS)).community || {}).cfApiKey || ''

on('GET', '/api/community/search', async (_req, _p, q) => {
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  // 版本校验：非法/未知版本（例如外部实例的目录名 M1182rebirth）不硬过滤，
  // 回退为全部版本并返回中文提示，避免用户看到「0 个结果」却不知道为什么。
  const check = await validateGameVersion(
    q.gameVersion === 'all' ? 'all' : (q.gameVersion || s.community.defaultGameVersion || '')
  )
  const args = {
    query: q.query || '',
    type: q.type || '',
    gameVersion: check.applied,
    loader: q.loader === 'none' ? '' : (q.loader || s.community.defaultLoader || ''),
    limit: Number(q.limit) || s.community.pageSize || 20,
    offset: Number(q.offset) || 0,
    sort: q.sort || 'relevance'
  }
  const result = q.source === 'curseforge'
    ? await community.curseforgeSearch({ ...args, key: cfKey() })
    : await community.modrinthSearch(args)
  return {
    ...result,
    gameVersionRequested: check.requested,
    gameVersionApplied: check.applied,
    gameVersionNotice: check.notice
  }
})

on('GET', '/api/community/project', async (_req, _p, q) => {
  if (!q.id) return { error: '缺少项目 ID' }
  return q.source === 'curseforge' ? community.curseforgeProject(q.id, cfKey()) : community.modrinthProject(q.id)
})

on('GET', '/api/community/versions', async (_req, _p, q) => {
  if (!q.id) return { error: '缺少项目 ID' }
  const check = await validateGameVersion(q.gameVersion === 'all' ? 'all' : (q.gameVersion || ''))
  const opt = {
    gameVersion: check.applied,
    loader: q.loader === 'none' ? '' : (q.loader || '')
  }
  const items = q.source === 'curseforge'
    ? await community.curseforgeVersions(q.id, { ...opt, key: cfKey() })
    : await community.modrinthVersions(q.id, opt)
  // withMeta=1 返回对象；不传时保持旧版裸数组响应，兼容已有调用方。
  if (q.withMeta === '1' || q.withMeta === 'true') {
    return {
      items,
      gameVersionRequested: check.requested,
      gameVersionApplied: check.applied,
      gameVersionNotice: check.notice,
      notice: check.notice
    }
  }
  return items
})

on('POST', '/api/community/download', async (req) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  community.configure(s.community)
  return community.startDownload({
    url: body.url,
    filename: body.filename,
    dir: body.dir,
    title: body.title,
    meta: body.meta || {},
    preserveName: body.preserveName === true,
    exactDir: body.exactDir === true
  })
})

on('POST', '/api/community/preview-name', async (req) => {
  const body = await readBody(req)
  return { filename: community.applyNameRule(body.rule, { ...(body.meta || {}), filename: body.filename || 'download.jar' }) }
})

on('GET', '/api/community/jobs', async () => {
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  community.configure(s.community)
  return {
    items: community.listJobs(),
    maxConcurrent: s.community.maxConcurrent,
    speedLimit: s.community.speedLimit,
    threads: s.community.threads
  }
})
on('POST', '/api/community/jobs/cancel', async (req) => {
  const body = await readBody(req)
  return { ok: community.cancelJob(body.id) }
})
on('POST', '/api/community/jobs/retry', async (req) => {
  const { id } = await readBody(req)
  return community.retryJob(id)
})
on('DELETE', '/api/community/jobs', async (_req, _p, q) => {
  const scope = String((q && q.scope) || '')
  return { ok: community.clearJobs(scope || undefined) }
})
on('POST', '/api/community/jobs/clear-finished', async (req) => {
  const { scope } = await readBody(req)
  if (scope !== undefined && scope !== 'community') return { error: '不支持的任务范围' }
  return { ok: true, removed: community.clearFinishedJobs(scope) }
})

// ---------------- 服务端核心下载 ----------------
on('GET', '/api/servercore/loaders', async () => ({ items: servercore.LOADERS }))

on('GET', '/api/servercore/gameversions', async () => {
  try {
    return { items: await servercore.listGameVersions() }
  } catch (e) {
    return { error: '获取版本列表失败：' + e.message, items: [] }
  }
})

on('GET', '/api/servercore/loaderversions', async (_req, _p, q) => {
  try {
    return { items: await servercore.listLoaderVersions(q.loader, q.mc) }
  } catch (e) {
    return { error: e.message, items: [] }
  }
})

on('POST', '/api/servercore/download', async (req) => {
  const body = await readBody(req)
  const s = deepMerge(DEFAULT_SETTINGS, store.get('settings', DEFAULT_SETTINGS))
  const info = await servercore.resolveDownload(body)
  community.configure(s.community)
  const java = info.postCommand ? await resolveJava(body, body.javaPath || '') : null
  const startScript = { runtime: { mc: body.mc, loader: body.loader, loaderVersion: body.loaderVersion }, info, javaPath: java?.path || body.javaPath || '', mem: s.servercore?.memory || '2G' }
  const job = await community.startDownload({
    url: info.url,
    mirrors: info.mirrors,
    filename: info.filename,
    dir: body.dir || s.community.downloadDir,
    title: `${body.loader} ${body.mc}`,
    postCommand: info.postCommand ? [java.path, ...info.postCommand.slice(1)] : undefined,
    startScript,
    extraFiles: info.extraFiles,
    preserveName: true,
    meta: {
      project: body.loader,
      version: body.loaderVersion || body.mc,
      loader: body.loader,
      gameversion: body.mc,
      type: 'servercore',
      source: 'servercore'
    }
  })
  return { ...job, note: info.note }
})

// ---------------- 存档编辑器 ----------------
on('GET', '/api/saveeditor/presets', async () => ({ items: saveeditor.findMcDirs() }))

on('GET', '/api/saveeditor/worlds', async (_req, _p, q) => {
  try {
    return await saveeditor.listWorlds(q.mcDir)
  } catch (e) {
    return { error: e.message, worlds: [] }
  }
})

on('GET', '/api/saveeditor/world', async (_req, _p, q) => {
  try {
    if (!q.world) return { error: '缺少世界路径' }
    return await saveeditor.readWorld(q.world)
  } catch (e) {
    return { error: e.message }
  }
})

on('GET', '/api/saveeditor/player', async (_req, _p, q) => {
  try {
    if (!q.world || !q.player) return { error: '缺少世界路径或玩家' }
    return await saveeditor.readPlayer(q.world, q.player)
  } catch (e) {
    return { error: e.message }
  }
})

on('POST', '/api/saveeditor/level', async (req) => {
  const body = await readBody(req)
  if (!body.world) return { error: '缺少世界路径' }
  try {
    return await saveeditor.writeLevel(body.world, body.edits || {})
  } catch (e) {
    return { error: e.message }
  }
})

on('POST', '/api/saveeditor/player', async (req) => {
  const body = await readBody(req)
  if (!body.world || !body.player) return { error: '缺少世界路径或玩家' }
  try {
    return await saveeditor.writePlayer(body.world, body.player, body.edits || {})
  } catch (e) {
    return { error: e.message }
  }
})

// ---------------- 存储目录（查看 / 迁移 / 恢复默认） ----------------
on('GET', '/api/dirs', async () => dirsMgmt.listDirs())

on('POST', '/api/dirs/change', async (req) => {
  const body = await readBody(req)
  if (!body.target) return { error: '缺少目标目录' }
  return dirsMgmt.changeDir(String(body.which || ''), body.target)
})

on('POST', '/api/dirs/reset', async (req) => {
  const body = await readBody(req)
  return dirsMgmt.resetDir(String(body.which || ''))
})

// 一键把三类目录迁移到同一个文件夹（<target>\config|client-mods|data）
on('POST', '/api/dirs/root', async (req) => {
  const body = await readBody(req)
  if (!body.target) return { error: '缺少目标文件夹' }
  return dirsMgmt.changeRoot(body.target)
})

// ---------------- 区块编辑（区域文件 / 图形化俯视） ----------------
on('GET', '/api/saveeditor/regions', async (_req, _p, q) => {
  try {
    if (!q.world) return { error: '缺少世界路径' }
    return await region.listRegions(q.world)
  } catch (e) { return { error: e.message } }
})

on('GET', '/api/saveeditor/region', async (_req, _p, q) => {
  try {
    if (!q.world || !q.file) return { error: '缺少世界路径或区域文件' }
    return region.regionBitmap(q.world, q.file)
  } catch (e) { return { error: e.message } }
})

on('GET', '/api/saveeditor/chunk', async (_req, _p, q) => {
  try {
    if (!q.world || !q.file || q.cx === undefined || q.cz === undefined) return { error: '缺少参数' }
    return region.readChunkDetail(q.world, q.file, Number(q.cx), Number(q.cz))
  } catch (e) { return { error: e.message } }
})

on('POST', '/api/saveeditor/chunk/replace', async (req) => {
  const body = await readBody(req)
  if (!body.world || !body.file || !body.from || !body.to) return { error: '缺少参数（world/file/from/to）' }
  try {
    return region.replaceInChunk(body.world, body.file, Number(body.cx), Number(body.cz), String(body.from), String(body.to), { backup: body.noBackup !== true })
  } catch (e) { return { error: e.message } }
})

// 按世界坐标操作
on('POST', '/api/saveeditor/block', async (req) => {
  const body = await readBody(req)
  for (const k of ['world', 'x', 'y', 'z']) if (body[k] === undefined) return { error: '缺少参数 ' + k }
  try {
    return region.getBlockAt(body.world, Number(body.x), Number(body.y), Number(body.z))
  } catch (e) { return { error: e.message } }
})

on('POST', '/api/saveeditor/block/set', async (req) => {
  const body = await readBody(req)
  if (!body.to) return { error: '缺少目标方块 to' }
  try {
    return region.setBlockAt(body.world, Number(body.x), Number(body.y), Number(body.z), String(body.to).trim())
  } catch (e) { return { error: e.message } }
})

on('POST', '/api/saveeditor/box/plan', async (req) => {
  const body = await readBody(req)
  if (!body.box) return { error: '缺少 box' }
  try {
    return region.planBox(body.world, body.box)
  } catch (e) { return { error: e.message } }
})

on('POST', '/api/saveeditor/box/apply', async (req) => {
  const body = await readBody(req)
  if (!body.world || !body.file || body.cx === undefined || body.cz === undefined || !body.box || !body.to) {
    return { error: '缺少参数（world/file/cx/cz/box/to）' }
  }
  try {
    return region.replaceBoxInChunk(body.world, body.file, Number(body.cx), Number(body.cz), body.box, body.from || '', String(body.to).trim(), { backup: body.noBackup !== true })
  } catch (e) { return { error: e.message } }
})

// ---------------- 文件系统 ----------------
on('POST', '/api/fs/open', async (req) => {
  const body = await readBody(req)
  const target = body.path
  if (!target || !fs.existsSync(target)) return { error: '路径不存在' }
  // 是文件就选中它，目录则直接打开；统一走 openInFileManager（含置前与回退）
  const isFile = fs.statSync(target).isFile()
  const r = await openInFileManager(isFile ? path.dirname(target) : target, { selectFile: isFile ? target : '' })
  return r.ok ? { ok: true } : { error: r.error }
})
on('GET', '/api/fs/list', async (_req, _params, query) => {
  try {
    const exts = String(query.exts || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
    const data = await listDir(query.path, exts.length ? exts : null)
    return { ...data, presets: guessModsDirs() }
  } catch (e) {
    return { error: e.message }
  }
})

// 运行一个启动脚本（.bat/.cmd/.sh），用于「绑定启动脚本」功能：
// 在新控制台窗口里运行，不依赖本工具箱的存活；只做「已拉起」确认。
on('POST', '/api/scripts/run', async (req) => {
  const { spawn } = await import('node:child_process')
  const body = await readBody(req)
  const target = String(body.path || '').trim()
  if (!target) return { error: '缺少脚本路径' }
  if (!fs.existsSync(target)) return { error: '脚本不存在：' + target }
  if (!fs.statSync(target).isFile()) return { error: '不是文件：' + target }
  const lower = target.toLowerCase()
  const isBat = /\.(bat|cmd)$/.test(lower)
  const isSh = /\.sh$/.test(lower)
  if (!isBat && !isSh) return { error: '仅支持 .bat / .cmd / .sh 脚本' }
  const dir = path.dirname(target)
  try {
    if (process.platform === 'win32') {
      if (isBat) {
        // Start-Process：ShellExecute 方式，脚本在自己独立控制台窗口运行、与本进程解耦
        const esc = (s) => String(s).replace(/'/g, "''")
        const ps = `Start-Process -FilePath '${esc(target)}' -WorkingDirectory '${esc(dir)}'`
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
          windowsHide: true,
          stdio: 'ignore'
        })
        child.unref()
        return { ok: true, method: 'Start-Process', pid: child.pid }
      }
      // .sh：找 Git Bash / WSL bash
      const candidates = [
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
        process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : '',
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')
      ].filter(Boolean)
      let bash = candidates.find((p) => fs.existsSync(p))
      if (!bash) return { error: '未找到 Git Bash，无法运行 .sh 脚本' }
      const child = spawn(bash, [target], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false })
      child.unref()
      return { ok: true, method: 'bash', pid: child.pid }
    }
    const child = spawn('sh', [target], { cwd: dir, detached: true, stdio: 'ignore' })
    child.unref()
    return { ok: true, method: 'sh', pid: child.pid }
  } catch (e) {
    return { error: '启动失败：' + e.message }
  }
})
// Windows 下解析桌面/下载/文档的「真实」路径（注册表 Known Folder，可能被重定向到非 C 盘），带缓存
let winSpecialCache = null
async function getWinSpecialDirs() {
  if (winSpecialCache) return winSpecialCache
  if (process.platform !== 'win32') return {}
  const { execFile } = await import('node:child_process')
  const ps = [
    "$desktop=[Environment]::GetFolderPath('Desktop')",
    "$docs=[Environment]::GetFolderPath('MyDocuments')",
    "$dl=(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders' -Name '{374DE290-123F-4565-9164-39C4925E467B}' -ErrorAction SilentlyContinue).'{374DE290-123F-4565-9164-39C4925E467B}'",
    "[ordered]@{Desktop=$desktop;Downloads=$dl;Documents=$docs}|ConvertTo-Json -Compress"
  ].join(';')
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, (err, out) => (err ? reject(err) : resolve(out)))
    })
    const obj = JSON.parse(String(stdout).trim())
    const expand = (p) => String(p || '').replace(/%([^%]+)%/g, (_, n) => process.env[n] || '')
    winSpecialCache = { Desktop: expand(obj.Desktop), Downloads: expand(obj.Downloads), Documents: expand(obj.Documents) }
  } catch {
    winSpecialCache = {}
  }
  return winSpecialCache
}

on('GET', '/api/fs/roots', async () => {
  const roots = []
  if (process.platform === 'win32') {
    // 扫描 A:–Z: 盘符
    for (let c = 65; c <= 90; c++) {
      const letter = String.fromCharCode(c)
      const p = letter + ':\\'
      if (fs.existsSync(p)) roots.push({ name: letter, path: p, kind: 'drive' })
    }
  } else {
    roots.push({ name: '/', path: '/', kind: 'drive' })
  }
  // 桌面 / 下载 / 文档：优先用系统真实路径（可能被重定向到 D 盘等），回退到 home 拼路径
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const specialDirs = await getWinSpecialDirs()
  const specials = []
  const list = [
    { name: '桌面', key: 'Desktop', icon: '🖥' },
    { name: '下载', key: 'Downloads', icon: '⬇' },
    { name: '文档', key: 'Documents', icon: '📄' }
  ]
  for (const it of list) {
    const p = specialDirs[it.key] || path.join(home, it.key)
    if (p && fs.existsSync(p)) specials.push({ name: it.name, path: p, kind: 'special', icon: it.icon })
  }
  return {
    home,
    cwd: process.cwd(),
    presets: guessModsDirs(),
    specials,
    roots
  }
})
on('POST', '/api/fs/mkdir', async (req) => {
  const body = await readBody(req)
  const target = (body.path || '').trim()
  if (!target) return { error: '缺少路径' }
  // 简单的合法性校验：不允许通配符和换行
  if (/[\r\n\t*?"<>|]/.test(target)) return { error: '路径含非法字符' }
  try {
    await fsp.mkdir(target, { recursive: false })
    return { ok: true, path: target }
  } catch (e) {
    return { error: '创建失败：' + e.message }
  }
})

// ---------------- 数据导入导出 ----------------
on('GET', '/api/data/export', async () => {
  const settings = store.get('settings', DEFAULT_SETTINGS)
  const clientmods = upgradeClientModLibrary(store.get('clientmods', { items: DEFAULT_CLIENT_MODS }))
  const monitors = store.get('monitors', { items: [] })
  return { type: 'mc-toolbox-backup', version: 1, exportedAt: Date.now(), settings, clientmods, monitors }
})
on('POST', '/api/data/import', async (req) => {
  const body = await readBody(req)
  if (body.settings && typeof body.settings === 'object') {
    await store.set('settings', deepMerge(DEFAULT_SETTINGS, body.settings))
  }
  if (body.clientmods && typeof body.clientmods === 'object' && Array.isArray(body.clientmods.items)) {
    await store.set('clientmods', body.clientmods)
  }
  if (body.monitors) {
    // 备份文件可能被手改坏：只接收结构正确的监测项，否则 tick() 会抛未捕获异常。
    const items = Array.isArray(body.monitors?.items) ? body.monitors.items : []
    const safe = items.filter((m) => m && typeof m === 'object'
      && typeof m.id === 'string' && m.id.trim()
      && typeof m.url === 'string' && m.url.trim())
    await store.set('monitors', { items: safe })
  }
  return { ok: true }
})

// ---------------- 系统 ----------------
on('GET', '/api/system/info', async () => ({
  author: AUTHOR,
  version: PRODUCT_VERSION,
  node: process.version,
  platform: process.platform,
  root: ROOT,
  dataDir: DATA_DIR,
  configDir: CONFIG_DIR,
  clientModsDir: CLIENT_MODS_DIR,
  featuresDir: FEATURES_DIR,
  uptime: process.uptime()
}))

// 把资源管理器窗口置前（AppActivate 尝试多个候选标题）
async function activateWindowByTitle(titles) {
  if (process.platform !== 'win32') return
  const { spawn: cpSpawn } = await import('node:child_process')
  const esc = (s) => String(s).replace(/'/g, "''")
  const script = `$ws = New-Object -ComObject WScript.Shell; foreach ($t in @(${titles.map((t) => `'${esc(t)}'`).join(',')})) { if ($ws.AppActivate($t)) { break } }`
  await new Promise((resolve) => {
    try {
      const p = cpSpawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' })
      p.on('exit', resolve); p.on('error', resolve)
      setTimeout(resolve, 5000)
    } catch { resolve() }
  })
}

// 在文件管理器里打开目录（Windows：explorer；macOS：open；Linux：xdg-open）
//
// 说明：从 GUI 子系统进程直接 spawn explorer 有时会静默失败（窗口不弹出），
// 因此这里做了「主方案 + 回退方案」；打开成功后再尝试把窗口置前，
// 避免窗口被 Edge 应用窗口挡住，看起来像「没打开」。
// 返回 { ok, method, error, attempts, file }。
async function openInFileManager(target, { selectFile = '' } = {}) {
  const { spawnSync: cpSpawnSync } = await import('node:child_process')
  const attempts = []
  let ok = false
  let method = ''
  let lastError = ''

  // 只关心「进程能不能起来」，不关心退出码：
  // explorer.exe 把请求转交给已有资源管理器进程后会立刻退出，退出码并不表示成功与否，
  // 用退出码判定会导致误判失败、进而重复用备用方案打开第二个窗口。
  const run = (cmd, args, opts = {}) => {
    try {
      const r = cpSpawnSync(cmd, args, {
        timeout: 6000,
        windowsHide: false,
        stdio: 'ignore',
        ...opts
      })
      attempts.push(r.error ? `${cmd}:error(${r.error.message})` : `${cmd}:${r.status}`)
      if (r.error) { lastError = r.error.message; return false }
      return true
    } catch (e) { lastError = e.message; attempts.push(`${cmd}:throw(${e.message})`); return false }
  }

  const openTarget = selectFile ? path.dirname(selectFile) : target
  if (process.platform === 'win32') {
    // 方案 1：有文件用 /select 直接选中；否则打开目录
    if (selectFile) ok = run('explorer', ['/select,', selectFile])
    else ok = run('explorer', [openTarget])
    if (ok) method = selectFile ? 'explorer /select' : 'explorer'
    // 方案 2：PowerShell Start-Process。
    // 不在这里用 `cmd /c start`：它会重新解析命令行，路径里的 & | > 会被当成
    // 命令分隔符执行（例如文件夹名含 & 时可注入任意命令）。
    if (!ok) {
      const t = openTarget.replace(/'/g, "''")
      ok = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${t}'`], { windowsHide: true })
      if (ok) method = 'powershell Start-Process'
    }
  } else if (process.platform === 'darwin') {
    ok = run('open', [openTarget])
    if (ok) method = 'open'
  } else {
    ok = run('xdg-open', [openTarget])
    if (ok) method = 'xdg-open'
  }

  // 置前：等窗口创建后，用目录名（窗口标题）AppActivate
  if (ok) {
    const dirName = path.basename(openTarget)
    await new Promise((r) => setTimeout(r, 350))
    await activateWindowByTitle([dirName, '文件资源管理器', 'File Explorer', 'Windows 资源管理器', 'Windows Explorer'])
  }

  return {
    ok,
    method: ok ? method : '',
    file: selectFile || '',
    error: ok ? '' : `打开失败：${lastError || '文件管理器启动失败'}（路径：${selectFile || openTarget}）`,
    attempts
  }
}

on('POST', '/api/system/open-path', async (req) => {
  const body = await readBody(req)
  const which = String(body.which || '')
  let target = ''
  if (which === 'clientModsDir') target = CLIENT_MODS_DIR
  else if (which === 'configDir') target = CONFIG_DIR
  else if (which === 'dataDir') target = DATA_DIR
  else return { error: '未知目录：' + which }

  try { fs.mkdirSync(target, { recursive: true }) } catch (e) {
    return { error: '目录创建失败：' + e.message, target }
  }

  // 可选：直接选中某个文件（例如 clientmods.json）
  let selectFile = ''
  if (body.file) {
    const p = safeJoin(target, String(body.file))
    if (p && fs.existsSync(p)) selectFile = p
  }
  // clientmods 目录：确保库文件已生成，否则打开空目录会让人以为功能坏了
  if (which === 'clientModsDir' && !selectFile) {
    try {
      store.get('clientmods', DEFAULT_CLIENT_MODS)
      const f = path.join(target, 'clientmods.json')
      if (fs.existsSync(f)) selectFile = f
    } catch {}
  }

  const r = await openInFileManager(target, { selectFile })
  return { target, ...r }
})

// ---------------- 静态资源 ----------------
async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath).replace(/^\/+/, '')
  if (!rel) rel = 'index.html'
  const full = safeJoin(PUBLIC_DIR, rel)
  if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    // SPA 回退
    const idx = path.join(PUBLIC_DIR, 'index.html')
    if (fs.existsSync(idx)) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] })
      res.end(await fsp.readFile(idx))
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('404 Not Found')
    return
  }
  const ext = path.extname(full).toLowerCase()
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  })
  res.end(await fsp.readFile(full))
}

export async function requestHandler(req, res) {
  // 服务只监听回环地址。核对实际端口与 Host，防止外部域名重绑定到本机。
  const port = req.socket.localPort
  const host = (req.headers.host || '').toLowerCase()
  const localHost = ['127.0.0.1', 'localhost'].some(name =>
    host === name + ':' + port || (port === 80 && host === name))
  if (!localHost) return sendJson(res, 403, { error: '仅允许通过本机地址访问启动器' })

  const url = new URL(req.url, 'http://localhost')
  const pathname = url.pathname
  const query = Object.fromEntries(url.searchParams.entries())

  if (pathname.startsWith('/api/')) {
    const { origin, 'sec-fetch-site': site } = req.headers
    const localOrigin = 'http://' + (port === 80 ? host.split(':')[0] : host)
    if ((origin !== undefined && origin !== localOrigin) || site === 'cross-site' || site === 'same-site') {
      return sendJson(res, 403, { error: '启动器接口仅接受同源请求' })
    }
    try {
      // 每次 API 请求前同步代理配置（供下载引擎/服务端核心的 httpFetch 使用）
      setProxy((store.get('settings', DEFAULT_SETTINGS).network || {}).proxy || '')
      // 静态路由优先：否则 /api/monitors/history 会被先注册的
      // /api/monitors/:id 当成 id="history" 抢走，接口静默失效。
      let hit = null
      let hitParams = null
      for (const r of routes) {
        if (r.method !== req.method) continue
        if (r.pattern === pathname) { hit = r; hitParams = {}; break }
      }
      if (!hit) {
        for (const r of routes) {
          if (r.method !== req.method) continue
          const params = match(r.pattern, pathname)
          if (!params) continue
          hit = r
          hitParams = params
          break
        }
      }
      if (hit) {
        const data = await hit.handler(req, hitParams, query, res)
        // File/stream handlers write the response themselves.
        if (res.writableEnded) return
        sendJson(res, 200, data)
        return
      }
      sendJson(res, 404, { error: '接口不存在: ' + pathname })
    } catch (e) {
      // 结构化错误：前端 core/api.js 会把 code/detail/missing/paths/actions
      // 附加到 Error 上，用于启动失败面板的「详细原因 / 缺失文件 / 操作按钮」。
      sendJson(res, 500, {
        error: e.message,
        code: e.code || '',
        detail: e.detail || '',
        missing: Array.isArray(e.missing) ? e.missing : [],
        missingCount: Number(e.missingCount) || 0,
        paths: e.paths || null,
        actions: Array.isArray(e.actions) ? e.actions : [],
        crash: e.crash || null
      })
    }
    return
  }

  try {
    await serveStatic(req, res, pathname)
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('500 ' + e.message)
  }
}
