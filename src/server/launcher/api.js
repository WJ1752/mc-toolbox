// 启动器 REST API —— 由 src/server/api.js 注册到现有路由表。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  LOADERS,
  getSettings,
  updateSettings,
  listInstances,
  findInstance,
  publicInstance,
  instancePaths,
  updateInstance,
  deleteInstance,
  duplicateInstance,
  setSelectedInstance,
  getSelectedInstanceId,
  launcherRoot,
  defaultRoot
} from './state.js'
import {
  listGameVersions,
  listLoaderVersions,
  getVersionMeta,
  supportedLoaders
} from './meta.js'
import {
  startInstall,
  startRepair,
  startPackInstall,
  startOnlinePackInstall,
  startModUpdates,
  getJob,
  getJobDelta,
  listJobs,
  cancelJob,
  clearFinishedJobs,
  readPackSummary
} from './install.js'
import {
  startPackExport,
  listExportJobs,
  getExportJob,
  cancelExport,
  defaultExportDir
} from './pack-export.js'
import { findModUpdates, resolveMissingDependencies } from './updates.js'
import { getModUpdateBackup, undoModUpdate, withModUpdateLock } from './mod-update-transaction.js'
import { backupWorld, listWorldBackups, restoreWorldBackup } from './world-backups.js'
import { createSupportReport } from './support-report.js'
import { getLaunchComparison, getRecentWorld } from './launch-history.js'
import { gameDirKey } from './running-processes.js'
import { store } from '../store.js'
import { activeJobCount as communityJobCount } from '../community.js'
import {
  prepareLaunch,
  startInstance,
  stopInstance,
  getSessionSnapshot,
  getLaunchState,
  cancelLaunch,
  launchStatus,
  readLog,
  readSavedLog,
  listSessions,
  isInstanceStarting,
  hasRunningGame,
  refreshRunningGames,
  getRunningDetectionStatus
} from './launch.js'
import { discoverJava, clearJavaCache } from './java.js'
import { availableBytes, estimateInstallSpace } from './install-space.js'
import { requiredJavaMajor } from './launch-plan.js'
import { registerSkinApi } from './skins.js'
import * as accounts from './accounts.js'
import * as content from './content.js'
import { scanExisting, importExisting, defaultMinecraftDirs } from './import.js'
import { registerPrismMigrationApi } from './prism-migration.js'
import { registerPackUpdateApi } from './pack-update.js'
import { getNews } from './news.js'
import { receiveUploadedPack } from '../pack-converter.js'
import { RUNTIME_DIR, isSEA } from '../paths.js'
import {
  checkForUpdate,
  getDownloadState,
  resetDownloadState,
  startDownload,
  applyUpdate,
  markSkipped,
  publicUpdateConfig,
  currentVersion
} from './app-update.js'

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8'
}

function instanceOf(id) {
  const inst = findInstance(id)
  if (!inst) throw new Error('实例不存在')
  return inst
}

/** 游戏还在跑的时候不要动实例目录：删除/复制/修复都会和正在写的文件打架。 */
async function assertInstanceIdle(id, action = '操作') {
  await refreshRunningGames()
  const busy = listSessions().find((item) => item.instanceId === id && ['starting', 'running', 'stopping'].includes(item.status))
  if (busy || isInstanceStarting(id)) throw new Error(`实例正在运行，无法${action}；请先退出游戏`)
}

function safeInt(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n) : fallback
}

function withIdleWorlds(inst, operation) {
  return withModUpdateLock(inst, async () => {
    // 多个导入实例可能使用同一 saves 目录；启动入口也通过同一个目录锁。
    const check = async () => {
      const detection = await refreshRunningGames({ force: true })
      if (detection.error) throw new Error('无法确认游戏已退出，请稍后重试')
      const records = listInstances()
      const game = gameDirKey(instancePaths(inst).gameDir)
      const ids = records.filter(item => gameDirKey(item.paths.gameDir) === game).map(item => item.id)
      if (ids.some(isInstanceStarting) || listSessions().some(item =>
        ids.includes(item.instanceId) && ['starting', 'running', 'stopping'].includes(item.status))) {
        throw new Error('游戏正在使用此存档目录，请先退出游戏')
      }
    }
    await check()
    return operation(check)
  })
}

function filterSettings(settings) {
  const root = launcherRoot()
  const update = settings.update || {}
  return {
    ...settings,
    root,
    defaultRoot: defaultRoot(),
    needsSetup: settings.rootConfigured !== true,
    java: {
      default: settings.defaultJava || ''
    },
    // Token 不回传给前端：只告诉它是否已经设置过。
    update: {
      autoCheck: update.autoCheck !== false,
      includePrerelease: update.includePrerelease === true,
      repo: update.repo || '',
      token: '',
      tokenSet: !!update.token,
      skippedVersion: update.skippedVersion || ''
    }
  }
}

async function launcherStatusPayload({ compact = false, instanceId = '' } = {}) {
  // 进入启动器 / 每次轮询都检测系统进程，接管启动器重启前已经在运行的游戏。
  await refreshRunningGames()
  const runtime = {
    sessions: listSessions(),
    jobs: listJobs(),
    detection: getRunningDetectionStatus(),
    recentWorld: getRecentWorld()
  }
  if (compact) return { ...runtime, launch: getLaunchState(instanceId), activeCommunityJobs: communityJobCount() }
  const instances = listInstances()
  // 存下来的选中项可能指向已被删除、或仍在安装中而不在列表里的实例。
  const stored = getSelectedInstanceId()
  const selectedInstance = instances.some((item) => item.id === stored) ? stored : (instances[0]?.id || '')
  return {
    instances,
    accounts: accounts.listAccounts(),
    selectedInstance,
    ...runtime,
    running: hasRunningGame(),
    root: launcherRoot(),
    loaders: LOADERS
  }
}

export function registerLauncherApi(on, { readBody }) {
  registerSkinApi(on, readBody)
  /* ---------------- bootstrap / settings ---------------- */
  on('GET', '/api/launcher/bootstrap', async () => {
    const data = await launcherStatusPayload()
    return {
      ...data,
      settings: filterSettings(getSettings()),
      // 社区资源的 Key 在全局设置里，前端需要知道「是否已配置」才能正确显示提示。
      community: {
        cfApiKeySet: !!String(store.get('settings', {})?.community?.cfApiKey || '').trim()
      },
      defaultDirs: defaultMinecraftDirs(),
      system: {
        platform: process.platform,
        arch: process.arch,
        totalMem: os.totalmem(),
        freeMem: os.freemem(),
        cpus: os.cpus()?.length || 0
      }
    }
  })

  on('GET', '/api/launcher/settings', async () => filterSettings(getSettings()))
  on('PUT', '/api/launcher/settings', async (req) => {
    const body = await readBody(req)
    const allowed = [
      'root', 'rootConfigured', 'source', 'concurrency', 'threads', 'retries', 'verify', 'defaultMemory', 'defaultMinMemory',
      'defaultJava', 'jvmArgs', 'gameArgs', 'closeOnLaunch', 'showLog', 'msClientId', 'downloadAssets',
      'defaultWidth', 'defaultHeight', 'defaultGroup'
    ]
    const patch = {}
    for (const key of allowed) if (body[key] !== undefined) patch[key] = body[key]
    if (body.update && typeof body.update === 'object') {
      const current = getSettings().update || {}
      const next = { ...current }
      if (body.update.autoCheck !== undefined) next.autoCheck = body.update.autoCheck !== false
      if (body.update.includePrerelease !== undefined) next.includePrerelease = body.update.includePrerelease === true
      if (body.update.repo !== undefined) next.repo = String(body.update.repo || '').trim()
      if (body.update.skippedVersion !== undefined) next.skippedVersion = String(body.update.skippedVersion || '').trim()
      // token 省略 = 保留原值；空串 = 清除；其他 = 覆盖。
      if (typeof body.update.token === 'string') next.token = body.update.token.trim()
      patch.update = next
    }
    const settings = updateSettings(patch)
    return filterSettings(settings)
  })

  /* ---------------- 启动器自身更新（GitHub Releases） ---------------- */
  on('GET', '/api/launcher/update/check', async (_req, _params, query) => {
    const result = await checkForUpdate({ force: query.force === '1' })
    return {
      ...result,
      autoCheck: publicUpdateConfig().autoCheck,
      canApply: isSEA && process.platform === 'win32'
    }
  })
  on('GET', '/api/launcher/update/config', async () => publicUpdateConfig())
  on('PUT', '/api/launcher/update/config', async (req) => {
    const body = await readBody(req)
    const current = getSettings().update || {}
    const next = { ...current }
    if (body.autoCheck !== undefined) next.autoCheck = body.autoCheck !== false
    if (body.includePrerelease !== undefined) next.includePrerelease = body.includePrerelease === true
    if (body.repo !== undefined) next.repo = String(body.repo || '').trim()
    if (body.skippedVersion !== undefined) next.skippedVersion = String(body.skippedVersion || '').trim()
    if (typeof body.token === 'string') next.token = body.token.trim()
    updateSettings({ update: next })
    return { ok: true, config: publicUpdateConfig() }
  })
  on('GET', '/api/launcher/update/state', async () => ({
    ...getDownloadState(),
    current: currentVersion(),
    canApply: isSEA && process.platform === 'win32'
  }))
  on('POST', '/api/launcher/update/download', async () => ({
    ...startDownload(),
    current: currentVersion()
  }))
  on('POST', '/api/launcher/update/apply', async () => await applyUpdate())
  on('POST', '/api/launcher/update/skip', async (req) => {
    const body = await readBody(req)
    return { ok: true, config: markSkipped(body.version) }
  })
  on('POST', '/api/launcher/update/reset', async () => ({
    ...resetDownloadState(),
    current: currentVersion()
  }))

  /* ---------------- status / sessions ---------------- */
  on('GET', '/api/launcher/status', async (_req, _params, query) =>
    launcherStatusPayload({ compact: query.compact === '1', instanceId: query.instanceId }))
  on('GET', '/api/launcher/sessions', async () => {
    await refreshRunningGames()
    return { items: listSessions() }
  })
  on('GET', '/api/launcher/running', async (_req, _params, query) => {
    await refreshRunningGames({ force: query.force === '1' })
    const items = listSessions().filter((item) => ['starting', 'running', 'stopping'].includes(item.status))
    return {
      items,
      runningCount: items.length,
      detection: getRunningDetectionStatus()
    }
  })

  /* ---------------- instances ---------------- */
  on('GET', '/api/launcher/instances', async () => ({ items: listInstances() }))
  on('GET', '/api/launcher/instances/:id', async (_req, params) => {
    const inst = instanceOf(params.id)
    return {
      instance: publicInstance(inst),
      status: await launchStatus(inst.id),
      summary: await content.instanceContentSummary(inst).catch((e) => ({ error: e.message }))
    }
  })
  on('PUT', '/api/launcher/instances/:id', async (req, params) => {
    const body = await readBody(req)
    const allowed = ['name', 'group', 'memory', 'javaPath', 'jvmArgs', 'gameArgs', 'width', 'height', 'fullscreen', 'server', 'autoConnect', 'checkFiles', 'notes', 'icon']
    const patch = {}
    for (const key of allowed) if (body[key] !== undefined) patch[key] = body[key]
    const apply = () => publicInstance(updateInstance(params.id, patch))
    return patch.name === undefined ? apply() : withModUpdateLock(instanceOf(params.id), apply)
  })
  on('DELETE', '/api/launcher/instances/:id', async (_req, params) => {
    instanceOf(params.id)
    await assertInstanceIdle(params.id, '删除')
    return withModUpdateLock(instanceOf(params.id), () => deleteInstance(params.id))
  })
  on('POST', '/api/launcher/instances/:id/duplicate', async (req, params) => {
    const body = await readBody(req)
    await assertInstanceIdle(params.id, '复制')
    return withModUpdateLock(instanceOf(params.id), () => duplicateInstance(params.id, { name: body.name || '' }))
  })
  on('POST', '/api/launcher/instances/:id/select', async (_req, params) => {
    instanceOf(params.id)
    return { selectedInstance: setSelectedInstance(params.id) }
  })
  on('POST', '/api/launcher/instances/:id/repair', async (_req, params) => {
    instanceOf(params.id)
    await assertInstanceIdle(params.id, '修复')
    return startRepair(params.id)
  })

  /* ---------------- launch / stop / logs ---------------- */
  on('POST', '/api/launcher/instances/:id/launch', async (req, params) => {
    const body = await readBody(req)
    const session = await startInstance(params.id, { accountId: body.accountId || '', world: body.world })
    return { ok: true, session, launch: getLaunchState(params.id) }
  })
  on('POST', '/api/launcher/instances/:id/launch/cancel', async (_req, params) => {
    instanceOf(params.id)
    return await cancelLaunch(params.id)
  })
  on('POST', '/api/launcher/instances/:id/stop', async (req, params) => {
    const body = await readBody(req)
    return await stopInstance(params.id, { force: body.force === true })
  })
  on('GET', '/api/launcher/instances/:id/preview', async (_req, params) => {
    const plan = await prepareLaunch(params.id)
    return {
      preview: plan.preview,
      java: { path: plan.java.path, major: plan.java.major, version: plan.java.version },
      requiredJava: plan.javaMajor,
      missing: plan.missing,
      account: plan.account?.name || '',
      versionName: plan.vars?.version_name || '',
      notes: [
        plan.missing.length ? `缺少 ${plan.missing.length} 个文件，请先修复。` : '',
        plan.clientJar ? '' : '未找到客户端 JAR',
        plan.javaagent ? '将加载 authlib-injector。' : ''
      ].filter(Boolean)
    }
  })
  on('GET', '/api/launcher/instances/:id/status', async (_req, params) => await launchStatus(params.id))
  on('GET', '/api/launcher/instances/:id/launch-comparison', async (_req, params) =>
    getLaunchComparison(instanceOf(params.id)))
  on('GET', '/api/launcher/instances/:id/support-report', async (_req, params, query) =>
    createSupportReport(instanceOf(params.id), query))
  on('GET', '/api/launcher/instances/:id/log', async (_req, params, query) => {
    const inst = instanceOf(params.id)
    if (query.saved === '1' || query.source) {
      return await readSavedLog(inst.id, query.file || '')
    }
    const live = await readLog(inst.id, safeInt(query.after))
    if (!live.lines.length && !live.running) {
      const disk = await readSavedLog(inst.id).catch(() => null)
      if (disk) return { ...live, lines: disk.lines, saved: disk.name }
    }
    return live
  })
  on('GET', '/api/launcher/instances/:id/crash', async (_req, params, query) => {
    const inst = instanceOf(params.id)
    return await content.readCrashReport(inst, query.file || '')
  })

  /* ---------------- content ---------------- */
  on('GET', '/api/launcher/instances/:id/world-backups', async (_req, params) =>
    ({ backups: await listWorldBackups(instanceOf(params.id)) }))
  on('POST', '/api/launcher/instances/:id/world-backups', async (req, params) => {
    const { name } = await readBody(req)
    const inst = instanceOf(params.id)
    return withIdleWorlds(inst, check => backupWorld(inst, name, check))
  })
  on('POST', '/api/launcher/instances/:id/world-backups/restore', async (req, params) => {
    const { id } = await readBody(req)
    const inst = instanceOf(params.id)
    return withIdleWorlds(inst, check => restoreWorldBackup(inst, id, check))
  })
  on('GET', '/api/launcher/instances/:id/content', async (_req, params, query) => {
    const inst = instanceOf(params.id)
    switch (query.type) {
      case 'mods': return await content.listMods(inst)
      case 'resourcepacks': return await content.listResourcePacks(inst)
      case 'shaderpacks': return await content.listShaderPacks(inst)
      case 'worlds': return await content.listInstanceWorlds(inst)
      case 'screenshots': return await content.listScreenshots(inst)
      case 'servers': return await content.readServers(inst)
      case 'logs': return await content.listLogs(inst)
      case 'summary': return await content.instanceContentSummary(inst)
      case 'log': return await content.readLogFile(inst, query.source || 'launcher', query.file || '', query.revision)
      case 'crash': return await content.readCrashReport(inst, query.file || '')
      default: throw new Error('未知的内容类型：' + (query.type || '空'))
    }
  })

  on('POST', '/api/launcher/instances/:id/mods/toggle', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    if (!body.path) throw new Error('缺少模组路径')
    return withModUpdateLock(inst, () => content.setModEnabled(inst, body.path, body.enabled !== false))
  })
  on('POST', '/api/launcher/instances/:id/mods/delete', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    if (!body.path) throw new Error('缺少模组路径')
    return withModUpdateLock(inst, () => content.deleteMod(inst, body.path))
  })
  on('GET', '/api/launcher/instances/:id/mods/updates', async (_req, params, query) => {
    const inst = instanceOf(params.id)
    return await findModUpdates(inst, { force: query.force === '1' })
  })
  on('POST', '/api/launcher/instances/:id/mods/update', async (req, params) => {
    const body = await readBody(req)
    await assertInstanceIdle(params.id, '更新模组')
    const items = (Array.isArray(body.items) ? body.items : []).map((item) => ({
      relPath: String(item?.relPath || ''),
      oldSha1: String(item?.oldSha1 || '').toLowerCase(),
      name: String(item?.name || ''),
      url: String(item?.url || ''),
      filename: String(item?.filename || ''),
      sha1: String(item?.sha1 || '').toLowerCase(),
      size: Number(item?.size) || 0
    }))
    return startModUpdates(params.id, items)
  })
  on('GET', '/api/launcher/instances/:id/mods/update/backup', async (_req, params) =>
    getModUpdateBackup(instanceOf(params.id)))
  on('POST', '/api/launcher/instances/:id/mods/update/undo', async (req, params) => {
    const body = await readBody(req)
    await assertInstanceIdle(params.id, '撤销模组更新')
    return undoModUpdate(instanceOf(params.id), body.id)
  })
  on('GET', '/api/launcher/instances/:id/mods/missing', async (_req, params) => {
    const inst = instanceOf(params.id)
    return await resolveMissingDependencies(inst)
  })
  on('GET', '/api/launcher/instances/:id/mods/duplicates', async (_req, params) => {
    const inst = instanceOf(params.id)
    return await content.findDuplicateMods(inst)
  })
  on('POST', '/api/launcher/instances/:id/mods/dedupe', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    const mode = body.mode === 'disable' ? 'disable' : 'delete'
    const groups = (Array.isArray(body.groups) ? body.groups : [])
      .map((group) => ({
        keep: String(group?.keep || ''),
        remove: (Array.isArray(group?.remove) ? group.remove : []).map(String).filter(Boolean)
      }))
      .filter((group) => group.keep && group.remove.length)
    if (!groups.length) throw new Error('没有需要整理的重复模组')
    return withModUpdateLock(inst, () => content.cleanDuplicateMods(inst, { mode, groups }))
  })
  on('POST', '/api/launcher/instances/:id/content/delete', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    if (body.type === 'worlds') return withIdleWorlds(inst, () => content.deleteContent(inst, body.type, body.name))
    return await content.deleteContent(inst, body.type, body.name)
  })
  on('POST', '/api/launcher/instances/:id/resourcepack', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    return await content.setResourcePackEnabled(inst, body.name, body.enabled !== false)
  })
  on('GET', '/api/launcher/instances/:id/resourcepacks/preview', async (req, params) => {
    return await content.previewResourcePackConflicts(instanceOf(params.id))
  })
  on('POST', '/api/launcher/instances/:id/resourcepacks/order', async (req, params) => {
    const body = await readBody(req)
    return await content.setResourcePackOrder(instanceOf(params.id), body.names, body.revision)
  })
  on('POST', '/api/launcher/instances/:id/servers', async (req, params) => {
    const body = await readBody(req)
    const inst = instanceOf(params.id)
    if (body.action === 'add') return await content.addServer(inst, body)
    if (body.action === 'update') return await content.updateServer(inst, Number(body.index), body)
    if (body.action === 'delete') return await content.deleteServer(inst, Number(body.index))
    throw new Error('未知的服务器操作')
  })
  on('POST', '/api/launcher/instances/:id/upload', async (req, params, query) => {
    const inst = instanceOf(params.id)
    const type = String(query.type || '')
    const name = decodeURIComponent(String(req.headers['x-file-name'] || ''))
    const commit = type === 'mods' ? (write) => withModUpdateLock(inst, write) : undefined
    return content.writeUpload(inst, type, name, req, commit)
  })
  on('GET', '/api/launcher/instances/:id/icon', async (_req, params, query, res) => {
    const inst = instanceOf(params.id)
    const icon = await content.readContentIcon(inst, String(query.type || 'mods'), String(query.name || ''), {
      entry: query.entry || '',
      modid: query.modid || ''
    })
    if (!icon) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('icon not found')
      return null
    }
    res.writeHead(200, {
      'Content-Type': icon.mime,
      'Content-Length': icon.data.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    })
    res.end(icon.data)
    return null
  })
  on('GET', '/api/launcher/instances/:id/file', async (_req, params, query, res) => {
    const inst = instanceOf(params.id)
    const scope = String(query.scope || 'screenshots')
    if (scope !== 'screenshots') throw new Error('不支持的文件范围')
    const file = content.screenshotPath(inst, query.path || '')
    if (!/\.(png|jpe?g|webp|gif)$/i.test(file)) throw new Error('只支持图片文件')
    const stat = await fsp.stat(file)
    const ext = path.extname(file).toLowerCase()
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store'
    })
    res.end(await fsp.readFile(file))
    return null
  })

  /* ---------------- versions / installation ---------------- */
  on('GET', '/api/launcher/versions', async (_req, _params, query) => {
    const data = await listGameVersions()
    const type = query.type || 'release'
    let versions = data.versions || []
    if (type !== 'all') versions = versions.filter((item) => item.type === type)
    if (query.q) {
      const q = String(query.q).toLowerCase()
      versions = versions.filter((item) => item.id.toLowerCase().includes(q))
    }
    const installed = new Set(listInstances().map((item) => item.versionId))
    return {
      latest: data.latest,
      total: versions.length,
      items: versions.slice(0, safeInt(query.limit, 240)).map((item) => ({
        ...item,
        installed: installed.has(item.id)
      }))
    }
  })
  on('GET', '/api/launcher/loaders', async () => ({ items: LOADERS, supported: supportedLoaders() }))
  on('GET', '/api/launcher/loaders/:loader/versions', async (_req, params, query) => {
    try {
      const items = await listLoaderVersions(params.loader, query.mc || '')
      return { items }
    } catch (e) {
      return { items: [], error: e.message }
    }
  })
  on('POST', '/api/launcher/install/estimate', async (req) => {
    const { mc, loader } = await readBody(req)
    return estimateInstallSpace({ mc, loader })
  })
  on('POST', '/api/launcher/install', async (req) => {
    const body = await readBody(req)
    return startInstall({
      name: body.name || '',
      mc: body.mc,
      loader: body.loader || 'vanilla',
      loaderVersion: body.loaderVersion || '',
      memory: body.memory || {},
      minMemory: body.minMemory,
      javaPath: body.javaPath || '',
      jvmArgs: body.jvmArgs || '',
      group: body.group || ''
    })
  })
  on('GET', '/api/launcher/jobs', async () => ({ items: listJobs() }))
  on('POST', '/api/launcher/jobs/clear', async () => ({ ok: true, removed: clearFinishedJobs() }))
  on('GET', '/api/launcher/jobs/:id', async (_req, params, query) => {
    const job = getJobDelta(params.id, safeInt(query.after))
    if (!job) throw new Error('任务不存在')
    return job
  })
  on('POST', '/api/launcher/jobs/:id/cancel', async (_req, params) => ({ ok: cancelJob(params.id) }))

  /* ---------------- Java ---------------- */
  on('GET', '/api/launcher/java', async (_req, _p, query) => {
    if (query.refresh === '1') { clearJavaCache() }
    const items = await discoverJava({ force: query.refresh === '1' })
    const settings = getSettings()
    return {
      items: items.map((item) => ({
        ...item,
        bundled: String(item.path).toLowerCase().startsWith(String(RUNTIME_DIR).toLowerCase()),
        selected: settings.defaultJava && settings.defaultJava.toLowerCase() === item.path.toLowerCase()
      })),
      default: settings.defaultJava || '',
      required: query.mc ? requiredJavaMajor({}, String(query.mc)) : 0
    }
  })
  on('GET', '/api/launcher/java/required', async (_req, _p, query) => {
    const mc = String(query.mc || '')
    let required = 0
    try {
      const meta = await getVersionMeta(mc)
      required = requiredJavaMajor(meta, mc)
    } catch {
      required = requiredJavaMajor({}, mc)
    }
    return { mc, required }
  })

  /* ---------------- accounts ---------------- */
  on('GET', '/api/launcher/accounts', async () => accounts.listAccounts())
  on('POST', '/api/launcher/accounts/offline', async (req) => {
    const body = await readBody(req)
    const account = accounts.addOfflineAccount(body.name)
    return { account, accounts: accounts.listAccounts() }
  })
  on('POST', '/api/launcher/accounts/ms/start', async () => await accounts.startMicrosoftLogin())
  on('POST', '/api/launcher/accounts/ms/poll', async (req) => {
    const body = await readBody(req)
    return await accounts.pollMicrosoftLogin(body.id)
  })
  on('POST', '/api/launcher/accounts/authlib', async (req) => {
    const body = await readBody(req)
    const account = await accounts.loginAuthlib({
      server: body.server,
      username: body.username,
      password: body.password
    })
    return { account, accounts: accounts.listAccounts() }
  })
  on('POST', '/api/launcher/accounts/:id/select', async (_req, params) => {
    const data = accounts.selectAccount(params.id)
    return data
  })
  on('POST', '/api/launcher/accounts/:id/refresh', async (_req, params) => {
    const account = accounts.getInternalAccount(params.id)
    if (!account) throw new Error('账户不存在')
    if (account.type === 'microsoft') await accounts.refreshMicrosoftAccount(account)
    else if (account.type === 'authlib') await accounts.refreshAuthlibAccount(account)
    return accounts.listAccounts()
  })
  on('DELETE', '/api/launcher/accounts/:id', async (_req, params) => accounts.removeAccount(params.id))

  /* ---------------- import existing installations ---------------- */
  registerPrismMigrationApi(on, readBody)
  registerPackUpdateApi(on, { readBody })
  on('GET', '/api/launcher/import/scan', async (_req, _p, query) => await scanExisting({ dir: query.dir || '' }))
  on('POST', '/api/launcher/import', async (req) => {
    const body = await readBody(req)
    return await importExisting({
      dir: body.dir,
      versionId: body.versionId,
      name: body.name || '',
      group: body.group || '',
      mc: body.mc || ''
    })
  })

  /* ---------------- modpacks ---------------- */
  on('POST', '/api/launcher/packs/inspect', async (req) => {
    const body = await readBody(req)
    if (!body.source) throw new Error('缺少整合包路径')
    const meta = await readPackSummary(body.source)
    return {
      name: meta.name,
      kind: meta.kind,
      space: meta.space,
      mc: meta.mc,
      loader: meta.loader,
      loaderVersion: meta.loaderVersion
    }
  })
  on('POST', '/api/launcher/packs/install', async (req) => {
    const body = await readBody(req)
    return startPackInstall({
      source: body.source,
      name: body.name || '',
      memory: body.memory || {},
      minMemory: body.minMemory,
      javaPath: body.javaPath || '',
      group: body.group || ''
    })
  })
  on('POST', '/api/launcher/packs/upload', async (req, _p, query, res) => {
    const name = decodeURIComponent(String(req.headers['x-file-name'] || 'pack.mrpack'))
    const freeBytes = await availableBytes(os.tmpdir())
    const uploaded = await receiveUploadedPack(req, name, {
      maxBytes: Math.min(freeBytes ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
      limitMessage: '整合包超过临时目录可用空间，请用「选择文件」从本机路径安装'
    })
    try {
      return startPackInstall({
        source: uploaded.file,
        name: query.name || '',
        memory: { max: safeInt(query.maxMemory, 0) || undefined },
        minMemory: safeInt(query.minMemory, 0) || undefined,
        group: query.group || '',
        javaPath: query.javaPath || '',
        // 上传文件的稳定标识（文件名 + 大小 + 修改时间）：同一个包重复拖入时
        // 服务端拒绝第二个任务，避免并发安装器互相覆盖 libraries / versions。
        packKey: query.packKey || '',
        uploaded: true
      })
    } catch (e) {
      await fsp.rm(uploaded.dir, { recursive: true, force: true }).catch(() => {})
      throw e
    }
  })
  on('POST', '/api/launcher/packs/install-online', async (req) => {
    const body = await readBody(req)
    return startOnlinePackInstall({
      source: body.source,
      projectId: body.projectId || body.id || '',
      versionId: body.versionId || body.fileId || '',
      name: body.name || '',
      memory: body.memory || {},
      minMemory: body.minMemory,
      javaPath: body.javaPath || '',
      group: body.group || '',
      openWhenDone: body.openWhenDone === true,
      apiKey: body.apiKey || ''
    })
  })

  /* ---------------- export instance as modpack ---------------- */
  on('GET', '/api/launcher/exports/config', async () => ({
    defaultDir: defaultExportDir(),
    formats: [
      { id: 'mrpack', label: 'Modrinth 整合包', ext: '.mrpack' },
      { id: 'zip', label: '通用整合包', ext: '.zip' }
    ]
  }))
  on('POST', '/api/launcher/instances/:id/export', async (req, params) => {
    instanceOf(params.id)
    const body = await readBody(req)
    return startPackExport(params.id, {
      format: body.format || 'mrpack',
      includeSaves: body.includeSaves === true,
      includeScreenshots: body.includeScreenshots === true,
      outputDir: body.outputDir || '',
      name: body.name || ''
    })
  })
  on('GET', '/api/launcher/exports', async () => ({ items: listExportJobs() }))
  on('GET', '/api/launcher/exports/:id', async (_req, params, query) => {
    const job = getExportJob(params.id, safeInt(query.after))
    if (!job) throw new Error('导出任务不存在')
    return job
  })
  on('POST', '/api/launcher/exports/:id/cancel', async (_req, params) => {
    const ok = cancelExport(params.id)
    if (!ok) throw new Error('导出任务不存在或已经结束')
    return { ok }
  })

  /* ---------------- news ---------------- */
  on('GET', '/api/launcher/news', async (_req, _p, query) => await getNews({ force: query.refresh === '1' }))

  /* ---------------- small helpers ---------------- */
  on('GET', '/api/launcher/meta', async () => ({
    root: launcherRoot(),
    loaders: LOADERS,
    java: { default: getSettings().defaultJava || '' },
    platform: process.platform,
    accounts: accounts.listAccounts()
  }))
}
