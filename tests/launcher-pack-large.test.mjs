import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { makeZip } from './helpers/zip.mjs'

const FOUR_GIB = 4 * 1024 ** 3

async function writeZip64Pack(file, manifest, config) {
  const archive = makeZip([
    ['modrinth.index.json', JSON.stringify(manifest)],
    ['overrides/config/client.cfg', config, 8]
  ])
  const end = Buffer.from(archive.subarray(-22))
  const centralOffset = end.readUInt32LE(16)
  const central = archive.subarray(centralOffset, -22)
  const secondEntry = 46 + central.readUInt16LE(28)
  const overrideHeader = central.subarray(secondEntry)
  const originalOffset = overrideHeader.readUInt32LE(42)
  const local = archive.subarray(originalOffset, centralOffset)

  // 空洞把第二个本地文件头和中央目录推过 4 GiB，磁盘只存实际的条目和目录。
  await fsp.writeFile(file, archive.subarray(0, originalOffset))
  const sparse = process.platform !== 'win32' || spawnSync('fsutil.exe', ['sparse', 'setflag', file], { windowsHide: true }).status === 0
  const offset = sparse ? FOUR_GIB + 64 : originalOffset
  const directoryOffset = offset + local.length

  const offsetExtra = Buffer.alloc(12)
  offsetExtra.writeUInt16LE(1, 0)
  offsetExtra.writeUInt16LE(8, 2)
  offsetExtra.writeBigUInt64LE(BigInt(offset), 4)
  local.writeUInt16LE(45, 4)
  overrideHeader.writeUInt16LE(45, 6)
  overrideHeader.writeUInt16LE(offsetExtra.length, 30)
  overrideHeader.writeUInt32LE(0xffffffff, 42)

  const directory = Buffer.concat([central, offsetExtra])
  const count = BigInt(end.readUInt16LE(10))
  const zip64End = Buffer.alloc(56)
  zip64End.writeUInt32LE(0x06064b50, 0)
  zip64End.writeBigUInt64LE(44n, 4)
  zip64End.writeUInt16LE(45, 12)
  zip64End.writeUInt16LE(45, 14)
  zip64End.writeBigUInt64LE(count, 24)
  zip64End.writeBigUInt64LE(count, 32)
  zip64End.writeBigUInt64LE(BigInt(directory.length), 40)
  zip64End.writeBigUInt64LE(BigInt(directoryOffset), 48)

  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50, 0)
  locator.writeBigUInt64LE(BigInt(directoryOffset + directory.length), 8)
  locator.writeUInt32LE(1, 16)
  end.writeUInt16LE(0xffff, 8)
  end.writeUInt16LE(0xffff, 10)
  end.writeUInt32LE(0xffffffff, 12)
  end.writeUInt32LE(0xffffffff, 16)

  const tail = Buffer.concat([local, directory, zip64End, locator, end])
  const handle = await fsp.open(file, 'r+')
  try {
    const { bytesWritten } = await handle.write(tail, 0, tail.length, offset)
    assert.equal(bytesWritten, tail.length)
  } finally {
    await handle.close()
  }
  return sparse
}

test('从本机安装 ZIP64 整合包并复制高位偏移处的覆盖文件', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mtb-large-pack-'))
  const previousRoot = process.env.MC_TOOLBOX_LAUNCHER_ROOT
  process.env.MC_TOOLBOX_LAUNCHER_ROOT = root
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.MC_TOOLBOX_LAUNCHER_ROOT
    else process.env.MC_TOOLBOX_LAUNCHER_ROOT = previousRoot
    await fsp.rm(root, { recursive: true, force: true })
  })
  const mc = '1.20.1'
  const clientJar = makeZip([['version.json', JSON.stringify({ world_version: 3465 })]])
  const name = 'ZIP64 整合包'
  const source = path.join(root, 'large.mrpack')
  const config = 'client settings\n'
  const sparse = await writeZip64Pack(source, { name, dependencies: { minecraft: mc }, files: [] }, config)
  if (sparse) assert.ok((await fsp.stat(source)).size > FOUR_GIB)
  else t.diagnostic('当前文件系统无法标记稀疏文件，本用例使用紧凑的 ZIP64 文件')

  const { store } = await import('../src/server/store.js')
  const state = { layoutVersion: 2, settings: { root, source: 'official', retries: 0 }, instances: [] }
  t.mock.method(store, 'get', (key, fallback) => key === 'launcher' ? state : fallback)
  t.mock.method(store, 'set', () => {})
  t.mock.method(globalThis, 'fetch', async raw => {
    const url = String(raw)
    if (url.endsWith('version_manifest_v2.json')) return Response.json({ versions: [{ id: mc, url: 'https://example.invalid/game.json' }] })
    if (url.endsWith('/game.json')) return Response.json({ id: mc, mainClass: 'Vanilla',
      downloads: { client: { url: 'https://example.invalid/client.jar', size: clientJar.length } } })
    if (url.endsWith('/client.jar')) return new Response(clientJar, { headers: { 'Content-Length': String(clientJar.length) } })
    throw new Error('未预期请求：' + url)
  })
  const { getJob, startPackInstall } = await import('../src/server/launcher/install.js')
  const { findInstance, instancePaths } = await import('../src/server/launcher/state.js')
  const { job } = startPackInstall({ source })
  let installed = getJob(job.id)
  for (let i = 0; i < 500 && !['done', 'failed', 'cancelled'].includes(installed.status); i++) {
    await setTimeout(10)
    installed = getJob(job.id)
  }
  assert.equal(installed.status, 'done', installed.error)
  assert.equal(installed.progress, 100)
  const { gameDir } = instancePaths(findInstance(installed.instanceId))
  assert.equal(await fsp.readFile(path.join(gameDir, 'config', 'client.cfg'), 'utf8'), config)
  const options = await fsp.readFile(path.join(gameDir, 'options.txt'), 'utf8')
  assert.match(options, /^version:3465$/m)
  assert.match(options, /^onboardAccessibility:false$/m)
  assert.match(options, /^narrator:0$/m)
})
