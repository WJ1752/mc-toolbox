import fsp from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { instancePaths, listInstances } from './state.js'
import { withModUpdateLock } from './mod-update-transaction.js'
import { refreshRunningGames, isInstanceStarting, listSessions } from './launch.js'
import { gameDirKey } from './running-processes.js'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const WORLD_LOCK_FILE = 'session.lock'

export function withIdleWorlds(inst, operation) {
  return withModUpdateLock(inst, async () => {
    // 多个外部实例可能共用同一个存档目录。
    const check = async () => {
      const detection = await refreshRunningGames({ force: true })
      if (detection.error) throw new Error('无法确认游戏已退出，请稍后重试')
      const key = gameDirKey(instancePaths(inst).gameDir)
      const ids = listInstances().filter(item => gameDirKey(item.paths.gameDir) === key).map(item => item.id)
      if (ids.some(isInstanceStarting) || listSessions().some(item =>
        ids.includes(item.instanceId) && ['starting', 'running', 'stopping'].includes(item.status))) {
        throw new Error('游戏正在使用此存档目录，请先退出游戏')
      }
    }
    await check()
    return operation(check)
  })
}

function worldName(value) {
  if (typeof value !== 'string' || !value || /[\\/:<>|"?*\x00-\x1f]/.test(value) || /[. ]$/.test(value)) {
    throw new Error('世界目录名无效')
  }
  return value
}

async function directory(parent, name, create = false) {
  const dir = path.join(parent, name)
  if (create) await fsp.mkdir(dir).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!(await fsp.lstat(dir)).isDirectory()) throw new Error('目录包含链接或类型不正确：' + name)
  return dir
}

async function backupRoot(inst, create = false) {
  const { root } = instancePaths(inst)
  const backups = await directory(root, 'backups', create)
  const worlds = await directory(backups, 'worlds', create)
  return directory(worlds, createHash('sha256').update(inst.id).digest('hex'), create)
}

async function copyWorld(source, dest) {
  if (!(await fsp.lstat(path.join(source, 'level.dat'))).isFile()) throw new Error('世界缺少有效的 level.dat')
  let bytes = 0
  let files = 0
  await fsp.cp(source, dest, {
    recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
    filter: async (file) => {
      if (file === path.join(source, WORLD_LOCK_FILE)) return false
      const stat = await fsp.lstat(file)
      if (stat.isDirectory()) return true
      if (!stat.isFile()) throw new Error('存档中包含链接或特殊文件：' + path.relative(source, file))
      bytes += stat.size
      files++
      return true
    }
  })
  return { files, bytes }
}

async function worldDigest(dir) {
  const digest = createHash('sha256')
  async function walk(parent, prefix = '') {
    for (const name of (await fsp.readdir(parent)).sort()) {
      const file = path.join(parent, name)
      const rel = prefix + name
      const stat = await fsp.lstat(file)
      if (stat.isDirectory()) {
        await walk(file, rel + '/')
      } else if (stat.isFile()) {
        const content = createHash('sha256')
        for await (const block of createReadStream(file)) content.update(block)
        digest.update(JSON.stringify([rel, content.digest('hex')]) + '\n')
      } else {
        throw new Error('存档中包含链接或特殊文件：' + rel)
      }
    }
  }
  await walk(dir)
  return digest.digest('hex')
}

async function readBackup(root, id) {
  if (!UUID.test(id)) throw new Error('备份编号无效')
  const dir = await directory(root, id)
  const file = path.join(dir, 'info.json')
  const stat = await fsp.lstat(file)
  if (!stat.isFile() || stat.size > 8192) throw new Error('备份清单无效')
  const info = JSON.parse(await fsp.readFile(file, 'utf8'))
  worldName(info.world)
  if (info.id !== id || !Number.isFinite(info.createdAt) || !Number.isSafeInteger(info.bytes) ||
      info.bytes < 0 || !Number.isSafeInteger(info.files) || info.files < 1 ||
      (info.contentSha256 !== undefined && (typeof info.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(info.contentSha256)))) {
    throw new Error('备份清单无效')
  }
  return info
}

export async function listWorldBackups(inst, { onInvalid } = {}) {
  let root
  try { root = await backupRoot(inst) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  const backups = []
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue
    try {
      backups.push(await readBackup(root, entry.name))
    } catch (error) {
      onInvalid?.({ id: entry.name, error: error.message })
    }
  }
  return backups.sort((a, b) => b.createdAt - a.createdAt)
}

export async function backupWorld(inst, name, checkIdle) {
  const { gameDir } = instancePaths(inst)
  const saves = await directory(gameDir, 'saves')
  const world = worldName(name)
  const source = await directory(saves, world)
  const root = await backupRoot(inst, true)
  const id = randomUUID()
  const staging = await fsp.mkdtemp(path.join(root, '.pending-'))
  try {
    const dest = path.join(staging, 'world')
    const counts = await copyWorld(source, dest)
    const contentSha256 = await worldDigest(dest)
    await checkIdle?.()
    const info = { id, world, createdAt: Date.now(), ...counts, contentSha256 }
    await fsp.writeFile(path.join(staging, 'info.json'), JSON.stringify(info), { flag: 'wx' })
    await fsp.rename(staging, path.join(root, id))
    return info
  } finally { await fsp.rm(staging, { recursive: true, force: true }) }
}

export async function restoreWorldBackup(inst, id, checkIdle) {
  const root = await backupRoot(inst)
  const info = await readBackup(root, id)
  const source = await directory(path.join(root, id), 'world')
  const saves = await directory(instancePaths(inst).gameDir, 'saves', true)
  // 用同一卷的临时子目录准备完整副本。世界列表只看到最后原子发布的目录。
  const staging = await fsp.mkdtemp(path.join(saves, '.restore-'))
  try {
    const pending = path.join(staging, 'world')
    const counts = await copyWorld(source, pending)
    if (counts.files !== info.files || counts.bytes !== info.bytes) throw new Error('备份文件数量或大小已经变化')
    if (info.contentSha256 && await worldDigest(pending) !== info.contentSha256) throw new Error('备份内容校验失败')
    await checkIdle?.()
    const name = info.world.slice(0, 40) + '-恢复-' + randomUUID()
    await fsp.rename(pending, path.join(saves, name))
    return { name }
  } finally { await fsp.rm(staging, { recursive: true, force: true }) }
}
