// 启动器下载器 —— 校验、镜像回退、测速选源、多线程分段、并发池、取消。
//
// 关键点：
//  - 先写临时文件，校验 SHA-1 / 长度通过后才改名，断电不会留下半个 JAR；
//  - 已存在的文件在 verify 开启时重新算 SHA-1，避免用户手动替换成坏文件；
//  - 自动模式下先测速，再决定走 BMCLAPI 还是官方源（失败自动回退另一个）；
//  - ≥4 MB 的文件用 Range 分段并发下载，和 PCL / HMCL 一样吃满带宽；
//  - 30 秒没有收到数据即中止并重试，避免“卡在 0%”的假死。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { httpFetch } from '../http.js'
import { openPackResume } from './pack-resume.js'
import { cooldownUntil, hostOf, knownSpeed, markRateLimited, pickFastestSource as pickFastestSourceRaw, rankCandidates, recordSample } from './source-select.js'

const STALL_MS = 30000
// 小于这个大小的文件分段反而更慢（建立连接的成本高于并行收益）。
const SEGMENT_MIN_BYTES = 4 * 1024 * 1024
const CHUNK_MIN = 1024 * 1024
const CHUNK_MAX = 8 * 1024 * 1024
const MAX_THREADS = 16
// 很多 CDN 会按单条连接限速（实测 Modrinth CDN 单连接约 50 KB/s）。
// 用户设置的是“起始连接数”，下载过程中会在慢速时自动加连接，最多到这里。
const MAX_ADAPTIVE_THREADS = 32
const ADAPTIVE_GROW_MS = 2500
const ADAPTIVE_TARGET_BPS = 1.5 * 1024 * 1024
const PROBE_BYTES = 256 * 1024
const PROBE_TIMEOUT = 6000
const RANGE_PROBE_TIMEOUT = 15000

// 单流、分段和探测共享连接数。冷却中的源让出队列位置，其他源仍可继续。
const MAX_ACTIVE_REQUESTS = 96
let activeRequests = 0
let wakeRequests
const requestWaiters = []

function dispatchRequests() {
  clearTimeout(wakeRequests)
  wakeRequests = null
  const now = Date.now()
  let nextWake = Infinity
  for (let index = 0; activeRequests < MAX_ACTIVE_REQUESTS && index < requestWaiters.length;) {
    const next = requestWaiters[index]
    const until = cooldownUntil(next.url, now)
    if (until) {
      nextWake = Math.min(nextWake, until)
      index++
      continue
    }
    requestWaiters.splice(index, 1)
    next.signal?.removeEventListener('abort', next.onAbort)
    activeRequests++
    next.resolve(() => {
      activeRequests--
      dispatchRequests()
    })
  }
  if (activeRequests < MAX_ACTIVE_REQUESTS && Number.isFinite(nextWake)) {
    wakeRequests = setTimeout(dispatchRequests, Math.min(2 ** 31 - 1, Math.max(1, nextWake - Date.now())))
  }
}

function acquireRequestSlot(url, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('已取消'))
  return new Promise((resolve, reject) => {
    const waiter = { url, resolve, signal, onAbort: null }
    waiter.onAbort = () => {
      const index = requestWaiters.indexOf(waiter)
      if (index >= 0) requestWaiters.splice(index, 1)
      reject(signal.reason || new Error('已取消'))
      dispatchRequests()
    }
    signal?.addEventListener('abort', waiter.onAbort, { once: true })
    requestWaiters.push(waiter)
    dispatchRequests()
  })
}

async function fetchDownload(url, options) {
  const response = await httpFetch(url, options)
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after')
    markRateLimited(url, { retryAfter })
    if (response.url) markRateLimited(response.url, { retryAfter })
    dispatchRequests()
  }
  return response
}

function createDigests(algorithms) {
  return algorithms.map((algorithm) => [algorithm, crypto.createHash(algorithm)])
}

function digestRequirements({ sha1, hashes }) {
  const expected = { ...hashes }
  if (sha1) expected.sha1 = sha1
  return Object.entries(expected).filter(([algorithm, value]) => (
    ['sha1', 'sha256', 'sha512'].includes(algorithm) && typeof value === 'string' && value
  ))
}

function finishDigests(hashes) {
  return Object.fromEntries(hashes.map(([algorithm, hash]) => [algorithm, hash.digest('hex')]))
}

async function fileDigests(file, algorithms, signal) {
  const hashes = createDigests(algorithms)
  for await (const chunk of fs.createReadStream(file, { signal: signal ?? undefined })) {
    for (const [, hash] of hashes) hash.update(chunk)
  }
  return finishDigests(hashes)
}

export async function sha1File(file) {
  return (await fileDigests(file, ['sha1'])).sha1
}

export async function fileExists(file) {
  try { return (await fsp.stat(file)).isFile() } catch { return false }
}

async function reuseExisting(target, { sha1, hashes, size = 0, verify = true, onProgress, signal } = {}) {
  let stat
  try { stat = await fsp.stat(target) } catch { return null }
  if (!stat.isFile()) return null
  const expected = digestRequirements({ sha1, hashes })
  if (size > 0 && stat.size !== size && !(expected.length && verify)) return null
  if (expected.length && verify) {
    const digests = await fileDigests(target, expected.map(([algorithm]) => algorithm), signal)
    if (expected.some(([algorithm, value]) => digests[algorithm] !== String(value).toLowerCase())) return null
  }
  onProgress?.({ received: stat.size, total: stat.size, cached: true, restored: stat.size })
  return { cached: true, size: stat.size }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'))
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('已取消')) }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function stallGuard(signal) {
  const controller = new AbortController()
  let lastAt = Date.now()
  const timer = setInterval(() => {
    if (Date.now() - lastAt > STALL_MS) controller.abort(new Error('下载超时：30 秒没有收到数据'))
  }, 1000)
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch() { lastAt = Date.now() },
    close() { clearInterval(timer) }
  }
}

/** 分段下载时服务器忽略了 Range（返回 200）——退化成单连接重下。 */
class RangeUnsupported extends Error {}

/** HTTP 429：并发太高 / 触发镜像限流。单连接重试通常还能继续。 */
class RateLimited extends Error {
  constructor(message = 'HTTP 429（请求过于频繁，已自动降速）') {
    super(message)
    this.rateLimited = true
    this.status = 429
  }
}

/**
 * 测速：读取最多 `bytes` 字节就断开，按「收到字节 / 耗时」估算这条线路的吞吐。
 * 探测本身就是一次真实请求，所以对不支持 Range 的服务器也不会误判。
 */
export async function probeUrl(url, { signal, bytes = PROBE_BYTES, timeout = PROBE_TIMEOUT } = {}) {
  const release = await acquireRequestSlot(url, signal)
  const limit = Math.max(1, Number(bytes) || PROBE_BYTES)
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let reader = null
  let received = 0
  try {
    const response = await fetchDownload(url, {
      headers: { Range: `bytes=0-${limit - 1}` },
      signal: combined,
      redirect: 'follow'
    })
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel?.().catch(() => {})
      return null
    }
    reader = response.body?.getReader?.() || null
    if (!reader) return null
    while (received < limit) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.length
    }
    return { bytes: received, ms: Math.max(1, Date.now() - started) }
  } catch {
    // 超时也保留已经收到的字节：0.2 MB/s 的线路本来就跑不完 256 KB。
    return received > 0 ? { bytes: received, ms: Math.max(1, Date.now() - started) } : null
  } finally {
    clearTimeout(timer)
    try { await reader?.cancel?.() } catch {}
    release()
  }
}

/** `Range: bytes=0-0` 探测：总长度 + 是否支持分段。只用于确实需要分段的大文件。 */
async function probeRange(url, { signal, headers = {}, timeout = RANGE_PROBE_TIMEOUT } = {}) {
  const release = await acquireRequestSlot(url, signal)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    const response = await fetchDownload(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity', Range: 'bytes=0-0' },
      signal: combined,
      redirect: 'follow'
    })
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(response.headers.get('content-range') || '')
    const total = match ? Number(match[1]) : Number(response.headers.get('content-length')) || 0
    const ranges = response.status === 206 && Boolean(match)
    const ok = response.ok || response.status === 206
    await response.body?.cancel?.().catch(() => {})
    if (response.status === 429) throw new RateLimited()
    return { ok, ranges, total: Number.isFinite(total) ? total : 0 }
  } catch (error) {
    if (signal?.aborted || error.rateLimited) throw signal?.reason || error
    return { ok: false, ranges: false, total: 0 }
  } finally {
    clearTimeout(timer)
    release()
  }
}

/** 单连接下载：写到临时文件的当前位置，边下边报进度。 */
async function downloadSingle({ url, partial, signal, headers = {}, size = 0, algorithms, onProgress, maxBytes, onResponse }) {
  const release = await acquireRequestSlot(url, signal)
  const watchdog = stallGuard(signal)
  const combined = watchdog.signal
  let handle = null
  try {
    const response = await fetchDownload(url, { signal: combined, headers, redirect: 'follow' })
    if (!response.ok) {
      const error = response.status === 429 ? new RateLimited() : new Error(`HTTP ${response.status}`)
      error.status = response.status
      await response.body?.cancel?.().catch(() => {})
      throw error
    }
    onResponse?.(response.url)
    const declared = Number(size || response.headers.get('content-length')) || 0
    if (declared > maxBytes) throw new Error('文件超过允许的大小')
    handle = await fsp.open(partial, 'w')
    const hashes = createDigests(algorithms)
    let received = 0
    if (response.body) {
      for await (const chunk of response.body) {
        if (combined.aborted) throw combined.reason || new Error('已取消')
        watchdog.touch()
        received += chunk.length
        if (received > maxBytes) throw new Error('文件超过允许的大小')
        await handle.writeFile(chunk)
        for (const [, hash] of hashes) hash.update(chunk)
        onProgress?.({ received, total: declared || Number(size) || 0, restored: 0 })
      }
    }
    return { received, total: declared || Number(size) || received, digests: finishDigests(hashes) }
  } catch (error) {
    if (!error.rateLimited && !signal?.aborted) recordSample(url, { failed: true, status: error?.status || 0 })
    throw error
  } finally {
    watchdog.close()
    release()
    if (handle) await handle.close().catch(() => {})
  }
}

/** 把一块数据完整写到文件指定偏移：write() 理论上可能只写一部分。 */
async function writeAll(handle, buffer, position) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset)
    if (!bytesWritten) throw new Error('写入磁盘失败')
    offset += bytesWritten
  }
}

/**
 * 分段下载：把文件切成 1–8 MB 的块，用 N 个连接并行取块并写入指定偏移。
 * 块是动态领取的（谁先完成谁拿下一块），慢连接不会拖住整条尾巴。
 *
 * 很多 CDN 按“单连接”限速，固定 4 条连接仍然只有 200 KB/s。这里在下载
 * 过程中按 2.5 秒采样：总吞吐低于 1.5 MB/s 就逐步加连接，最多 32 条；
 * 单流、分段和下载探测共用进程内连接预算。
 */
async function downloadRanged({ url, partial, total, threads, signal, headers = {}, onProgress, maxBytes, onResponse, resume, probeFirst = false }) {
  const initial = Math.max(1, Math.min(MAX_THREADS, Number(threads) || 1))
  const cap = initial <= 1
    ? 1
    : Math.max(initial, Math.min(MAX_ADAPTIVE_THREADS, Math.ceil(total / CHUNK_MIN)))
  // 块数至少 32 个，给后续增加连接留出余量；大文件仍用 8 MB 块控制请求数。
  const wantedChunks = resume ? 64 : Math.max(32, initial * 4)
  const chunkSize = Math.max(CHUNK_MIN, Math.min(CHUNK_MAX, Math.ceil(total / wantedChunks)))
  const chunkCount = Math.ceil(total / chunkSize)
  const handle = await fsp.open(partial, 'w')
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  let received = 0
  let restored = 0
  let nextIndex = 0
  let active = 0
  let workersWanted = probeFirst ? 1 : initial
  let failure = null
  let settled = false
  let finishDownload = null
  const finished = new Promise((resolve) => { finishDownload = resolve })

  const finishIfIdle = () => {
    if (!settled && active === 0 && (failure || nextIndex >= chunkCount)) {
      settled = true
      finishDownload()
    }
  }

  const runChunk = async ({ start, end }) => {
    let expected = end - start + 1
    if (resume && await resume.restore(partial, start, end, combined)) {
      restored += expected
      received += expected
      onProgress?.({ received, total, restored })
      return
    }
    const release = await acquireRequestSlot(url, combined)
    const watchdog = stallGuard(combined)
    try {
      const response = await fetchDownload(url, {
        headers: { ...headers, 'Accept-Encoding': 'identity', Range: `bytes=${start}-${end}` },
        signal: watchdog.signal,
        redirect: 'follow'
      })
      const whole = response.status === 200 && probeFirst && start === 0
      if (response.status === 200 && !whole) {
        await response.body?.cancel?.().catch(() => {})
        throw new RangeUnsupported('服务器不支持分段下载')
      }
      if (!response.ok && response.status !== 206) {
        const error = response.status === 429 ? new RateLimited() : new Error(`HTTP ${response.status}`)
        error.status = response.status
        await response.body?.cancel?.().catch(() => {})
        throw error
      }
      if (whole) {
        nextIndex = chunkCount
        expected = Number(response.headers.get('content-length')) || 0
        total = expected
        if (expected > maxBytes) {
          await response.body?.cancel?.().catch(() => {})
          throw new Error('文件超过允许的大小')
        }
      } else {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') || '')
        if (response.status !== 206 || !range || Number(range[1]) !== start || Number(range[2]) !== end || Number(range[3]) !== total) {
          await response.body?.cancel?.().catch(() => {})
          throw new RangeUnsupported('服务器返回的范围与请求不一致')
        }
        if (probeFirst && start === 0) {
          workersWanted = initial
          launch()
        }
      }
      onResponse?.(response.url)
      onResponse = null
      const reader = response.body?.getReader?.()
      if (!reader) throw new Error('下载流不可用')
      let pos = start
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (expected && pos - start + value.length > expected) throw new Error('响应数据超过请求范围')
        watchdog.signal.throwIfAborted()
        await writeAll(handle, value, pos)
        pos += value.length
        received += value.length
        watchdog.touch()
        if (received > maxBytes) throw new Error('文件超过允许的大小')
        onProgress?.({ received, total, restored })
      }
      if (expected && pos - start !== expected) throw new Error(`下载不完整（${pos - start} / ${expected} 字节）`)
      if (whole && !total) total = received
    } finally {
      watchdog.close()
      release()
    }
    if (resume) await resume.save(partial, start, end, combined)
  }

  const launch = () => {
    if (failure) return
    while (active < workersWanted && nextIndex < chunkCount) {
      const start = nextIndex++ * chunkSize
      const end = start + Math.min(chunkSize, total - start) - 1
      active++
      runChunk({ start, end }).then(() => {
        active--
        launch()
        finishIfIdle()
      }, (error) => {
        active--
        if (!failure) {
          failure = error
          abort.abort(error)
        }
        finishIfIdle()
      })
    }
    finishIfIdle()
  }

  let sampleBytes = 0
  let sampleAt = Date.now()
  const grow = setInterval(() => {
    if (failure || nextIndex >= chunkCount || (probeFirst && workersWanted === 1)) return
    const nowAt = Date.now()
    const elapsed = Math.max(0.5, (nowAt - sampleAt) / 1000)
    const networkBytes = received - restored
    const speed = (networkBytes - sampleBytes) / elapsed
    sampleBytes = networkBytes
    sampleAt = nowAt
    if (speed >= ADAPTIVE_TARGET_BPS || workersWanted >= cap) return
    workersWanted = Math.min(cap, workersWanted + Math.max(2, Math.ceil(workersWanted / 2)))
    launch()
  }, ADAPTIVE_GROW_MS)
  grow.unref?.()

  try {
    launch()
    await finished
    if (failure) throw failure
    if (received !== total) throw new Error(`分段下载不完整（${received} / ${total} 字节）`)
    return { received, total, restored }
  } catch (error) {
    abort.abort(error)
    if (!error.rateLimited && !(error instanceof RangeUnsupported) && !signal?.aborted) {
      recordSample(url, { failed: true, status: error?.status || 0 })
    }
    throw error
  } finally {
    clearInterval(grow)
    await handle.close().catch(() => {})
  }
}

/**
 * Download one URL to a file with hash/size verification.
 *
 * @param {object} options
 * @param {number} [options.threads] 大文件分段线程数（1 = 单连接）
 * @param {number} [options.expectedSize] 调用方已知的文件大小（只用于判断是否分段）
 * @returns {Promise<{cached:boolean,size:number}>}
 */
export async function fetchToFile(url, target, options = {}) {
  const existing = await reuseExisting(target, options)
  return existing ?? downloadToFile(url, target, options)
}

async function downloadToFile(url, target, {
  sha1 = '',
  hashes,
  size = 0,
  expectedSize = 0,
  signal,
  retries = 0,
  maxBytes = 2 * 1024 ** 3,
  onProgress,
  onSource,
  resumeDir,
  headers = {},
  threads = 1,
  retryRateLimit = true
} = {}) {
  await fsp.mkdir(path.dirname(target), { recursive: true })
  const host = onSource ? hostOf(url) : ''
  onSource?.({ host })
  let responseHost = ''
  const onResponse = onSource && ((responseUrl) => {
    responseHost = hostOf(responseUrl) || host
    onSource({ host, responseHost, bps: knownSpeed(url) || 0 })
  })
  const wantThreads = Math.max(1, Math.min(MAX_THREADS, Number(threads) || 1))
  const hint = Math.max(0, Number(expectedSize) || 0)
  const expected = digestRequirements({ sha1, hashes })
  const algorithms = expected.map(([algorithm]) => algorithm)
  // 优先保留旧版本已写好的 SHA-1 检查点，只有强哈希时也能断点恢复。
  const resumeHash = expected.find(([algorithm, value]) => algorithm === 'sha1' && /^[a-f0-9]{40}$/i.test(value))?.[1]
    || expected.find(([algorithm, value]) => algorithm === 'sha512' && /^[a-f0-9]{128}$/i.test(value))?.[1]
  let lastError = null
  let resume = null
  for (let attempt = 0; attempt <= Math.max(0, Number(retries) || 0); attempt++) {
    const partial = `${target}.part-${resumeDir ? process.pid + '-' : ''}${crypto.randomUUID()}`
    const downloadOnce = async (modeThreads, allowResume = true) => {
      let known = hint || Number(size) || 0
      let outcome = null
      // 只有「已知是大文件」或「大小未知」时才值得多花一次 Range 探测：
      // 素材索引里成百上千的小文件直接单连接，省下探测请求。
      const resumable = allowResume && resumeDir && resumeHash
      if (modeThreads > 1 && !resumable && Number(size) >= SEGMENT_MIN_BYTES && size <= maxBytes) {
        try {
          outcome = await downloadRanged({
            url, partial, total: Number(size), threads: modeThreads, signal, headers,
            onProgress, maxBytes, onResponse, probeFirst: true
          })
        } catch (error) {
          if (!(error instanceof RangeUnsupported)) throw error
          await fsp.rm(partial, { force: true }).catch(() => {})
        }
      } else if ((modeThreads > 1 || resumable) && (known === 0 || known >= SEGMENT_MIN_BYTES)) {
        const head = await probeRange(url, { signal, headers })
        if (head.ranges && head.total >= SEGMENT_MIN_BYTES) {
          if (head.total > maxBytes) throw new Error('文件超过允许的大小')
          try {
            if (resumable) resume = await openPackResume(resumeDir, resumeHash, head.total)
            outcome = await downloadRanged({
              url, partial, total: head.total, threads: modeThreads, signal, headers, onProgress, maxBytes, onResponse, resume
            })
          } catch (error) {
            if (!(error instanceof RangeUnsupported)) throw error
            // 服务器 / 代理忽略了 Range：删掉半成品，退回单连接。
            await fsp.rm(partial, { force: true }).catch(() => {})
          }
        } else if (head.ok && head.total > 0) {
          known = head.total
        }
      }
      if (!outcome) {
        outcome = await downloadSingle({
          url, partial, signal, headers, size: known, algorithms, onProgress, maxBytes, onResponse
        })
      }
      return outcome
    }
    try {
      signal?.throwIfAborted()
      if (attempt > 0) await sleep(Math.min(10000, 700 * 2 ** (attempt - 1)), signal)
      const startedAt = Date.now()
      let outcome
      try {
        outcome = await downloadOnce(wantThreads)
      } catch (error) {
        // 有可用备用线路时直接回退；否则在同源冷却结束后降为单连接。
        if (error?.rateLimited && retryRateLimit && !signal?.aborted) {
          onSource?.({ host: hostOf(url), limited: true })
          await fsp.rm(partial, { force: true }).catch(() => {})
          outcome = await downloadOnce(1, false)
        } else {
          throw error
        }
      }
      signal?.throwIfAborted()
      // 有哈希时以哈希为准：清单里的 size 可能来自另一次上传，差几个字节
      // 并不代表内容不对。分段下载必须从磁盘再算一次，顺序与分块无关。
      if (expected.length) {
        const digests = outcome.digests ?? await fileDigests(partial, algorithms, signal)
        const mismatch = expected.find(([algorithm, value]) => digests[algorithm] !== String(value).toLowerCase())
        if (mismatch) {
          await resume?.clear()
          throw new Error(mismatch[0].replace(/^sha(\d+)$/, 'SHA-$1') + ' 校验失败')
        }
      } else if (size > 0 && outcome.received !== size) {
        throw new Error(`长度校验失败（${outcome.received} / ${size} 字节）`)
      }
      signal?.throwIfAborted()
      await fsp.rename(partial, target)
      await resume?.clear()
      recordSample(url, { bytes: outcome.received - (outcome.restored || 0), ms: Date.now() - startedAt })
      onSource?.({ host, responseHost, bps: knownSpeed(url) || 0 })
      return { cached: false, size: outcome.received }
    } catch (e) {
      lastError = e
      if (signal?.aborted) throw signal.reason || new Error('已取消')
      if (e?.rateLimited) onSource?.({ host: hostOf(url), limited: true })
      // 404/403 重试同一个地址没有意义；429 说明要换源或等一会儿，也不能原地重试。
      if (e?.rateLimited || /HTTP 40[134]/.test(e.message)) break
    } finally {
      if (signal?.reason?.code === 'JOB_CANCELLED') await resume?.clear()
      await fsp.rm(partial, { force: true }).catch(() => {})
    }
  }
  throw lastError || new Error('下载失败')
}

// 仅传递主机与受控原因，原始异常和 CDN 签名链接都不进入诊断数据。
export function mirrorFallback(previous, next, error) {
  let reason = '下载失败'
  if (Number(error?.status)) reason = `HTTP ${Number(error.status)}`
  else if (/校验/.test(error?.message || '')) reason = '文件校验失败'
  return { host: hostOf(next), previousHost: hostOf(previous), reason }
}

/**
 * Try a list of mirrors in order; each URL gets its own retry budget.
 *
 * `rankBySpeed`（自动源）会先用一次轻量测速决定顺序，失败后再回退到另一个源；
 * 显式选择官方 / BMCL 镜像时传 false，保持用户给的顺序。
 */
export async function downloadFromMirrors(urls, target, options = {}) {
  const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))]
  if (!list.length) throw new Error('没有可用的下载地址')
  const existing = await reuseExisting(target, options)
  if (existing) return existing
  let ordered = list
  if (list.length > 1 && options.rankBySpeed !== false) {
    try {
      ordered = await rankCandidates(list, { probe: probeUrl, signal: options.signal, size: options.size || options.expectedSize })
    } catch (error) {
      if (options.signal?.aborted) throw error
      ordered = list
    }
  }
  let lastError = null
  let previous = ''
  const remaining = [...ordered]
  while (remaining.length) {
    const available = remaining.findIndex((url) => !cooldownUntil(url))
    const index = available >= 0 ? available : remaining.reduce((best, url, candidate) => (
      cooldownUntil(url) < cooldownUntil(remaining[best]) ? candidate : best
    ), 0)
    const [url] = remaining.splice(index, 1)
    if (previous) options.onSource?.(mirrorFallback(previous, url, lastError))
    try {
      return await downloadToFile(url, target, {
        ...options,
        retries: previous ? 1 : (options.retries ?? 2),
        retryRateLimit: !remaining.some((candidate) => hostOf(candidate) !== hostOf(url) && !cooldownUntil(candidate))
      })
    } catch (e) {
      if (options.signal?.aborted) throw e
      lastError = e
      previous = url
    }
  }
  const name = path.basename(target)
  throw new Error(`${name} 下载失败：${lastError?.message || '未知错误'}`)
}

/**
 * 显式测速：用一个足够大的对象（例如素材索引里最大的音频）测出最快线路。
 * 返回 { url, speeds } —— speeds 供日志显示，方便用户理解为什么换了源。
 */
export async function pickFastestSource(urls, { signal } = {}) {
  const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean))]
  if (list.length < 2) return { url: list[0] || '', speeds: [] }
  const best = await pickFastestSourceRaw(list, { probe: probeUrl, signal })
  return {
    url: best,
    speeds: list.map((url) => ({ url, bps: knownSpeed(url) || 0 }))
  }
}

/**
 * Run a worker over items with bounded concurrency.
 * The first error aborts the pool (workers stop pulling new items).
 */
export async function runPool(items, worker, concurrency = 8, signal) {
  const list = Array.isArray(items) ? items : [...items]
  const limit = Math.max(1, Math.min(64, Number(concurrency) || 8))
  let index = 0
  let failed = null
  const run = async () => {
    while (true) {
      if (failed) return
      signal?.throwIfAborted()
      const current = index++
      if (current >= list.length) return
      try {
        await worker(list[current], current)
      } catch (e) {
        failed = e
        throw e
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, list.length || 1) }, run))
  const rejected = settled.find((item) => item.status === 'rejected')
  if (rejected) throw rejected.reason
  if (failed) throw failed
}

/**
 * 自适应并发池：和 runPool 一样逐个领取任务，但并发数不是固定的 ——
 *
 * 启动器里成千上万个小文件（素材 / 依赖库 / 整合包文件）的瓶颈是
 * 「每条连接的吞吐 × 连接数」。固定 32 条连接在按连接限速的 CDN 上
 * 只能跑到 300 KB/s，但继续开到 64 / 96 条又可能触发镜像的 429 限流。
 * 所以这里照搬大文件分段下载的思路：每 `sampleMs` 采样一次总吞吐，
 * 低于 `targetBps` 就按 1.5× 加连接；调用方发现限流（429）时返回 false，
 * 池子会暂停加连接并向下回退，避免越压越限流。
 *
 * 首个失败中止派发；worker 的第三个参数可中断在途请求，全部收尾后抛错。
 * `counter.received` 由调用方在自己的进度回调里累加（字节单调递增）。
 */
export async function runPoolAdaptive(items, worker, {
  start = 8,
  max = 32,
  counter = null,
  targetBps = 2.5 * 1024 ** 2,
  sampleMs = 2500,
  signal,
  canGrow = null
} = {}) {
  const list = [...items]
  if (!list.length) return
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const cap = Math.max(1, Math.round(Number(max) || 32))
  let wanted = Math.max(1, Math.min(cap, Math.round(Number(start) || 8)))
  let index = 0
  let live = 0
  let finishPool = null
  const settled = new Promise((resolve) => { finishPool = resolve })
  const launch = () => {
    while (!combined.aborted && live < wanted && index < list.length) {
      const current = index++
      live++
      Promise.resolve().then(() => {
        combined.throwIfAborted()
        return worker(list[current], current, combined)
      }).catch((error) => {
        controller.abort(error || new Error('任务失败'))
      }).finally(() => {
        live--
        launch()
      })
    }
    if (!live) finishPool()
  }
  let sampleBytes = 0
  let sampleAt = Date.now()
  const grow = setInterval(() => {
    if (combined.aborted || index >= list.length) return
    const nowAt = Date.now()
    const elapsed = Math.max(0.5, (nowAt - sampleAt) / 1000)
    const bytes = Number(counter?.network ?? counter?.received)
    const known = Number.isFinite(bytes)
    const speed = known ? Math.max(0, (bytes - sampleBytes) / elapsed) : 0
    sampleBytes = known ? bytes : 0
    sampleAt = nowAt
    // 限流（比如 BMCLAPI 的短暂 429）期间不加连接，并小幅回退；
    // 上面的下载逻辑自己会按已知速度换线路。
    if (typeof canGrow === 'function' && !canGrow()) {
      wanted = Math.max(1, Math.floor(wanted * 0.8))
      return
    }
    if (!known || speed >= targetBps || wanted >= cap) return
    wanted = Math.min(cap, wanted + Math.max(2, Math.ceil(wanted / 2)))
    launch()
  }, Math.max(500, Number(sampleMs) || 2500))
  grow.unref?.()
  try {
    launch()
    await settled
    combined.throwIfAborted()
  } finally {
    clearInterval(grow)
  }
}

/** Best-effort directory size (used for instance summaries). */
export async function dirSize(dir, { signal, maxFiles = 20000 } = {}) {
  let total = 0
  let files = 0
  const walk = async (current) => {
    signal?.throwIfAborted()
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (files >= maxFiles) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const stat = await fsp.stat(full).catch(() => null)
        if (stat) { total += stat.size; files++ }
      }
    }
  }
  await walk(dir)
  return { bytes: total, files }
}
