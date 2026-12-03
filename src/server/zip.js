import fsp from 'node:fs/promises'
import zlib from 'node:zlib'

// 最小 ZIP 读取器：只解析中央目录 + 按需读取指定条目，避免把整个 jar 读进内存。
//
// 中央目录必须按 EOCD 里记录的偏移单独读取，不能只看文件末尾的一段：
// 整合包 overrides 里文件一多（本例 24818 个条目），中央目录就有 3 MB 左右，
// 只扫末尾 2 MiB 会漏掉目录开头，所有条目都变成 null，
// 上层于是误报“缺少 modrinth.index.json 或 manifest.json”。
const EOCD_BYTES = 22
const EOCD_SEARCH_BYTES = EOCD_BYTES + 0xffff
const ZIP64_LOCATOR_BYTES = 20
const ZIP64_RECORD_BYTES = 56
const ZIP64_MARK = 0xffffffff
const LOCAL_HEADER_BYTES = 30
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 1e6

export async function readZipRange(fh, position, length) {
  if (!(length > 0) || position < 0) return Buffer.alloc(0)
  const buf = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await fh.read(buf, filled, length - filled, position + filled)
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return filled === length ? buf : buf.subarray(0, filled)
}

function readZip64Number(buf, offset) {
  const value = Number(buf.readBigUInt64LE(offset))
  if (!Number.isSafeInteger(value)) throw new Error('ZIP64 的大小或偏移超出支持范围')
  return value
}

// 找到 EOCD（末尾最多 64 KiB 注释 + 22 字节固定区），必要时跟随 Zip64 记录。
async function readEndRecord(fh, size) {
  const tailLength = Math.min(size, EOCD_SEARCH_BYTES)
  if (tailLength < EOCD_BYTES) return null
  const base = size - tailLength
  const tail = await readZipRange(fh, base, tailLength)
  if (tail.length < EOCD_BYTES) return null
  let end = -1
  for (let i = tail.length - EOCD_BYTES; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + EOCD_BYTES + tail.readUInt16LE(i + 20) <= tail.length) {
      end = i
      break
    }
  }
  if (end < 0) return null
  const record = {
    directoryEnd: base + end,
    count: tail.readUInt16LE(end + 10),
    size: tail.readUInt32LE(end + 12),
    offset: tail.readUInt32LE(end + 16)
  }
  if (record.count !== 0xffff && record.size !== ZIP64_MARK && record.offset !== ZIP64_MARK) return record

  const locatorOffset = record.directoryEnd - ZIP64_LOCATOR_BYTES
  if (locatorOffset < 0) return record
  const locator = await readZipRange(fh, locatorOffset, ZIP64_LOCATOR_BYTES)
  if (locator.length !== ZIP64_LOCATOR_BYTES || locator.readUInt32LE(0) !== 0x07064b50) return record
  const zip64Offset = readZip64Number(locator, 8)
  if (zip64Offset > locatorOffset - ZIP64_RECORD_BYTES) throw new Error('ZIP64 中央目录结束记录损坏')
  const zip64 = await readZipRange(fh, zip64Offset, ZIP64_RECORD_BYTES)
  if (zip64.length !== ZIP64_RECORD_BYTES || zip64.readUInt32LE(0) !== 0x06064b50) {
    throw new Error('ZIP64 中央目录结束记录损坏')
  }
  return {
    directoryEnd: zip64Offset,
    count: readZip64Number(zip64, 32),
    size: readZip64Number(zip64, 40),
    offset: readZip64Number(zip64, 48)
  }
}

function readZip64Entry(buf, start, end, entry) {
  const fields = ['size', 'compSize', 'offset'].filter(key => entry[key] === ZIP64_MARK)
  for (let extra = start; extra + 4 <= end;) {
    const id = buf.readUInt16LE(extra)
    const data = extra + 4
    const fieldEnd = data + buf.readUInt16LE(extra + 2)
    if (fieldEnd > end) break
    if (id === 0x0001 && data + 8 * fields.length <= fieldEnd) {
      for (const [index, key] of fields.entries()) entry[key] = readZip64Number(buf, data + 8 * index)
      return
    }
    extra = fieldEnd
  }
  throw new Error('ZIP64 条目扩展字段损坏：' + entry.name)
}

function parseCentralDirectory(buf, count) {
  const entries = []
  let p = 0
  while (entries.length < count) {
    if (p + 46 > buf.length) throw new Error('ZIP 中央目录条目数量不完整')
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const nameStart = p + 46
    const extra = nameStart + buf.readUInt16LE(p + 28)
    const extraEnd = extra + buf.readUInt16LE(p + 30)
    const next = extraEnd + buf.readUInt16LE(p + 32)
    if (next > buf.length) throw new Error('ZIP 中央目录条目不完整')
    const entry = {
      name: buf.toString('utf8', nameStart, extra),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      crc32: buf.readUInt32LE(p + 16),
      compSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42)
    }
    if (entry.size === ZIP64_MARK || entry.compSize === ZIP64_MARK || entry.offset === ZIP64_MARK) {
      readZip64Entry(buf, extra, extraEnd, entry)
    }
    entries.push(entry)
    p = next
  }
  return entries
}

// 读取中央目录并保留同名条目的先后顺序与偏移修正量：
// 自解压包 / 拼接在其它数据后面的 ZIP，条目偏移整体前移了同样的字节数。
export async function readZipDirectory(fh, size, { maxEntries = MAX_ENTRIES, maxBytes = MAX_CENTRAL_DIRECTORY_BYTES } = {}) {
  if (!Number.isSafeInteger(size)) throw new Error('ZIP 文件大小超出支持范围')
  const end = await readEndRecord(fh, size)
  if (!end) throw new Error('不是有效的 ZIP 整合包')
  if (end.count > maxEntries || end.size > maxBytes) throw new Error('整合包目录过大')
  const candidates = [end.offset]
  const shifted = end.directoryEnd - end.size
  if (shifted >= 0 && shifted !== end.offset) candidates.push(shifted)
  for (const at of candidates) {
    if (end.size > end.directoryEnd - at) continue
    if (end.count > 0) {
      const signature = await readZipRange(fh, at, 4)
      if (signature.length !== 4 || signature.readUInt32LE(0) !== 0x02014b50) continue
    }
    const buf = await readZipRange(fh, at, end.size)
    if (buf.length !== end.size) throw new Error('ZIP 中央目录不完整')
    return { entries: parseCentralDirectory(buf, end.count), offset: at, shift: at - end.offset }
  }
  throw new Error('ZIP 中央目录损坏')
}

export async function readZipEntryStart(fh, offset, compSize, directoryOffset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > directoryOffset - LOCAL_HEADER_BYTES) return null
  const head = await readZipRange(fh, offset, LOCAL_HEADER_BYTES)
  if (head.length !== LOCAL_HEADER_BYTES || head.readUInt32LE(0) !== 0x04034b50) return null
  const start = offset + LOCAL_HEADER_BYTES + head.readUInt16LE(26) + head.readUInt16LE(28)
  return compSize <= directoryOffset - start ? start : null
}

/**
 * 从 jar / 整合包中读取若干条目的内容
 * @param {string} filePath
 * @param {string[]} wanted 精确名字，或含 `*` 的通配模式
 * @param {{maxBytes?: number, maxEntries?: number, stats?: object}} [options]
 *   `stats` 会被写入 { zip, entries }：是否解析到中央目录、目录条目数，
 *   供调用方区分“读不出目录”和“目录里确实没有这个文件”。
 * @returns {Promise<Object.<string, Buffer|null>>}
 */
export async function readJarEntries(filePath, wanted, options = {}) {
  const out = {}
  for (const w of wanted) out[w] = null
  const stats = options.stats && typeof options.stats === 'object' ? options.stats : null
  if (stats) {
    stats.zip = false
    stats.entries = 0
  }
  let fh
  try {
    fh = await fsp.open(filePath, 'r')
    const { size } = await fh.stat()
    const { entries, offset, shift } = await readZipDirectory(fh, size)
    if (!entries.length) return out
    const map = new Map()
    for (const { name, method, compSize, size, offset, crc32 } of entries) {
      map.set(name, { method, compSize, size, offset, crc32 })
    }
    if (stats) {
      stats.zip = true
      stats.entries = map.size
      if (options.includeDirectory) stats.directory = map
    }

    const wildcard = wanted.filter((name) => name.includes('*'))
    const names = [...new Set([
      ...wanted.filter((name) => !name.includes('*')),
      ...[...map.keys()].filter((name) => wildcard.some((pattern) => {
        const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
        return new RegExp(`^${escaped}$`, 'i').test(name)
      }))
    ])]
    let readBytes = 0
    let readEntries = 0
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : Infinity
    const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : Infinity
    for (const name of names) {
      if (readEntries >= maxEntries || readBytes >= maxBytes) break
      const entry = map.get(name)
      if (!entry || entry.compSize === 0) continue
      if (entry.compSize > MAX_ENTRY_BYTES || entry.size > MAX_ENTRY_BYTES) continue
      if (readBytes + entry.size > maxBytes) break
      try {
        const start = await readZipEntryStart(fh, entry.offset + shift, entry.compSize, offset)
        if (start === null) continue
        const raw = await readZipRange(fh, start, entry.compSize)
        if (raw.length !== entry.compSize) continue
        out[name] = entry.method === 0 ? raw : entry.method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) }) : null
        if (out[name]?.length !== entry.size) out[name] = null
        if (out[name]) {
          readBytes += out[name].length
          readEntries++
        }
      } catch {
        out[name] = null
      }
    }
  } catch {
    /* 读取失败：返回已获得的内容 */
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
  return out
}
