import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readLogFile } from '../src/server/launcher/content.js'

test('日志按行截取 UTF-8 尾部，未修改时省略正文，轮转后重新读取', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mtb-log-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const inst = { id: 'log-test', root, gameDir: root }
  const dir = path.join(root, 'logs')
  await fs.mkdir(dir)
  const file = path.join(dir, 'latest.log')
  const lines = Array.from({ length: 6800 }, (_, i) => `第 ${i} 行 · Minecraft 日志`)
  await fs.writeFile(file, lines.join('\r\n'))
  const read = revision => readLogFile(inst, 'game', 'latest.log', revision)
  const result = await read()
  assert.equal(result.text, lines.slice(-4000).join('\n'))
  const unchanged = await read(result.revision)
  assert.equal(unchanged.unchanged, true)
  assert.equal(unchanged.text, undefined)
  await fs.rename(file, path.join(dir, 'old.log'))
  await fs.writeFile(file, '新日志\r\n')
  assert.equal((await read(result.revision)).text, '新日志\n')
})
