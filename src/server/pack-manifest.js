import { isMinecraftVersion } from '../../public/js/core/mc-version.js'

const MULTIMC_LOADERS = {
  'net.fabricmc.fabric-loader': 'fabric',
  'org.quiltmc.quilt-loader': 'quilt',
  'net.minecraftforge': 'forge',
  'net.neoforged': 'neoforge',
  'net.neoforged.neoforge': 'neoforge'
}
const MULTIMC_COMPONENTS = new Set(['net.minecraft', 'net.fabricmc.intermediary', 'org.lwjgl', 'org.lwjgl3'])
export const MULTIMC_GAME_DIRS = ['minecraft', '.minecraft']
export const MULTIMC_CONTENT = new Set(['mods', 'config', 'defaultconfigs', 'saves', 'resourcepacks', 'shaderpacks',
  'screenshots', 'datapacks', 'kubejs', 'scripts', 'options.txt', 'servers.dat'])

export function multiMcRuntime(pack, supportedLoaders = Object.values(MULTIMC_LOADERS)) {
  if (pack?.formatVersion !== 1 || !Array.isArray(pack.components)) throw new Error('不支持的 mmc-pack.json 格式')
  const versions = new Map()
  let loader = 'vanilla', loaderVersion = ''
  for (const component of pack.components) {
    const uid = component?.uid
    const nextLoader = Object.hasOwn(MULTIMC_LOADERS, uid) ? MULTIMC_LOADERS[uid] : ''
    if ((!MULTIMC_COMPONENTS.has(uid) && !supportedLoaders.includes(nextLoader)) || component.disabled || versions.has(uid)) {
      throw new Error('不支持的组件组合：' + (uid || '未知组件'))
    }
    const version = String(component.version || component.cachedVersion || '')
    versions.set(uid, version)
    if (!nextLoader) continue
    if (loader !== 'vanilla') throw new Error('同时声明了多个模组加载器')
    if (!/^\d[\w.+-]{0,63}$/.test(version)) throw new Error('无效的加载器版本：' + nextLoader)
    loader = nextLoader
    loaderVersion = version
  }
  const mc = versions.get('net.minecraft')
  if (!isMinecraftVersion(mc)) throw new Error('未能识别 Minecraft 版本')
  const intermediary = versions.get('net.fabricmc.intermediary')
  if (versions.has('net.fabricmc.intermediary') && (!['fabric', 'quilt'].includes(loader) || (intermediary && intermediary !== mc))) {
    throw new Error('Fabric 映射与游戏版本不匹配')
  }
  return { mc, loader, loaderVersion }
}

export function multiMcInstanceName(config) {
  return /^name=([^\r\n]+)/m.exec(String(config || '').replace(/^\uFEFF/, ''))?.[1].trim() || ''
}

export function loaderFromCurseForge(manifest) {
  const mc = manifest?.minecraft?.version || ''
  const modLoaders = Array.isArray(manifest?.minecraft?.modLoaders) ? manifest.minecraft.modLoaders : []
  const primary = modLoaders.find((item) => item?.primary) || modLoaders[0]
  const match = /^(forge|fabric(?:-loader)?|neoforge|quilt(?:-loader)?)-(.+)$/i.exec(primary?.id || '')
  if (!match) return { mc, loader: 'vanilla', loaderVersion: '' }
  return { mc, loader: match[1].toLowerCase().replace('-loader', ''), loaderVersion: match[2] }
}

// The toolkit ZIP stores the same indexed files as an mrpack under manifest.json.
export function toolboxPackIndex(manifest) {
  const runtime = loaderFromCurseForge(manifest)
  if (manifest.files !== undefined && !Array.isArray(manifest.files)) {
    throw new Error('manifest.json 的 files 字段格式无效')
  }
  const dependencies = { minecraft: String(runtime.mc || '') }
  if (runtime.loaderVersion) {
    const key = ['fabric', 'quilt'].includes(runtime.loader) ? `${runtime.loader}-loader` : runtime.loader
    dependencies[key] = runtime.loaderVersion
  }
  return {
    runtime,
    index: {
      formatVersion: Number(manifest.formatVersion) || 1,
      game: 'minecraft',
      versionId: String(manifest.versionId || runtime.mc || ''),
      name: String(manifest.name || ''),
      summary: String(manifest.summary || ''),
      files: manifest.files || [],
      dependencies
    }
  }
}
