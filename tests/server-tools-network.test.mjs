import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAddress, pingServer } from '../src/server/mc-ping.js'
import { sameGameProcess } from '../src/server/launcher/running-processes.js'

test('自动探测将 Java 的 SRV 和基岩版默认端口分开处理', async () => {
  const probes = []
  const result = await pingServer({ host: 'mc.example', type: 'auto', retries: 1 }, {
    srv: async () => ({ host: 'java.example', port: 25575, viaSrv: true }),
    lookup: async () => null,
    java: async ({ host, port }) => {
      probes.push(['java', host, port])
      return { ok: false, error: '连接失败' }
    },
    bedrock: async ({ host, port }) => {
      probes.push(['bedrock', host, port])
      return { ok: true }
    }
  })
  assert.deepEqual(probes, [
    ['java', 'java.example', 25575],
    ['java', 'java.example', 25575],
    ['bedrock', 'mc.example', 19132]
  ])
  assert.equal(result.edition, 'bedrock')
  assert.equal(result.port, 19132)
  assert.equal(result.viaSrv, false)
})

test('保留显式端口并返回两种协议的失败详情', async () => {
  const probes = []
  const result = await pingServer({ host: 'mc.example', port: 25585, type: 'auto' }, {
    srv: async () => assert.fail('显式端口不应被 SRV 覆盖'),
    lookup: async () => null,
    java: async ({ port }) => {
      probes.push(port)
      return { ok: false, error: 'Java 连接失败' }
    },
    bedrock: async ({ port }) => {
      probes.push(port)
      return { ok: false, error: '基岩版连接失败' }
    }
  })
  assert.deepEqual(probes, [25585, 25585])
  assert.deepEqual(result.attempts.map(({ edition, error }) => [edition, error]), [
    ['java', 'Java 连接失败'], ['bedrock', '基岩版连接失败']
  ])
  assert.deepEqual(parseAddress('[2001:db8::1]:2444'), { host: '2001:db8::1', port: 2444 })
})

test('接管进程的关闭需核对 PID、创建时间和游戏目录', () => {
  const current = { pid: 9943, startedAt: 15000, gameDir: 'C:\\Fixture\\minecraft' }
  assert.equal(sameGameProcess(current, { ...current, gameDir: 'c:/fixture/minecraft' }), true)
  assert.equal(sameGameProcess(current, { ...current, pid: 9944 }), false)
  assert.equal(sameGameProcess(current, { ...current, startedAt: 16000 }), false)
  assert.equal(sameGameProcess(current, { ...current, gameDir: 'C:\\Fixture\\another' }), false)
  assert.equal(sameGameProcess(current, { ...current, startedAt: 0 }), false)
})
