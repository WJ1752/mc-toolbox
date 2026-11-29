import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createSupportReport } from '../src/server/launcher/support-report.js'
import { instancePaths } from '../src/server/launcher/state.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mtb-support-report-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const inst = { id: 'support-test', name: 'Private Instance', root, mc: '1.21.1', loader: 'fabric', loaderVersion: '0.16.14' }
  const paths = instancePaths(inst)
  const gameLogs = path.join(paths.gameDir, 'logs')
  await Promise.all([gameLogs, paths.crashDir, paths.logsDir].map(dir => fs.mkdir(dir, { recursive: true })))
  return { inst, paths, gameLogs }
}

test('求助报告保留运行时、模组和异常堆栈，隐藏日志里的凭据、地址和路径', async t => {
  const { inst, gameLogs } = await fixture(t)
  const secrets = [
    'Legacy Secret', 'Access Secret', 'Credential, With Spaces', 'my-bearer-credential', 'mypassword',
    'game.hidden.lan', '192.168.72.34', 'fd88::a0', 'private-host', 'hidden.uk', 'proxy-private',
    'Private User', 'Shared Data', 'O’Neil', 'private-profile', 'private-cache', 'Private Instance',
    'log@example.org', 'eyJheader.body.signature', 'safe-looking-game-token'
  ]
  const log = [
    'Java Version: 21.0.3, Eclipse Adoptium',
    'ERROR --session "Legacy Secret" --accessToken="Access Secret" --clientId=private-client --xuid 000000123',
    'ERROR {"refresh_token": "Credential, With Spaces", "password": "mypassword"}',
    'ERROR ModLauncher args [--accessToken, array-style-token, "--session", "legacy-array-token"]',
    'ERROR Authorization: Bearer my-bearer-credential',
    'ERROR Token: safe-looking-game-token and eyJheader.body.signature',
    'ERROR Connecting to game.hidden.lan, 25565',
    'ERROR socket 192.168.72.34. Another socket: [fd88::a0%eth0]:25565',
    'ERROR server address=private-host, proxy: https://proxy-private/hidden; hidden.uk:25565',
    'ERROR contact log@example.org',
    String.raw`Mod File: C:\Users\Private User\AppData\mods\examplemod-1.0.jar`,
    String.raw`ERROR reading \\files.home\Shared Data\secret.log`,
    String.raw`ERROR reading C:\Game (x86)\O’Neil\secret.log`,
    'ERROR reading /home/private-profile/private-cache/config.json',
    'Mod ID: examplemod',
    'Caused by: java.lang.NoSuchMethodError: examplemod failed',
    '    at java.base/java.lang.Thread.run(Thread.java:1583)',
    '    at dev.examplemod.Client.init(Client.java:42)',
    '    ... 3 more',
    'ERROR ' + 'x'.repeat(980) + ' --accessToken="' + 'private-long-credential '.repeat(20) + '"'
  ].join('\r\n')
  await fs.writeFile(path.join(gameLogs, 'latest.log'), log)

  const { filename, text } = await createSupportReport(inst)
  assert.equal(filename, 'mc-toolbox-support-report.txt')
  assert.match(text, /Minecraft：1\.21\.1\n加载器：fabric 0\.16\.14\nJava：21\.0\.3/)
  assert.match(text, /模组或库不兼容/)
  assert.match(text, /Mod ID: examplemod/)
  assert.match(text, /examplemod-1\.0\.jar/)
  assert.match(text, /java\.lang\.NoSuchMethodError: examplemod failed/)
  assert.match(text, /at java\.base\/java\.lang\.Thread\.run\(Thread\.java:1583\)/)
  assert.match(text, /at dev\.examplemod\.Client\.init\(Client\.java:42\)/)
  assert.match(text, /\[已隐藏\]/)
  for (const secret of [...secrets, 'private-client', '000000123', 'private-long-credential', 'array-style-token', 'legacy-array-token']) {
    assert.ok(!text.includes(secret), `${secret} 出现在求助报告中`)
  }
})

test('按来源读取崩溃摘要，排除 JVM 转储、Minecraft 系统详情和任意路径', async t => {
  const { inst, paths, gameLogs } = await fixture(t)
  await fs.writeFile(path.join(paths.crashDir, 'crash-example.txt'), [
    'Description: Loading mods',
    'Mod ID: examplemod',
    'Caused by: java.lang.IllegalStateException: error loading examplemod',
    '    at dev.examplemod.Client.init(Client.java:42)',
    '-- System Details --',
    'Java Version: 17.0.12, Eclipse Adoptium',
    'raw-system-dump'
  ].join('\n'))
  await fs.writeFile(path.join(gameLogs, 'latest.log'), [
    '[14:03:12] [ERROR] examplemod failed',
    '[14:03:13] [err] # A fatal error has been detected by the Java Runtime Environment:',
    '[14:03:14] [err] Unrelated Error raw-jvm-dump',
    '[14:03:15] [err] VM Arguments: raw-dump-secret'
  ].join('\n'))
  await fs.writeFile(path.join(paths.logsDir, 'hs_err_pid123.log'), 'raw dump')
  await fs.writeFile(path.join(paths.logsDir, 'ordinary.log'), '[14:03:12] [准备] Java 17.0.8 · C:\\Java\\bin\\java.exe')
  const crash = await createSupportReport(inst, { source: 'crash', file: 'crash-example.txt' })
  assert.match(crash.text, /Java：17\.0\.12/)
  assert.match(crash.text, /Mod ID: examplemod/)
  assert.doesNotMatch(crash.text, /System Details|raw-system-dump/)
  const game = await createSupportReport(inst, { source: 'game', file: 'latest.log' })
  assert.match(game.text, /examplemod failed/)
  assert.match(game.text, /已排除原始转储/)
  assert.doesNotMatch(game.text, /raw-jvm-dump|raw-dump-secret|VM Arguments/)
  const launcher = await createSupportReport(inst, { source: 'launcher' })
  assert.match(launcher.text, /Java：17\.0\.8/)
  assert.match(launcher.text, /来源：启动器日志/)
  assert.doesNotMatch(launcher.text, /C:\\Java/)
  for (const options of [
    { source: 'launcher', file: 'hs_err_pid123.log' },
    { source: 'launcher', file: '../ordinary.log' },
    { source: 'crash', file: 'crash-example.txt:stream' },
    { source: 'game', file: 'crash-example.txt' },
    { source: 'other', file: 'latest.log' }
  ]) await assert.rejects(createSupportReport(inst, options), /不支持的求助报告/)
})

class Element {
  nodeType = 1
  children = []
  style = {}
  attrs = {}
  classList = { add() {} }
  events = {}
  setAttribute(key, value) { this.attrs[key] = value }
  appendChild(child) { this.children.push(child) }
  replaceChildren(...children) { this.children = children }
  addEventListener(event, listener) { this.events[event] = listener }
  click() { this.events.click?.() }
  remove() {}
}

test('预览只请求一次，导出 Blob 与预览文本一致', async t => {
  const root = new Element()
  const body = new Element()
  const previous = { document: globalThis.document, window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame }
  Object.assign(globalThis, {
    document: {
      body, getElementById: () => root, querySelectorAll: () => [], createElement: () => new Element(),
      createElementNS: () => new Element(), createTextNode: text => ({ textContent: text })
    },
    window: { addEventListener() {} },
    requestAnimationFrame() {}
  })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  const { launcherApi } = await import('../public/js/launcher/api.js')
  const { openSupportReport } = await import('../public/js/launcher/support-report.js')
  const original = launcherApi.supportReport
  t.after(() => {
    if (original === undefined) delete launcherApi.supportReport
    else launcherApi.supportReport = original
  })
  const calls = []
  const options = { source: 'game', file: 'latest.log' }
  const { inst, gameLogs } = await fixture(t)
  await fs.writeFile(path.join(gameLogs, 'latest.log'), 'ERROR <examplemod> --accessToken=private-export-token\n')
  const report = await createSupportReport(inst, options)
  launcherApi.supportReport = async (...args) => {
    calls.push(args)
    return report
  }
  let blob
  t.mock.method(URL, 'createObjectURL', value => {
    blob = value
    return 'blob:report'
  })
  const modal = openSupportReport(inst.id, options)
  const download = modal.foot.children[1]
  assert.equal(download.attrs.disabled, '')
  await Promise.resolve()
  const preview = modal.body.children[0].children[0]
  assert.equal(preview.textContent, report.text)
  assert.doesNotMatch(preview.textContent, /private-export-token/)
  assert.equal(download.disabled, false)
  download.click()
  assert.deepEqual(calls, [[inst.id, options]])
  assert.equal(body.children[0].attrs.download, report.filename)
  assert.equal(await blob.text(), preview.textContent)
})
