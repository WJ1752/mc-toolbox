import fsp from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { createLaunchError } from './launch-phases.js'

export function worldQuickPlayError(code, message, detail, paths) {
  return createLaunchError(`WORLD_QUICK_PLAY_${code}`, {
    message, detail, paths, actions: ['launch-normal']
  })
}

export function validateWorldFolderName(world, paths) {
  if (typeof world !== 'string' || !world || /[\\/:<>|"?*\x00-\x1f]/.test(world) || /[. ]$/.test(world) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(world)) {
    throw worldQuickPlayError('INVALID', '世界目录名无效。', '请选择当前实例世界列表中的存档目录。', paths)
  }
}

export async function validateWorldQuickPlay(paths, world) {
  validateWorldFolderName(world, paths)

  // gameDir 可以由实例显式指定。saves、存档及其 level.dat 必须是实体目录或文件。
  const saves = paths.savesDir
  const folder = path.join(saves, world)
  try {
    if ((await fsp.lstat(saves)).isDirectory() && (await fsp.lstat(folder)).isDirectory() &&
        (await fsp.lstat(path.join(folder, 'level.dat'))).isFile()) return
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw worldQuickPlayError('NOT_FOUND', '当前实例中找不到该世界。', '存档可能已移动、删除或缺少 level.dat，请刷新世界列表。', paths)
    }
    throw worldQuickPlayError('INVALID', '无法访问当前实例中的世界。', '请检查存档目录权限及文件名。', paths)
  }
  throw worldQuickPlayError('INVALID', '该世界的存档路径无效。', '存档目录及 level.dat 必须是普通目录和文件。', paths)
}

export function observeWorldQuickPlayJoin(probe, line, thread, level) {
  if (probe.joinObserved) return false
  const message = thread === undefined
    ? /^(?:\[[^\]]+\]\s+)?\[Server thread\/INFO\](?:\s+\[[^\]]+\])?:\s+(.*)$/.exec(line)?.[1] || line
    : thread === 'Server thread' && level === 'INFO' ? line : null
  if (!message) return false
  if (/^Starting integrated minecraft server version \S+$/i.test(message)) probe.integratedServer = true
  if (!probe.integratedServer || message !== `${probe.player} joined the game`) return false
  probe.joinObserved = true
  return true
}

// Minecraft 只在加入世界后写入 Quick Play 报告。再核对存档目录名，避免误记启动失败后手选的其他世界。
export async function confirmWorldQuickPlayJoin(file, world) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const stat = await fsp.lstat(file)
      if (!stat.isFile() || stat.size > 8192) return false
      const reports = JSON.parse(await fsp.readFile(file, 'utf8'))
      const latest = Array.isArray(reports) ? reports[0] : null
      return latest?.type === 'singleplayer' && latest.id === world
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return false
    }
    await delay(100)
  }
  return false
}
