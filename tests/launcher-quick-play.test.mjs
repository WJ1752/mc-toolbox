import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { store } from '../src/server/store.js'
import { prepareLaunch, startInstance } from '../src/server/launcher/launch.js'
import { beginLaunchAttempt, getRecentWorld, recordWorldQuickPlayJoin, updateLaunchAttempt } from '../src/server/launcher/launch-history.js'
import { LAUNCH_HISTORY_KEY, STORE_KEY, instancePaths } from '../src/server/launcher/state.js'
import { runningGameTracker } from '../src/server/launcher/running-processes.js'
import { confirmWorldQuickPlayJoin, observeWorldQuickPlayJoin, validateWorldQuickPlay } from '../src/server/launcher/world-quick-play.js'

const world = '我的 生存 ${auth_player_name}'
const rule = (feature, ...value) => ({ rules: [{ action: 'allow', features: { [feature]: true } }], value })
const preview = { account: { type: 'offline', name: 'LocalAudit' }, java: { path: 'java', major: 17 } }
const quickPlayError = (code) => (error) => error.code === `WORLD_QUICK_PLAY_${code}` && error.actions.includes('launch-normal')

async function addWorld(gameDir, folder = world) {
  const target = path.join(gameDir, 'saves', folder)
  await fs.mkdir(target, { recursive: true })
  await fs.writeFile(path.join(target, 'level.dat'), 'save')
  return target
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-quick-play-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const baseDir = path.join(root, 'shared-versions')
  const instances = ['first', 'second'].map((id) => ({
    id, root, baseDir, external: true, mc: '1.20.1', versionId: 'loader',
    gameDir: path.join(root, id), memory: { min: 512, max: 2048 },
    autoConnect: true, server: '[2001:db8::1]:25566', gameArgs: '--demo', jvmArgs: '-Dexample=true'
  }))
  const modern = { id: '1.20.1', mainClass: 'Vanilla', arguments: { game: [
    '--gameDir', '${game_directory}',
    rule('has_quick_plays_support', '--quickPlayPath', '${quickPlayPath}'),
    rule('is_quick_play_singleplayer', '--quickPlaySingleplayer', '${quickPlaySingleplayer}'),
    rule('is_quick_play_multiplayer', '--quickPlayMultiplayer', '${quickPlayMultiplayer}')
  ] } }
  const loader = { id: 'loader', inheritsFrom: modern.id, mainClass: 'Loader' }
  const legacy = { id: 'legacy', mainClass: 'Legacy', minecraftArguments: '--gameDir ${game_directory}' }
  for (const version of [modern, loader, legacy]) {
    const dir = path.join(baseDir, 'versions', version.id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, `${version.id}.json`), JSON.stringify(version))
  }
  await Promise.all(instances.map((inst) => addWorld(inst.gameDir)))
  return instances
}

test('从继承清单启动各实例的同名存档，并保留普通和多人直连参数', async (t) => {
  const [first, second] = await fixture(t)
  const planFor = (instance, options) => prepareLaunch(instance.id, { ...preview, instance, ...options })
  const a = await planFor(first, { world })
  const b = await planFor(second, { world })
  assert.equal(a.mainClass, 'Loader')
  for (const [plan, inst] of [[a, first], [b, second]]) {
    assert.match(plan.quickPlayPath, /\.mc-toolbox-quick-play-[\da-f-]+\.json$/)
    assert.deepEqual(plan.gameArgs, [
      '--gameDir', inst.gameDir, '--quickPlayPath', plan.quickPlayPath, '--quickPlaySingleplayer', world, '--demo'
    ])
  }
  assert.notEqual(a.quickPlayPath, b.quickPlayPath)
  assert.deepEqual((await planFor(first)).gameArgs, ['--gameDir', first.gameDir, '--quickPlayMultiplayer', first.server, '--demo'])
  assert.deepEqual((await planFor({ ...first, autoConnect: false })).gameArgs, ['--gameDir', first.gameDir, '--demo'])
  assert.deepEqual((await planFor({ ...first, versionId: 'legacy' })).gameArgs,
    ['--gameDir', first.gameDir, '--server', '2001:db8::1', '--port', '25566', '--demo'])
})

test('启动预校验拒绝越界、移走的存档、不支持的版本及目标冲突', async (t) => {
  const [first, second] = await fixture(t)
  const state = { layoutVersion: 2, settings: { root: first.root }, instances: [first, { ...second, versionId: 'legacy' }] }
  const savedGet = store.get.bind(store)
  const savedSet = store.set.bind(store)
  t.mock.method(store, 'get', (key, fallback) => key === STORE_KEY ? state : savedGet(key, fallback))
  t.mock.method(store, 'set', (key, value) => { if (key !== STORE_KEY) savedSet(key, value) })
  t.mock.method(runningGameTracker, 'refresh', async () => ({}))

  for (const invalid of ['../escape', 'C:\\outside', 'world:stream', '..', 'NUL', '', null]) {
    await assert.rejects(validateWorldQuickPlay(instancePaths(first), invalid), quickPlayError('INVALID'))
  }
  await assert.rejects(startInstance(second.id, { world }), quickPlayError('UNSUPPORTED'))
  await assert.rejects(startInstance(first.id, { world, resolveServer: () => assert.fail('不得解析多人服务器') }), quickPlayError('CONFLICT'))
  for (const gameArgs of ['--gameDir=outside', '--gameD outside', '--quickPlayMultiplayer example.com']) {
    await assert.rejects(prepareLaunch(first.id, { ...preview, instance: { ...first, gameArgs }, world }), quickPlayError('CONFLICT'))
  }
  await fs.rename(path.join(first.gameDir, 'saves', world), path.join(first.gameDir, 'saves', 'moved'))
  await assert.rejects(startInstance(first.id, { world }), quickPlayError('NOT_FOUND'))
  const target = path.join(second.gameDir, 'saves', world)
  await fs.symlink(target, path.join(first.gameDir, 'saves', world), 'junction')
  await assert.rejects(startInstance(first.id, { world }), quickPlayError('INVALID'))
  await fs.rename(path.join(first.gameDir, 'saves'), path.join(first.gameDir, 'old-saves'))
  await fs.symlink(path.dirname(target), path.join(first.gameDir, 'saves'), 'junction')
  await assert.rejects(startInstance(first.id, { world }), quickPlayError('INVALID'))
})

test('只在集成服务器之后的当前玩家加入且报告指向目标存档时确认', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-quick-play-report-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const report = path.join(root, 'join.json')
  const probe = { player: 'LocalAudit' }
  const joined = 'LocalAudit joined the game'
  const serverStart = 'Starting integrated minecraft server version 1.20.1'
  assert.equal(observeWorldQuickPlayJoin(probe, `[Server thread/INFO]: ${joined}`), false)
  assert.equal(observeWorldQuickPlayJoin(probe, serverStart, 'Render thread', 'INFO'), false)
  assert.equal(observeWorldQuickPlayJoin(probe, `[19:20:21] [Server thread/INFO]: ${serverStart}`), false)
  assert.equal(observeWorldQuickPlayJoin(probe, 'OtherPlayer joined the game', 'Server thread', 'INFO'), false)
  assert.equal(observeWorldQuickPlayJoin(probe, joined, 'Server thread', 'INFO'), true)
  assert.equal(observeWorldQuickPlayJoin(probe, `[Server thread/INFO]: ${joined}`), false)
  const formatted = { player: 'LocalAudit' }
  assert.equal(observeWorldQuickPlayJoin(formatted, serverStart), false)
  assert.equal(observeWorldQuickPlayJoin(formatted, joined), true)

  const actual = { type: 'singleplayer', id: 'QuickPlay Test', name: 'QuickPlay Acceptance',
    lastPlayedTime: '2026-11-29T02:14:50.761311Z', gamemode: 'creative' }
  await fs.writeFile(report, JSON.stringify([{ ...actual, id: 'another-world', lastPlayedTime: '2026-11-29T02:15:00Z' }, actual]))
  assert.equal(await confirmWorldQuickPlayJoin(report, actual.id), false)
  await fs.writeFile(report, JSON.stringify([actual]))
  assert.equal(await confirmWorldQuickPlayJoin(report, actual.name), false)
  assert.equal(await confirmWorldQuickPlayJoin(report, actual.id), true)
})

test('近期存档只保存当前启动首次确认的目标，窗口就绪和后续普通启动不会改写', (t) => {
  const history = { instances: {} }
  const savedGet = store.get.bind(store)
  const savedSet = store.set.bind(store)
  t.mock.method(store, 'get', (key, fallback) => key === LAUNCH_HISTORY_KEY ? history : savedGet(key, fallback))
  t.mock.method(store, 'set', (key, value) => { if (key !== LAUNCH_HISTORY_KEY) savedSet(key, value) })
  const first = { id: 'first' }
  const second = { id: 'second' }
  const attempt = beginLaunchAttempt(first, 100, { world })
  updateLaunchAttempt(first, attempt, { status: 'window-ready' })
  assert.equal(getRecentWorld(first.id), null)
  const now = t.mock.method(Date, 'now', () => 200)
  assert.equal(recordWorldQuickPlayJoin(first, attempt), true)
  const firstJoin = { instanceId: first.id, world, confirmedAt: 200, signal: 'world-joined' }
  assert.deepEqual(getRecentWorld(first.id), firstJoin)
  now.mock.mockImplementation(() => 300)
  assert.equal(recordWorldQuickPlayJoin(first, attempt), false)
  const next = beginLaunchAttempt(first)
  assert.equal(recordWorldQuickPlayJoin(first, next), false)
  assert.equal(recordWorldQuickPlayJoin(first, attempt), false)
  const other = beginLaunchAttempt(second, 200, { world })
  assert.equal(recordWorldQuickPlayJoin(second, other), true)
  assert.deepEqual(getRecentWorld(), { ...firstJoin, instanceId: second.id, confirmedAt: 300 })
  assert.deepEqual(getRecentWorld(first.id), firstJoin)
})
