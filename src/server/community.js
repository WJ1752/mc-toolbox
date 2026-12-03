import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { httpFetch } from './http.js'
import { launchFileContents } from './server-launch.js'

const UA = 'mc-toolbox/1.0 (local toolbox)'
const MODRINTH = 'https://api.modrinth.com/v2'
const CURSEFORGE = 'https://api.curseforge.com/v1'

const CF_CLASS_FALLBACK = { mod: 6, modpack: 4471, resourcepack: 12, world: 17 }
const CF_LOADER_FALLBACK = { forge: 1, fabric: 4, quilt: 5, neoforge: 6, liteloader: 3, cauldron: 2 }

let cfClassCache = null
let cfg = { maxConcurrent: 3, threads: 4, speedLimit: 0, nameRule: '{project}-{version}{ext}', subdirByType: false, downloadDir: '' }

/** 由 api.js 在每次请求前同步设置下载相关配置 */
export function configure(next = {}) {
  cfg = { ...cfg, ...next }
  pump()
}

async function getJSON(url, headers = {}) {
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000) })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`)
  }
  return res.json()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------- 全局限速（令牌桶，所有任务共享） ----------------
const limiter = {
  tokens: 0,
  last: Date.now(),
  async take(n) {
    const limit = Number(cfg.speedLimit) || 0 // KB/s
    if (limit <= 0) return
    const bytesPerSec = limit * 1024
    // 单次读取可能比每秒配额还大（限速很低时几乎必然如此）：只按配额等待，
    // 否则令牌永远攒不到 n，整个下载队列会永久卡死。
    const need = Math.min(n, bytesPerSec)
    for (;;) {
      const now = Date.now()
      this.tokens = Math.min(bytesPerSec, this.tokens + ((now - this.last) / 1000) * bytesPerSec)
      this.last = now
      if (this.tokens >= need) {
        this.tokens -= need
        return
      }
      const wait = ((need - this.tokens) / bytesPerSec) * 1000
      await sleep(Math.min(200, Math.max(5, wait)))
    }
  }
}

// ---------------- Modrinth ----------------
const MR_TYPE = { mod: 'mod', modpack: 'modpack', datapack: 'datapack', resourcepack: 'resourcepack', shader: 'shader' }

// Modrinth index 合法值（与统一排序项一致）
const MR_INDEX = new Set(['relevance', 'downloads', 'follows', 'newest', 'updated'])

export async function modrinthSearch({ query = '', type, gameVersion, loader, limit = 20, offset = 0, sort = 'relevance' }) {
  const facets = []
  if (type && MR_TYPE[type]) facets.push([`project_type:${MR_TYPE[type]}`])
  if (gameVersion) facets.push([`versions:${gameVersion}`])
  if (loader) facets.push([`categories:${loader}`])
  const params = new URLSearchParams({ query: query || '', limit: String(limit), offset: String(offset), index: MR_INDEX.has(sort) ? sort : 'relevance' })
  if (facets.length) params.set('facets', JSON.stringify(facets))
  const j = await getJSON(`${MODRINTH}/search?${params}`)
  return {
    source: 'modrinth',
    total: j.total_hits ?? j.hits?.length ?? 0,
    offset: j.offset ?? offset,
    items: (j.hits || []).map(normalizeModrinthHit)
  }
}

function normalizeModrinthHit(h) {
  const categories = Array.isArray(h.categories) ? h.categories : []
  return {
    source: 'modrinth',
    id: h.project_id || h.slug,
    slug: h.slug,
    type: h.project_type,
    title: h.title,
    author: h.author,
    summary: h.description,
    icon: h.icon_url || null,
    downloads: h.downloads ?? 0,
    follows: h.follows ?? 0,
    updated: h.date_modified || h.date_created,
    categories,
    gameVersions: Array.isArray(h.versions) ? h.versions : [],
    loaders: categories.filter((c) => ['fabric', 'forge', 'neoforge', 'quilt'].includes(String(c).toLowerCase())),
    url: `https://modrinth.com/${h.project_type}/${h.slug}`
  }
}

export async function modrinthProject(id) {
  const p = await getJSON(`${MODRINTH}/project/${encodeURIComponent(id)}`)
  return {
    source: 'modrinth',
    id: p.id,
    slug: p.slug,
    type: p.project_type,
    title: p.title,
    author: p.author || null,
    summary: p.description,
    body: p.body || '',
    icon: p.icon_url || null,
    downloads: p.downloads ?? 0,
    follows: p.followers ?? 0,
    updated: p.updated,
    categories: p.categories || [],
    loaders: p.loaders || [],
    gameVersions: p.game_versions || [],
    license: p.license ? `${p.license.name || p.license.id}` : null,
    links: { site: p.source_url || null, wiki: p.wiki_url || null, issues: p.issues_url || null, discord: p.discord_url || null },
    url: `https://modrinth.com/${p.project_type}/${p.slug}`,
    gallery: p.gallery || []
  }
}

export async function modrinthVersions(id, { loader, gameVersion } = {}) {
  const params = new URLSearchParams()
  if (loader) params.set('loaders', JSON.stringify([loader]))
  if (gameVersion) params.set('game_versions', JSON.stringify([gameVersion]))
  const list = await getJSON(`${MODRINTH}/project/${encodeURIComponent(id)}/version?${params}`)
  return (list || []).map((v) => ({
    id: v.id,
    name: v.name || v.version_number,
    number: v.version_number,
    type: v.version_type,
    date: v.date_published,
    downloads: v.downloads,
    gameVersions: v.game_versions || [],
    loaders: v.loaders || [],
    changelog: v.changelog || '',
    files: (v.files || []).map((f) => ({ name: f.filename, url: f.url, size: f.size || 0, primary: !!f.primary }))
  }))
}

// ---------------- CurseForge ----------------
async function cfClassIds(key) {
  if (cfClassCache) return cfClassCache
  const map = { ...CF_CLASS_FALLBACK }
  try {
    const j = await getJSON(`${CURSEFORGE}/categories?gameId=432`, { 'x-api-key': key })
    for (const c of j.data || []) {
      if (!c.isClass) continue
      const n = String(c.name || '').toLowerCase()
      if (n.includes('modpack')) map.modpack = c.id
      else if (n.includes('shader')) map.shader = c.id
      else if (n.includes('data pack') || n.includes('datapack')) map.datapack = c.id
      else if (n.includes('resource pack')) map.resourcepack = c.id
      else if (n === 'mods') map.mod = c.id
      else if (n.includes('world')) map.world = c.id
    }
    cfClassCache = map
  } catch {
    /* 用内置值兜底 */
  }
  return map
}

// CurseForge 排序映射（sortField：1=Featured 2=Popularity 3=LastUpdated 4=Name 6=TotalDownloads；
// sortOrder 只接受 asc / desc，旧文档里的 1/2 数字已被 API 拒绝为 HTTP 400）
// 统一排序项：relevance 相关性 / downloads 下载量 / follows 点赞 / updated 最近更新 / newest 最新发布
const CF_SORT = {
  relevance: { sortField: '1' },              // Featured ≈ 默认相关
  downloads: { sortField: '6', sortOrder: 'desc' }, // TotalDownloads 降序
  follows:   { sortField: '2', sortOrder: 'desc' }, // Popularity 降序（近似点赞）
  updated:   { sortField: '3', sortOrder: 'desc' }, // LastUpdated 降序
  newest:    { sortField: '3', sortOrder: 'desc' }  // CF 无发布时间排序，用最近更新近似
}

/** 统一排序项 → CurseForge 查询参数；未知值回落到相关性。 */
export function curseforgeSort(sort) {
  return CF_SORT[sort] || CF_SORT.relevance
}

export async function curseforgeSearch({ query = '', type, gameVersion, loader, limit = 20, offset = 0, key, sort = 'relevance' }) {
  if (!key) throw new Error('未配置 CurseForge API Key（设置 → 社区资源 → CurseForge API Key）')
  const classIds = await cfClassIds(key)
  const classId = type ? classIds[type] : undefined
  if (type && !classId) throw new Error('当前 Key 无法解析该类型在 CurseForge 的分类，可切换到 Modrinth 或选择「全部」')
  const cfSort = curseforgeSort(sort)
  const params = new URLSearchParams({
    gameId: '432',
    searchFilter: query || '',
    index: String(offset),
    pageSize: String(limit),
    sortField: cfSort.sortField
  })
  if (cfSort.sortOrder) params.set('sortOrder', cfSort.sortOrder)
  if (classId) params.set('classId', String(classId))
  if (gameVersion) params.set('gameVersion', gameVersion)
  if (loader && CF_LOADER_FALLBACK[loader]) params.set('modLoaderType', String(CF_LOADER_FALLBACK[loader]))
  const j = await getJSON(`${CURSEFORGE}/mods/search?${params}`, { 'x-api-key': key })
  return {
    source: 'curseforge',
    total: j.pagination?.totalCount ?? (j.data || []).length,
    offset: Number(j.pagination?.index ?? offset),
    items: (j.data || []).map(normalizeCfHit)
  }
}

const CF_MOD_LOADER_NAMES = { 1: 'forge', 2: 'cauldron', 3: 'liteloader', 4: 'fabric', 5: 'quilt', 6: 'neoforge' }
const CF_LOADER_NAMES = new Set(['forge', 'fabric', 'quilt', 'neoforge', 'liteloader', 'cauldron'])

function cfLoaderName(value) {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (!text) return ''
    if (/^\d+$/.test(text)) return CF_MOD_LOADER_NAMES[Number(text)] || ''
    return CF_LOADER_NAMES.has(text) ? text : ''
  }
  return CF_MOD_LOADER_NAMES[Number(value)] || ''
}

function cfLoadersFromGameVersions(values) {
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const name = String(value || '').toLowerCase()
    if (CF_LOADER_NAMES.has(name) && !out.includes(name)) out.push(name)
  }
  return out
}

function normalizeCfHit(m) {
  const indexes = Array.isArray(m.latestFilesIndexes) ? m.latestFilesIndexes : []
  const gameVersions = [...new Set(indexes.map((f) => f?.gameVersion).filter(Boolean))]
  const loaders = [...new Set(indexes.map((f) => cfLoaderName(f?.modLoader)).filter(Boolean))]
  return {
    source: 'curseforge',
    id: String(m.id),
    slug: m.slug,
    title: m.name,
    author: (m.authors || []).map((a) => a.name).join(', '),
    summary: m.summary,
    icon: m.logo?.url || m.logo?.thumbnailUrl || null,
    downloads: m.downloadCount ?? 0,
    follows: m.thumbsUpCount ?? 0,
    updated: m.dateModified,
    categories: (m.categories || []).map((c) => c.slug || c.name),
    gameVersions,
    loaders,
    url: m.links?.websiteUrl || `https://www.curseforge.com/minecraft/mc-mods/${m.slug}`
  }
}

export async function curseforgeProject(id, key) {
  if (!key) throw new Error('未配置 CurseForge API Key')
  const j = await getJSON(`${CURSEFORGE}/mods/${id}`, { 'x-api-key': key })
  const m = j.data || {}
  return {
    source: 'curseforge',
    id: String(m.id),
    slug: m.slug,
    title: m.name,
    author: (m.authors || []).map((a) => a.name).join(', '),
    summary: m.summary,
    body: '',
    icon: m.logo?.url || null,
    downloads: m.downloadCount ?? 0,
    follows: m.thumbsUpCount ?? 0,
    updated: m.dateModified,
    categories: (m.categories || []).map((c) => c.slug || c.name),
    loaders: (m.latestFilesIndexes || []).map((f) => f.modLoader).filter(Boolean),
    gameVersions: m.latestFiles ? [...new Set(m.latestFiles.flatMap((f) => f.gameVersions || []))] : [],
    links: { site: m.links?.websiteUrl || null, wiki: m.links?.wikiUrl || null, issues: m.links?.issuesUrl || null, discord: null },
    url: m.links?.websiteUrl || `https://www.curseforge.com/minecraft/mc-mods/${m.slug}`,
    gallery: (m.screenshots || []).map((s) => s.url).filter(Boolean)
  }
}

export async function curseforgeVersions(id, { gameVersion, loader, key, pageSize = 50 }) {
  if (!key) throw new Error('未配置 CurseForge API Key')
  const params = new URLSearchParams({ index: '0', pageSize: String(pageSize) })
  if (gameVersion) params.set('gameVersion', gameVersion)
  if (loader && CF_LOADER_FALLBACK[loader]) params.set('modLoaderType', String(CF_LOADER_FALLBACK[loader]))
  const j = await getJSON(`${CURSEFORGE}/mods/${id}/files?${params}`, { 'x-api-key': key })
  return (j.data || []).map((f) => ({
    id: String(f.id),
    name: f.displayName || f.fileName,
    number: f.displayName || f.fileName,
    type: ['release', 'beta', 'alpha'][f.releaseType] || 'release',
    date: f.fileDate,
    downloads: f.downloadCount ?? 0,
    gameVersions: f.gameVersions || [],
    loaders: cfLoadersFromGameVersions(f.gameVersions),
    changelog: '',
    files: f.downloadUrl ? [{ name: f.fileName, url: f.downloadUrl, size: f.fileLength || 0, primary: true }] : []
  }))
}

// ---------------- 命名规则 ----------------
export const NAME_VARS = ['project', 'name', 'version', 'loader', 'gameversion', 'mcversion', 'type', 'source', 'date', 'time', 'filename', 'ext']

export function applyNameRule(rule, meta = {}) {
  const rawName = meta.filename || 'download.jar'
  const ext = path.extname(rawName) || '.jar'
  const base = rawName.slice(0, rawName.length - ext.length)
  const d = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const vars = {
    project: meta.project || base,
    name: meta.name || meta.project || base,
    version: meta.version || '',
    loader: meta.loader || '',
    gameversion: meta.gameVersion || meta.mcVersion || '',
    mcversion: meta.gameVersion || meta.mcVersion || '',
    type: meta.type || '',
    source: meta.source || '',
    date: `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`,
    time: `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`,
    filename: rawName,
    ext
  }
  let out = String(rule || '{filename}')
    .replace(/\{(\w+)\}/g, (m, k) => (k.toLowerCase() in vars ? String(vars[k.toLowerCase()]) : m))
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  if (!out) out = rawName
  if (!path.extname(out)) out += ext
  return out.slice(0, 150)
}

function safeName(name) {
  return String(name || 'download').replace(/[\\/:*?"<>|]/g, '_').slice(0, 150)
}

// ---------------- 下载队列 ----------------
const jobs = new Map()
const reservedPaths = new Set()
const reservedServerDirs = new Set()
let jobSeq = 1
let runningJobs = 0

const pathKey = (file) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
const isInternalJob = (job) => job.meta?.source === 'pack-converter'
const isFinishedJob = (job) => ['done', 'failed', 'cancelled'].includes(job.status)

function releaseJobPaths(job) {
  reservedPaths.delete(pathKey(job.path))
  if (job.startScript) reservedServerDirs.delete(pathKey(job.dir))
}

function matchesJobScope(job, scope) {
  if (isInternalJob(job)) return false
  if (scope === 'community') return job.meta?.type !== 'servercore'
  if (scope === 'servercore') return job.meta?.type === 'servercore'
  return !scope
}

function clampProgress(value) {
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100))
}

/**
 * 统一的 0–100 进度（或 null = 未知）。
 * 优先：完成 100 → 安装百分比 → 已下载字节比例。
 */
function jobProgress(j) {
  if (!j) return null
  if (j.status === 'done') return 100
  if (j.status === 'installing') {
    if (j.installProgress === null || j.installProgress === undefined) return null
    const install = Number(j.installProgress)
    return Number.isFinite(install) ? clampProgress(install) : null
  }
  const total = Number(j.total)
  if (!Number.isFinite(total) || total <= 0) return null
  return clampProgress((Math.max(0, Number(j.received) || 0) / total) * 100)
}

/** 任务快照不含安装命令或重试参数。 */
function publicJob(j) {
  const { controller, completion, request, postCommand, startScript, extraFiles, mirrors, ...rest } = j
  return { ...rest, progress: jobProgress(j), canRetry: j.status === 'failed' && !isInternalJob(j) }
}

/** 统一写终态：finishedAt 只写一次，终态不再保留速度。 */
function markFinished(job, status, error) {
  job.status = status
  if (error !== undefined && error !== null) job.error = String(error)
  if (!job.finishedAt) job.finishedAt = Date.now()
  job.updatedAt = job.finishedAt
  job.speed = 0
}

export function listJobs() {
  return Array.from(jobs.values()).map(publicJob).reverse()
}

export function activeJobCount() {
  let count = 0
  for (const job of jobs.values()) {
    if (['queued', 'running', 'installing'].includes(job.status)) count++
  }
  return count
}

export function getJob(id) {
  const j = jobs.get(id)
  return j ? publicJob(j) : null
}

/** 启动所有能启动的排队任务（受并发数限制） */
function pump() {
  const max = Math.max(1, Number(cfg.maxConcurrent) || 1)
  for (const j of jobs.values()) {
    if (runningJobs >= max) break
    if (j.status !== 'queued') continue
    runningJobs++
    j.completion = runDownload(j).catch((e) => {
      // runDownload 已处理任务内错误；这里只兜底，且不能覆盖已取消的终态。
      if (j.status !== 'cancelled') markFinished(j, 'failed', e?.message || String(e))
    }).finally(() => {
      runningJobs--
      releaseJobPaths(j)
      pump()
    })
  }
}

async function unchangedLaunchFiles(target, runtime) {
  try {
    const filename = path.join(target, 'server-launch.json')
    const config = JSON.parse(await fsp.readFile(filename, 'utf8'))
    if (!Array.isArray(config.args)) return null
    const { files } = launchFileContents(runtime, config.args, config)
    for (const [name, contents] of Object.entries(files)) {
      if (await fsp.readFile(path.join(target, name), 'utf8') !== contents) return null
    }
    return config
  } catch {
    return null
  }
}

async function reserveServerDir(target, startScript, postCommand, extraFiles) {
  const runtime = startScript.runtime
  const names = ['server-launch.json', 'start.bat', 'start.sh', 'start.ps1', '启动说明.txt',
    'run.bat', 'run.sh', 'user_jvm_args.txt', 'server.properties', 'eula.txt',
    ...(extraFiles || []).map((item) => safeName(item.filename || 'file'))]
  const occupied = names.some((name) => fs.existsSync(path.join(target, name)))
  const previous = occupied && runtime && !postCommand ? await unchangedLaunchFiles(target, runtime) : null
  if ((!occupied || previous) && !reservedServerDirs.has(pathKey(target))) {
    reservedServerDirs.add(pathKey(target))
    return { target, javaPath: previous?.javaPath }
  }

  // 有自定义脚本、旧安装器产物或同目录的在途安装时，保留原件并分配独立子目录。
  const name = safeName((runtime?.loader || 'server') + (runtime?.mc ? '-' + runtime.mc : ''))
  for (let index = 0;; index++) {
    const candidate = path.join(target, index ? name + ' (' + index + ')' : name)
    try {
      await fsp.mkdir(candidate)
      reservedServerDirs.add(pathKey(candidate))
      return { target: candidate }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

export async function startDownload({ url, mirrors, dir, filename, title, meta, postCommand, startScript, extraFiles, preserveName, exactDir = false }) {
  if (!url) throw new Error('缺少下载地址')
  const baseDir = dir && dir.trim() ? dir.trim() : cfg.downloadDir || path.join(os.homedir(), 'Downloads')
  let target = baseDir
  if (!exactDir && cfg.subdirByType && meta?.type) target = path.join(baseDir, safeName(meta.type))
  await fsp.mkdir(target, { recursive: true })
  if (startScript) {
    const reserved = await reserveServerDir(target, startScript, postCommand, extraFiles)
    target = reserved.target
    if (!startScript.javaPath && reserved.javaPath) startScript = { ...startScript, javaPath: reserved.javaPath }
  }

  // preserveName：服务端核心等场景保留原生文件名，不套用命名规则
  const finalName = preserveName
    ? safeName(filename || 'download.jar')
    : applyNameRule(cfg.nameRule, { ...(meta || {}), filename: filename || 'download.jar' })
  let dest = path.join(target, finalName)
  let i = 1
  while (reservedPaths.has(pathKey(dest)) || fs.existsSync(dest) || fs.existsSync(dest + '.part')) {
    const ext = path.extname(finalName)
    dest = path.join(target, finalName.slice(0, finalName.length - ext.length) + ` (${i++})` + ext)
  }

  const id = 'job_' + jobSeq++
  // 安装命令占位符替换：{jar} = 下载到的文件名，{dir} = 目标目录
  const resolvedPost = Array.isArray(postCommand)
    ? postCommand.map((a) => String(a).replaceAll('{jar}', path.basename(dest)).replaceAll('{dir}', target))
    : null
  const request = structuredClone({
    url, mirrors, dir: target, filename: finalName, title, meta,
    postCommand, startScript, extraFiles, preserveName: true, exactDir: true
  })
  const job = {
    id,
    title: title || finalName,
    filename: path.basename(dest),
    dir: target,
    path: dest,
    url,
    // 备用下载源（如 BMCLAPI 镜像）：主地址不可达时按顺序回退
    mirrors: (Array.isArray(mirrors) ? mirrors : []).filter((item) => typeof item === 'string' && item),
    status: 'queued',
    received: 0,
    total: 0,
    threads: 0,
    speed: 0,
    installProgress: null,
    installLog: '',
    error: null,
    // createdAt = 排队时刻；startedAt 由 runDownload 真正开跑时写入，
    // 排队等待不能算进「已进行」。
    createdAt: Date.now(),
    startedAt: 0,
    updatedAt: Date.now(),
    finishedAt: null,
    meta: meta || {},
    postCommand: resolvedPost,
    startScript: startScript || null,
    extraFiles: (Array.isArray(extraFiles) ? extraFiles : []).map((f) => ({ url: f.url, filename: safeName(f.filename || 'file') })),
    request,
    controller: new AbortController()
  }
  reservedPaths.add(pathKey(dest))
  jobs.set(id, job)
  pump()
  return publicJob(job)
}

export async function retryJob(id) {
  const job = jobs.get(id)
  if (!job || job.status !== 'failed' || isInternalJob(job)) throw new Error('此任务无法从下载记录重试')
  return startDownload(job.request)
}

const DOWNLOAD_HEADERS = { 'User-Agent': UA, 'Accept-Encoding': 'identity' }

function responseLength(response) {
  const encoding = response.headers.get('content-encoding')
  return !encoding || encoding === 'identity' ? Number(response.headers.get('content-length')) || 0 : 0
}

async function probe(url, signal) {
  // 部分 CDN 的 HEAD 会重定向，用第一个字节确认大小和范围支持。
  try {
    const res = await httpFetch(url, {
      headers: { ...DOWNLOAD_HEADERS, Range: 'bytes=0-0' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      redirect: 'follow'
    })
    const range = /^bytes 0-0\/(\d+)$/i.exec(res.headers.get('content-range') || '')
    const ranges = (res.status === 206 && !!range)
      || (res.status === 200 && res.headers.get('accept-ranges')?.toLowerCase() === 'bytes')
    const len = range ? Number(range[1]) : res.status === 200 ? responseLength(res) : 0
    await res.body?.cancel?.().catch(() => {})
    return { len, ranges }
  } catch {
    signal.throwIfAborted()
    return { len: 0, ranges: false }
  }
}

class RangeUnsupported extends Error {}

async function writeDownload(response, handle, job, signal, { start = 0, length = 0 } = {}) {
  let received = 0
  for await (const chunk of response.body || []) {
    signal.throwIfAborted()
    if (length && received + chunk.length > length) throw new Error('响应数据超过声明的文件大小')
    await limiter.take(chunk.length)
    signal.throwIfAborted()
    let written = 0
    while (written < chunk.length) {
      const result = await handle.write(chunk, written, chunk.length - written, start + received + written)
      if (!result.bytesWritten) throw new Error('写入下载文件失败')
      written += result.bytesWritten
    }
    received += written
    job.received += written
    job.updatedAt = Date.now()
  }
  if (length && received !== length) throw new Error(`下载不完整（${received} / ${length} 字节）`)
}

async function downloadRanges(url, tmp, job, signal, len, threads) {
  const handle = await fsp.open(tmp, 'w')
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  try {
    const width = Math.ceil(len / threads)
    const starts = Array.from({ length: threads }, (_, index) => index * width).filter((start) => start < len)
    const settled = await Promise.allSettled(starts.map(async (start) => {
      const end = Math.min(len, start + width) - 1
      try {
        const res = await httpFetch(url, {
          headers: { ...DOWNLOAD_HEADERS, Range: `bytes=${start}-${end}` },
          signal: combined,
          redirect: 'follow'
        })
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {})
          throw new Error(`分段下载失败 HTTP ${res.status}`)
        }
        if (res.status !== 206 || res.headers.get('content-range')?.toLowerCase() !== `bytes ${start}-${end}/${len}`) {
          await res.body?.cancel?.().catch(() => {})
          throw new RangeUnsupported('服务器返回的范围与请求不一致')
        }
        await writeDownload(res, handle, job, combined, { start, length: end - start + 1 })
      } catch (error) {
        controller.abort(error)
        throw error
      }
    }))
    const failed = settled.find((item) => item.status === 'rejected')
    if (failed) throw controller.signal.reason || failed.reason
  } finally {
    await handle.close()
  }
}

async function downloadSingle(url, tmp, job, signal, expectedLength) {
  const res = await httpFetch(url, { headers: DOWNLOAD_HEADERS, signal, redirect: 'follow' })
  if (!res.ok || res.status === 206) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`下载失败 HTTP ${res.status}`)
  }
  const length = responseLength(res) || expectedLength
  job.threads = 1
  job.total += length
  const handle = await fsp.open(tmp, 'w')
  try {
    await writeDownload(res, handle, job, signal, { length })
  } finally {
    await handle.close()
  }
}

/** 每个文件的所有分片完整通过校验后才发布。 */
async function downloadToFile(url, dest, job, signal) {
  const { len, ranges } = await probe(url, signal)
  const threads = Math.max(1, Math.min(8, Number(cfg.threads) || 1))
  const canSplit = ranges && len > 1024 * 1024 && threads > 1
  const tmp = dest + '.part'
  try {
    if (canSplit) {
      const bytesBefore = { received: job.received, total: job.total }
      job.threads = threads
      job.total += len
      try {
        await downloadRanges(url, tmp, job, signal, len, threads)
      } catch (error) {
        if (!(error instanceof RangeUnsupported) || signal.aborted) throw error
        job.received = bytesBefore.received
        job.total = bytesBefore.total
        await downloadSingle(url, tmp, job, signal, len)
      }
    } else {
      await downloadSingle(url, tmp, job, signal, len)
    }
    signal.throwIfAborted()
    await fsp.rename(tmp, dest)
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {})
    throw error
  }
}

async function runDownload(job) {
  job.status = 'running'
  // 只有真正开始下载才写 startedAt；排队时间用 createdAt 单独展示。
  job.startedAt = Date.now()
  job.updatedAt = job.startedAt
  job.received = 0
  job.total = 0
  const signal = job.controller.signal

  // 速度统计
  let lastBytes = 0
  let lastAt = Date.now()
  const tick = setInterval(() => {
    // 终态（成功 / 失败 / 取消）之后不再更新速度，避免取消后又被定时器写回非 0。
    if (job.finishedAt || job.status === 'cancelled') {
      job.speed = 0
      return
    }
    const now = Date.now()
    const dt = Math.max(0.2, (now - lastAt) / 1000)
    job.speed = Math.max(0, (job.received - lastBytes) / dt)
    lastBytes = job.received
    lastAt = now
  }, 700)
  const stopTick = () => clearInterval(tick)

  try {
    // 主文件：镜像优先（Forge / NeoForge 的 maven 在国内常被墙），失败再回退官方地址
    const mainUrls = [...new Set([...(job.mirrors || []), job.url].filter(Boolean))]
    let mainError = null
    for (const candidate of mainUrls) {
      if (job.status === 'cancelled' || signal.aborted) break
      // 每次镜像尝试前快照字节：失败尝试（404 / 超时 / 半截连接）不能把
      // 已读字节累计进 job.received/total，否则总进度会虚高。
      const bytesBefore = { received: job.received, total: job.total }
      try {
        await downloadToFile(candidate, job.path, job, signal)
        mainError = null
        break
      } catch (e) {
        job.received = bytesBefore.received
        job.total = bytesBefore.total
        mainError = e
        await fsp.unlink(job.path + '.part').catch(() => {})
        if (job.status === 'cancelled' || signal.aborted) throw e
        job.installLog = `主地址不可用，尝试备用源：${e.message.slice(0, 80)}`
      }
    }
    if (mainError) throw mainError
    job.installLog = ''
    if (job.status === 'cancelled') {
      await fsp.unlink(job.path).catch(() => {})
      return
    }
    // 额外文件（如 Quilt 的原版 server.jar，走引擎下载可代理/多线程/超时）
    for (const f of job.extraFiles || []) {
      if (job.status === 'cancelled') return
      await downloadToFile(f.url, path.join(job.dir, f.filename), job, signal)
    }
    if (job.status === 'cancelled') {
      await fsp.unlink(job.path).catch(() => {})
      return
    }
    if (job.postCommand) await runPostCommand(job)
    signal.throwIfAborted()
    if (job.startScript) {
      job.status = 'installing'
      job.installProgress = null
      job.installLog = '正在生成启动脚本…'
      await writeStartScripts(job)
      signal.throwIfAborted()
      job.installProgress = 100
    }
    markFinished(job, 'done')
  } catch (e) {
    if (job.status === 'cancelled') return
    markFinished(job, 'failed', e.message)
    await fsp.unlink(job.path + '.part').catch(() => {})
  } finally {
    stopTick()
    job.speed = 0
  }
}

/** 下载完成后执行安装命令（如 java -jar installer.jar ...），并实时解析安装器进度 */
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g

function nextBreak(s) {
  const n = s.indexOf('\n')
  const r = s.indexOf('\r')
  if (n === -1) return r
  if (r === -1) return n
  return Math.min(n, r)
}

/** 解析安装器输出的一行：提取百分比与最新日志（Fabric/Forge/NeoForge/Quilt 输出格式各不相同，做通用解析） */
function parseInstallerLine(job, raw) {
  const line = raw.replace(ANSI_RE, '').replace(/\s+/g, ' ').trim()
  if (!line) return
  job.updatedAt = Date.now()
  job.installLog = line.length > 140 ? line.slice(-140) : line
  // 各种进度写法：45%、[#####-----] 45%、Downloading ... 45.2%
  const pct = line.match(/(\d{1,3}(?:\.\d+)?)\s*%/g)
  if (pct && pct.length) {
    const num = parseFloat(pct[pct.length - 1])
    if (Number.isFinite(num)) job.installProgress = Math.max(0, Math.min(100, num))
  }
}

async function runPostCommand(job) {
  const signal = job.controller.signal
  signal.throwIfAborted()
  job.status = 'installing'
  job.installProgress = null
  job.installLog = ''
  const { spawn } = await import('node:child_process')
  const { forceKillProcess } = await import('./launcher/running-processes.js')
  signal.throwIfAborted()
  const cmd = job.postCommand
  await new Promise((resolve, reject) => {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: job.dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stop = async () => {
      const result = await forceKillProcess(child.pid)
      if (!result.ok && child.exitCode === null) child.kill('SIGKILL')
    }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    let tail = ''
    let lineBuf = ''
    const feed = (chunk) => {
      tail = (tail + chunk).slice(-4000)
      lineBuf += chunk
      let index
      while ((index = nextBreak(lineBuf)) >= 0) {
        parseInstallerLine(job, lineBuf.slice(0, index))
        lineBuf = lineBuf.slice(index + 1)
      }
    }
    child.stdout?.on('data', (data) => feed(data.toString()))
    child.stderr?.on('data', (data) => feed(data.toString()))
    child.once('error', (error) => {
      signal.removeEventListener('abort', stop)
      reject(new Error(error.code === 'ENOENT' ? '未找到 Java，请先安装 Java 并加入系统 PATH' : error.message))
    })
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop)
      if (lineBuf.trim()) parseInstallerLine(job, lineBuf)
      if (code === 0) resolve()
      else reject(new Error('安装器退出码 ' + code + (tail ? '：' + tail.slice(-260) : '')))
    })
  })
  signal.throwIfAborted()
  job.installProgress = 100
}

/** 安装完成后生成启动脚本（start.bat / start.sh） */
async function writeStartScripts(job) {
  const sc = job.startScript
  if (sc.runtime) {
    const { writeServerScripts } = await import('./pack-converter.js')
    const info = job.postCommand ? sc.info : { ...sc.info, launchJar: path.basename(job.path) }
    await writeServerScripts(job.dir, sc.runtime, info, { memory: sc.mem, minMemory: '1G', javaPath: sc.javaPath })
    return
  }
  if (!sc?.jar) return
  const mem = String(sc.mem || '2G').trim()
  const cmd = `java -Xms${mem} -Xmx${mem} -jar ${sc.jar} nogui`
  const bat = `@echo off\r\nchcp 65001 >nul\r\ntitle Minecraft Server\r\n${cmd}\r\npause\r\n`
  const sh = `#!/bin/sh\n${cmd}\n`
  try {
    await fsp.writeFile(path.join(job.dir, 'start.bat'), bat)
    await fsp.writeFile(path.join(job.dir, 'start.sh'), sh)
    if (process.platform !== 'win32') {
      await fsp.chmod(path.join(job.dir, 'start.sh'), 0o755).catch(() => {})
    }
    job.installLog = '已生成启动脚本 start.bat / start.sh'
  } catch (e) {
    throw new Error(`启动脚本生成失败：${e.message}`, { cause: e })
  }
}

export function cancelJob(id) {
  const job = jobs.get(id)
  if (!job || isFinishedJob(job)) return false
  if (job.status === 'queued') releaseJobPaths(job)
  // 取消是终态：立即写 finishedAt 并清零速度，界面不再显示「已进行」。
  markFinished(job, 'cancelled')
  job.controller.abort()
  pump()
  return true
}

export async function cancelJobAndWait(id) {
  const job = jobs.get(id)
  cancelJob(id)
  await job?.completion
}

export function clearJobs(scope) {
  for (const j of Array.from(jobs.values())) {
    if (!matchesJobScope(j, scope)) continue
    if (!isFinishedJob(j)) cancelJob(j.id)
    jobs.delete(j.id)
  }
  pump()
  return true
}

/** Remove only finished jobs; active downloads keep running. */
export function clearFinishedJobs(scope) {
  let removed = 0
  for (const [id, job] of jobs) {
    if (!isFinishedJob(job) || !matchesJobScope(job, scope)) continue
    jobs.delete(id)
    removed++
  }
  return removed
}

export function forgetInternalJob(id) {
  const job = jobs.get(id)
  return !!job && isInternalJob(job) && isFinishedJob(job) && jobs.delete(id)
}
