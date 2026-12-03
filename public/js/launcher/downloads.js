// 下载中心：只展示启动器任务与社区资源下载，不与安装表单混在一起。
// 每个条目都能定位到对应内容：普通文件打开所在文件夹，实例任务跳转实例页。
import { h, clear, fmtBytes } from '../core/dom.js'
import {
  cancelJobMessage, isActiveJob, isFinishedJob, jobProgress, jobPercentText, jobBytesText, jobElapsedText,
  jobSpeedText, jobEtaText, jobIdleText, jobStatusLabel, jobMetaText
} from '../core/jobs.js'
import { icon } from '../ui/icons.js'
import { btn, iconBtn, progress, spinner, badge } from '../ui/kit.js'
import { emptyBlock, sectionCard } from './ui.js'
import { api as coreApi } from '../core/api.js'

// 状态标签与进度统一由 core/jobs.js 提供，这里只保留徽章配色。
const STATUS_TONE = {
  queued: { tone: 'warn', dot: 'warn' },
  running: { tone: 'info', dot: 'loading' },
  installing: { tone: 'info', dot: 'loading' },
  cancelling: { tone: 'warn', dot: 'warn' },
  done: { tone: 'ok', dot: 'ok' },
  failed: { tone: 'bad', dot: 'bad' },
  cancelled: { tone: '', dot: '' }
}
const LAUNCHER_TYPE = {
  install: '安装实例', pack: '整合包', repair: '修复文件', update: '更新模组', export: '导出整合包'
}
const EXPORT_FORMAT = { mrpack: 'Modrinth · .mrpack', zip: '通用 · .zip' }
const COMMUNITY_TYPE = { mod: '模组', resourcepack: '资源包', shader: '光影', modpack: '整合包', datapack: '数据包', servercore: '服务端核心' }
const LAUNCHER_ICON = { install: 'package-down', pack: 'archive', repair: 'shield', update: 'refresh', export: 'save' }
const COMMUNITY_ICON = { mod: 'puzzle', resourcepack: 'grid', shader: 'wand', modpack: 'archive', datapack: 'cube', servercore: 'chip' }

/** 下载任务行图标：有项目封面就显示封面，否则显示任务/内容类型图标。 */
function jobIcon(src, fallback, size = 15) {
  const tile = h('span', { class: 'lp-mod-icon' }, icon(fallback, { size }))
  const url = String(src || '').trim()
  if (!url) return tile
  const img = h('img', {
    src: url,
    alt: '',
    loading: 'lazy',
    decoding: 'async',
    referrerpolicy: 'no-referrer'
  })
  img.addEventListener('error', () => img.remove(), { once: true })
  tile.appendChild(img)
  return tile
}

/** 任务类型 → 中文标签（导出任务由服务端 pack-export 提供 type: 'export'）。 */
export function launcherTypeLabel(type) {
  return LAUNCHER_TYPE[type] || '任务'
}

const PACK_FILE = /\.(mrpack|zip)$/i

/**
 * 社区下载任务能否直接交给「新建实例 → 整合包」安装：
 * 已完成、类型是整合包、文件为 .mrpack / .zip。
 */
export function isInstallablePackJob(job) {
  if (!job || job.status !== 'done') return false
  if (String(job.meta?.type || '') !== 'modpack') return false
  return PACK_FILE.test(String(job.filename || job.path || ''))
}

/** 已下载整合包的绝对路径；缺少路径时用 dir + filename 拼出来，失败返回 ''。 */
export function packDownloadPath(job) {
  if (!isInstallablePackJob(job)) return ''
  const direct = String(job.path || '').trim()
  if (direct) return direct
  const dir = String(job.dir || '').trim().replace(/[\\/]+$/, '')
  const name = String(job.filename || '').trim()
  if (!dir || !name || /[\\/]$/.test(dir)) return ''
  return dir + (dir.includes('\\') ? '\\' : '/') + name
}

/** 导出任务完成后可打开的位置：优先输出目录，其次文件本身；非导出任务返回 ''。 */
export function exportJobTarget(job) {
  if (!job || job.type !== 'export') return ''
  return String(job.output || job.file || '')
}

/** 导出任务的格式 / 大小说明（其它任务返回 ''）。 */
export function exportJobSummary(job) {
  if (!job || job.type !== 'export') return ''
  const parts = []
  if (job.format) parts.push(EXPORT_FORMAT[job.format] || String(job.format))
  const size = Number(job.size) || 0
  if (size > 0) parts.push(fmtBytes(size))
  return parts.join(' · ')
}

/**
 * 合并启动器任务与独立导出任务：按 id 去重，导出任务统一标记 type: 'export'。
 * hiddenExports 用于「清理已完成」后本地隐藏导出任务。
 */
export function mergeLauncherJobs(jobs = [], exports = [], { hiddenExports = new Set() } = {}) {
  const merged = new Map()
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job?.id) merged.set(job.id, job)
  }
  for (const job of Array.isArray(exports) ? exports : []) {
    if (!job?.id || merged.has(job.id) || hiddenExports.has(job.id)) continue
    merged.set(job.id, { ...job, type: 'export' })
  }
  return [...merged.values()]
}

/**
 * 进度条的取值与配色（纯函数）。
 * value 为 0–100，null 表示服务端没有真实进度，只有这时才显示不确定动画。
 */
export function jobProgressView(job) {
  const value = jobProgress(job)
  const state = job?.status === 'done' ? 'ok' : job?.status === 'failed' ? 'bad' : ''
  return { value, state }
}

/**
 * 下载行底部摘要（纯函数）：字节、百分比、速度、耗时统一走 core/jobs.js。
 * - 运行中：字节 + 百分比 + 速度 + 已进行；
 * - 完成：字节 + 100% + 用时；
 * - 失败 / 取消：字节 + 终态百分比 + 用时/终态，绝不再出现「已进行」。
 */
export function jobRowSummary(job, now = Date.now()) {
  if (!job) return ''
  const parts = []
  const bytes = jobBytesText(job)
  if (bytes) parts.push(bytes)
  const pctText = jobPercentText(job)
  if (pctText) parts.push(pctText)
  const speed = jobSpeedText(job)
  if (speed) parts.push(speed)
  const eta = jobEtaText(job, now)
  if (eta) parts.push(eta)
  const elapsed = jobElapsedText(job, now)
  if (elapsed) parts.push(elapsed)
  const idle = jobIdleText(job, now)
  if (idle) parts.push(idle)
  if (isFinishedJob(job) && job.status !== 'done') parts.push(jobStatusLabel(job))
  if (!parts.length) return jobMetaText(job, now) || jobStatusLabel(job)
  return parts.join(' · ')
}

function toneOf(job) {
  return STATUS_TONE[job?.status] || STATUS_TONE.running
}

export function downloadRouteText(route, now = Date.now()) {
  if (!route?.host) return ''
  const hosts = [route.host]
  if (route.responseHost && route.responseHost !== route.host) hosts.push(route.responseHost)
  const parts = ['最近下载线路 ' + hosts.join(' → ')]
  if (route.bps > 0) parts.push('线路参考速度 ' + fmtBytes(route.bps) + '/s')
  if (route.lastSwitch) parts.push('最近切源 ' + route.lastSwitch)
  const seconds = Math.ceil((route.cooldownUntil - now) / 1000)
  if (route.limitedHost && seconds > 0) parts.push(`${route.limitedHost} 收到 HTTP 429，冷却 ${seconds} 秒`)
  return parts.join(' · ')
}

function communityLabel(job) {
  return COMMUNITY_TYPE[job?.meta?.type] || '文件'
}

/**
 * @param {{ api: import('./api.js').launcherApi, toast: Function, confirm: Function,
 *   openModal: Function, openPath: Function, showInstance: Function, reload: Function }} ctx
 */
export function createDownloadsView(ctx) {
  let active = null
  return {
    render(container) {
      if (!container?.isConnected) return
      active?.dispose()
      active = buildView(ctx, container)
    },
    destroy() { active?.dispose(); active = null },
    focus() { active?.refresh() },
    pause() { active?.pause() },
    resume() { active?.resume() }
  }
}

function buildView(ctx, container) {
  let disposed = false
  let timer = null
  let pollEpoch = 0
  let paused = true
  let pending = null
  let afterMutation = null
  let launcherJobs = []
  let communityJobs = []
  let errorText = ''
  let showFinished = true
  const logs = new Set()
  const isMounted = () => !disposed && container.isConnected
  const isVisible = () => isMounted() && !paused && !container.closest('[hidden]')
  // 导出任务可能由独立接口 /api/launcher/exports 提供；记录本地清理过的导出任务，
  // 避免「清理已完成」后它们又从独立接口回来。
  const clearedExports = new Set()
  // 服务端尚未接入导出接口时（404）停止重复请求，避免轮询刷错误。
  let exportsSupported = typeof ctx.api.exports === 'function'

  const launcherList = h('div', { class: 'lp-list lp-download-list' })
  const communityList = h('div', { class: 'lp-list lp-download-list' })
  const launcherRows = new Map()
  const communityRows = new Map()
  const launcherEmpty = emptyBlock('没有启动器任务', '新建实例、安装整合包或修复文件后，任务会出现在这里。', null, 'download')
  const communityEmpty = emptyBlock('没有资源下载', '在实例内容页或工作台下载模组、资源包、光影后，文件会出现在这里。', null, 'package-down')
  const launcherCount = h('span', { class: 'lp-hint' })
  const communityCount = h('span', { class: 'lp-hint' })
  const launcherSection = sectionCard({
    title: '启动器任务',
    subtitle: '实例安装、整合包、导出、文件修复与模组更新',
    actions: h('div', { class: 'lp-row-actions' }, launcherCount, iconBtn('refresh', { size: 13, label: '刷新', onClick: () => refresh(true) })),
    body: launcherList
  })
  const communitySection = sectionCard({
    title: '资源下载',
    subtitle: '模组、资源包、光影与服务端核心的文件下载',
    actions: h('div', { class: 'lp-row-actions' }, communityCount, iconBtn('refresh', { size: 13, label: '刷新', onClick: () => refresh(true) })),
    body: communityList
  })
  const finishSwitch = h('label', { class: 'lp-inline-check' },
    h('input', {
      type: 'checkbox', checked: true,
      onchange: () => { showFinished = finishSwitch.querySelector('input').checked; paint() }
    }),
    h('span', {}, '显示已完成')
  )
  const header = h('header', { class: 'lp-toolbar lp-downloads-head' },
    h('div', { class: 'lp-downloads-title' },
      h('span', { class: 'overline' }, 'Download Center'),
      h('h2', {}, '下载中心'),
      h('p', { class: 'lp-hint' }, '这里只显示下载与安装任务；已完成的任务可以直接打开对应文件夹或实例。')
    ),
    h('div', { class: 'lp-downloads-actions' },
      finishSwitch,
      btn('安装整合包', { size: 'sm', iconName: 'archive', onClick: () => ctx.openPackInstaller?.() }),
      btn('清理已完成', { size: 'sm', iconName: 'trash', onClick: () => clearFinished() }),
      btn('刷新', { size: 'sm', iconName: 'refresh', onClick: () => refresh(true) })
    )
  )
  const errorBox = h('div', { class: 'lp-main-error', style: { display: 'none' } })
  const root = h('div', { class: 'lp-downloads' }, header, errorBox, launcherSection, communitySection)
  container.appendChild(root)

  function setError(text = '') {
    if (errorText === text) return
    errorText = text
    errorBox.style.display = text ? '' : 'none'
    clear(errorBox)
    if (text) {
      errorBox.append(icon('warning', { size: 20 }), h('b', {}, '读取下载任务失败'), h('p', {}, text),
        btn('重试', { variant: 'primary', onClick: () => refresh(true) }))
    }
  }

  async function openLauncherLog(job) {
    const pre = h('pre', { class: 'lp-job-log', role: 'log' }, '正在读取任务日志…')
    let after = 0
    let logTimer = null
    let busy = false
    let closed = false
    let watching = true
    const fetchJob = job.type === 'export' && typeof ctx.api.exportJob === 'function'
      ? () => ctx.api.exportJob(job.id, after)
      : () => ctx.api.job(job.id, after)
    const watch = {
      close: () => modal?.close?.(),
      pause() { clearTimeout(logTimer); logTimer = null },
      resume: () => { if (watching) void tick() }
    }
    const modal = ctx.openModal({
      title: `任务日志 · ${job.name || job.id}`,
      size: 'xl',
      body: pre,
      buttons: [{ label: '关闭', class: 'btn-ghost' }],
      onClose: () => { closed = true; watch.pause(); logs.delete(watch) }
    })
    if (!closed) logs.add(watch)
    async function tick() {
      if (closed || busy || !isVisible()) return
      busy = true
      try {
        const data = await fetchJob()
        if (closed || !isVisible()) return
        const lines = data?.logs || []
        if (lines.length) {
          after = Math.max(after, ...lines.map((line) => Number(line.seq) || 0))
          const text = lines.map((line) => `[${line.t || ''}] ${line.text}`).join('\n')
          pre.textContent = (pre.textContent === '正在读取任务日志…' ? '' : pre.textContent + '\n') + text
          pre.scrollTop = pre.scrollHeight
        }
        watching = !isFinishedJob(data || job)
      } catch (error) {
        if (closed || !isVisible()) return
        pre.textContent = '读取日志失败：' + error.message
        watching = false
      } finally {
        busy = false
        if (!closed && watching && isVisible()) logTimer = setTimeout(tick, 1000)
      }
    }
    await tick()
    return modal
  }

  function openCommunityLog(job) {
    const text = [job.installLog, job.error].filter(Boolean).join('\n') || '（这个任务没有额外日志）'
    ctx.openModal({
      title: `下载详情 · ${job.title || job.filename || job.id}`,
      size: 'lg',
      body: h('div', { class: 'lp-download-detail' },
        h('div', { class: 'lp-kv' }, h('span', {}, '文件'), h('b', { title: job.path || '' }, job.filename || '—')),
        h('div', { class: 'lp-kv' }, h('span', {}, '保存位置'), h('b', { title: job.dir || '' }, job.dir || '—')),
        h('div', { class: 'lp-kv' }, h('span', {}, '类型'), h('b', {}, communityLabel(job))),
        h('div', { class: 'lp-kv' }, h('span', {}, '来源'), h('b', {}, job.meta?.source || '—')),
        h('pre', { class: 'lp-job-log' }, text)),
      buttons: [
        { label: '打开文件夹', class: 'btn', onClick: () => openFolder(job) },
        { label: '关闭', class: 'btn-ghost' }
      ]
    })
  }

  function openFolder(job) {
    const target = job.path || job.dir || ''
    if (!target) { ctx.toast('没有可打开的下载位置', 'warn'); return }
    ctx.openPath(target)
  }

  function openExportFolder(job) {
    const target = exportJobTarget(job)
    if (!target) { ctx.toast('没有可打开的导出位置，请到启动器 exports 目录查看', 'warn'); return }
    ctx.openPath(target)
  }

  async function cancelLauncher(job) {
    if (!(await ctx.confirm(cancelJobMessage(job), { title: '取消任务', danger: true, okText: '取消任务' }))) return
    try {
      if (job.type === 'export' && typeof ctx.api.cancelExport === 'function') await ctx.api.cancelExport(job.id)
      else await ctx.api.cancelJob(job.id)
      await refreshAfterMutation()
    } catch (e) { ctx.toast('取消失败：' + e.message, 'err') }
  }

  async function cancelCommunity(job) {
    if (!(await ctx.confirm(`取消下载「${job.title || job.filename || job.id}」？`, { title: '取消下载', danger: true, okText: '取消下载' }))) return
    try {
      await coreApi.post('/api/community/jobs/cancel', { id: job.id })
      await refreshAfterMutation()
    } catch (e) { ctx.toast('取消失败：' + e.message, 'err') }
  }

  function launcherRow(job, instanceVisible) {
    const tone = toneOf(job)
    const bar = progress(null, { className: 'lp-job-bar' })
    const actions = h('div', { class: 'lp-row-actions' })
    if (isActiveJob(job)) actions.appendChild(btn('取消', { size: 'xs', variant: 'danger', onClick: () => cancelLauncher(job) }))
    if (job.type === 'export' && job.status === 'done' && exportJobTarget(job)) {
      actions.appendChild(btn('打开所在文件夹', {
        size: 'xs', variant: 'primary', iconName: 'folder-open', onClick: () => openExportFolder(job)
      }))
    }
    // 只有实例真的在列表里（安装完成 / 修复中的已有实例）才给入口：
    // 安装中的实例要等任务结束才进列表，失败实例会被服务端删掉。
    if (instanceVisible) actions.appendChild(btn('打开实例', { size: 'xs', variant: job.status === 'done' ? 'primary' : 'ghost', iconName: 'arrow-right', onClick: () => ctx.showInstance?.(job.instanceId) }))
    actions.appendChild(iconBtn('terminal', { size: 13, label: '查看任务日志', onClick: () => openLauncherLog(job) }))
    const iconName = LAUNCHER_ICON[job.type] || 'download'
    const detail = h('div', { class: 'lp-hint' })
    const summary = h('div', { class: 'lp-hint mono' })
    const route = h('div', { class: 'lp-hint', hidden: true })
    const el = h('div', { class: 'lp-row lp-download-row' },
      jobIcon(job.icon, iconName),
      h('div', { class: 'lp-mod-main' },
        h('div', { class: 'lp-mod-title' },
          h('b', { title: job.file || job.name || job.id }, job.name || job.id),
          badge(launcherTypeLabel(job.type), job.type === 'export' ? 'accent' : 'info'),
          badge(jobStatusLabel(job), tone.tone)),
        detail,
        job.status === 'failed' && job.error ? h('div', { class: 'lp-hint bad', title: job.error }, job.error) : null,
        bar.el,
        summary, route),
      actions)
    return { el, bar, summary, detail, route }
  }

  function communityRow(job) {
    const tone = toneOf(job)
    const bar = progress(null, { className: 'lp-job-bar' })
    const installPath = packDownloadPath(job)
    const actions = h('div', { class: 'lp-row-actions' })
    if (isActiveJob(job) && job.meta?.source !== 'pack-converter') {
      actions.appendChild(btn('取消', { size: 'xs', variant: 'danger', onClick: () => cancelCommunity(job) }))
    }
    if (job.canRetry) {
      const retry = btn('重试', { size: 'xs', onClick: async () => {
        retry.disabled = true
        try {
          await coreApi.post('/api/community/jobs/retry', { id: job.id })
          await refreshAfterMutation()
        } catch (error) {
          ctx.toast('重试失败：' + error.message, 'err')
        } finally {
          retry.disabled = false
        }
      } })
      actions.appendChild(retry)
    }
    // 整合包下载完成后可以直接部署：带着本地文件跳到「新建实例 → 整合包」并自动开始安装。
    if (installPath) {
      actions.appendChild(btn('安装到新实例', {
        size: 'xs', variant: 'primary', iconName: 'archive',
        title: '用这个整合包创建独立实例',
        onClick: () => ctx.installPackFromDownload?.(job, installPath)
      }))
    }
    if (job.status === 'done') actions.appendChild(btn('打开文件夹', { size: 'xs', variant: installPath ? 'ghost' : 'primary', iconName: 'folder-open', onClick: () => openFolder(job) }))
    actions.appendChild(iconBtn('info', { size: 13, label: '下载详情', onClick: () => openCommunityLog(job) }))
    const summary = h('div', { class: 'lp-hint mono' })
    const el = h('div', { class: 'lp-row lp-download-row' },
      jobIcon(job.meta?.icon, COMMUNITY_ICON[job.meta?.type] || 'download'),
      h('div', { class: 'lp-mod-main' },
        h('div', { class: 'lp-mod-title' },
          h('b', { title: job.title || job.filename || job.id }, job.title || job.filename || job.id),
          badge(communityLabel(job), 'accent'),
          badge(jobStatusLabel(job), tone.tone)),
        h('div', { class: 'lp-hint mono', title: job.dir || '' }, job.filename || job.path || '—'),
        job.status === 'failed' && job.error ? h('div', { class: 'lp-hint bad', title: job.error }, job.error) : null,
        bar.el,
        summary),
      actions)
    return { el, bar, summary }
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text
  }

  function paintRows(list, rows, jobs, empty, instanceIds, now) {
    const ids = new Set(jobs.map((job) => job.id))
    for (const [id, row] of rows) {
      if (ids.has(id)) continue
      row.el.remove()
      rows.delete(id)
    }
    if (!jobs.length) {
      if (list.firstElementChild !== empty) list.replaceChildren(empty)
      return
    }
    if (!rows.size) list.replaceChildren()
    let before = list.firstElementChild
    for (const job of jobs) {
      const instanceVisible = instanceIds?.has(job.instanceId) === true
      // 进度、线路和耗时单独更新，保留行上的按钮焦点与封面。
      const fields = instanceIds
        ? [job.status, job.type, job.name, job.icon, job.file, job.output, job.error, job.instanceId, instanceVisible]
        : [job.status, job.title, job.filename, job.path, job.dir, job.error, job.installLog, job.meta?.type, job.meta?.icon, job.meta?.source]
      const previous = rows.get(job.id)
      let row = previous
      if (!row || fields.some((value, index) => value !== row.fields[index])) {
        row = instanceIds ? launcherRow(job, instanceVisible) : communityRow(job)
        row.fields = fields
        rows.set(job.id, row)
      }
      if (row.el !== before) list.insertBefore(row.el, before)
      if (previous && previous !== row) previous.el.remove()
      before = row.el.nextElementSibling

      const { value, state } = jobProgressView(job)
      if (row.value !== value) { row.bar.set(value); row.value = value }
      if (row.state !== state) { row.bar.state(state); row.state = state }
      const summary = jobRowSummary(job, now)
      setText(row.summary, instanceIds ? [summary, exportJobSummary(job)].filter(Boolean).join(' · ') : summary)
      if (row.detail) {
        setText(row.detail, [job.phase, job.detail].filter(Boolean).join(' · ') || '准备中…')
        const text = downloadRouteText(job.route, now)
        setText(row.route, text)
        if (row.route.hidden === !!text) row.route.hidden = !text
      }
    }
  }

  function paint() {
    const launcher = showFinished ? launcherJobs : launcherJobs.filter(isActiveJob)
    const community = showFinished ? communityJobs : communityJobs.filter(isActiveJob)
    setText(launcherCount, `${launcher.filter(isActiveJob).length} 进行中 · ${launcher.length} 个任务`)
    setText(communityCount, `${community.filter(isActiveJob).length} 进行中 · ${community.length} 个下载`)
    const instanceIds = new Set((ctx.getState?.()?.instances || []).map((item) => item.id))
    const now = Date.now()
    paintRows(launcherList, launcherRows, launcher, launcherEmpty, instanceIds, now)
    paintRows(communityList, communityRows, community, communityEmpty, null, now)
  }

  function refresh(showLoading = false) {
    if (!isVisible()) return
    if (pending) return pending
    if (showLoading && !launcherList.firstElementChild && !communityList.firstElementChild) {
      launcherList.appendChild(h('div', { class: 'lp-tab-loading' }, spinner(12), '正在读取…'))
      communityList.appendChild(h('div', { class: 'lp-tab-loading' }, spinner(12), '正在读取…'))
    }
    pending = loadJobs(pollEpoch, showLoading).catch((error) => {
      if (isVisible()) setError(error.message)
    }).finally(() => { pending = null })
    return pending
  }

  async function loadJobs(epoch, fresh = false) {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => ctx.api.jobs(fresh)),
      Promise.resolve().then(() => typeof ctx.api.communityJobs === 'function'
        ? ctx.api.communityJobs(fresh) : coreApi.get('/api/community/jobs')),
      exportsSupported ? Promise.resolve().then(() => ctx.api.exports()) : null
    ])
    if (!isVisible() || epoch !== pollEpoch) return
    const [launcher, community, exports] = results
    if (exports.status === 'rejected' && (exports.reason?.status === 404 || /404/.test(exports.reason?.message || ''))) {
      exportsSupported = false
    }
    const jobTime = (job) => Number(job?.startedAt) || Number(job?.createdAt) || 0
    if (launcher.status === 'fulfilled' || Array.isArray(exports.value?.items)) {
      const installs = launcher.status === 'fulfilled' ? launcher.value?.items : launcherJobs.filter(job => job.type !== 'export')
      const exported = exports.value?.items ?? launcherJobs.filter(job => job.type === 'export')
      launcherJobs = mergeLauncherJobs(installs, exported, { hiddenExports: clearedExports })
        .sort((a, b) => jobTime(b) - jobTime(a))
    }
    if (community.status === 'fulfilled') {
      communityJobs = (Array.isArray(community.value?.items) ? community.value.items : [])
        .slice().sort((a, b) => jobTime(b) - jobTime(a))
    }
    const failures = [
      launcher.status === 'rejected' && '启动器任务：' + (launcher.reason?.message || '读取失败'),
      community.status === 'rejected' && '资源下载：' + (community.reason?.message || '读取失败')
    ].filter(Boolean)
    setError(failures.join(' · '))
    paint()
  }

  function refreshAfterMutation() {
    if (!pending) return refresh(true)
    // 正在读取的快照可能早于取消或清理完成，等待它结束后再读取一次。
    if (!afterMutation) {
      afterMutation = pending.then(() => {
        afterMutation = null
        return refresh(true)
      })
    }
    return afterMutation
  }

  async function clearFinished() {
    const finishedJobs = launcherJobs.filter((job) => isFinishedJob(job))
    const finishedLauncher = finishedJobs.length
    const finishedCommunity = communityJobs.filter((job) => isFinishedJob(job)).length
    if (!finishedLauncher && !finishedCommunity) { ctx.toast('没有已完成的任务', 'info'); return }
    if (!(await ctx.confirm(`清理 ${finishedLauncher + finishedCommunity} 个已完成任务？下载的文件不会被删除。`, { title: '清理已完成', okText: '清理' }))) return
    try {
      for (const job of finishedJobs) if (job.type === 'export') clearedExports.add(job.id)
      if (finishedLauncher) await ctx.api.clearJobs()
      if (finishedCommunity) await coreApi.post('/api/community/jobs/clear-finished', {})
      await refreshAfterMutation()
      ctx.toast('已清理完成的任务', 'ok')
    } catch (e) { ctx.toast('清理失败：' + e.message, 'err') }
  }

  function pause() {
    if (paused) return
    paused = true
    pollEpoch++
    clearInterval(timer)
    timer = null
    for (const watch of logs) watch.pause()
  }

  function resume() {
    if (!paused || !isMounted() || container.closest('[hidden]')) return
    paused = false
    void refreshAfterMutation()
    for (const watch of logs) watch.resume()
    timer = setInterval(() => {
      if (!isMounted()) dispose()
      else void refresh()
    }, 1500)
  }

  function dispose() {
    if (disposed) return
    pause()
    disposed = true
    for (const watch of logs) watch.close()
    logs.clear()
    root.remove()
  }

  resume()
  return { refresh, pause, resume, dispose }
}
