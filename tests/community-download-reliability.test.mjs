import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  configure, startDownload, retryJob, getJob, cancelJobAndWait,
  clearFinishedJobs, forgetInternalJob
} from '../src/server/community.js'

const payload = Buffer.alloc(2 * 1024 ** 2, 71)
let root, base, server
let allowRetry = false
let wholeRequests = 0
const ids = new Set()

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mtb-community-reliability-'))
  server = http.createServer((request, response) => {
    if (request.url === '/hold') {
      response.writeHead(200, { 'Content-Length': String(payload.length) })
      response.write(payload.subarray(0, 1))
      return
    }
    if (request.url === '/retry' && !allowRetry) {
      response.writeHead(404).end()
      return
    }
    if (request.url === '/ignores-range' && request.headers.range === 'bytes=0-0') {
      response.writeHead(206, { 'Content-Range': `bytes 0-0/${payload.length}`, 'Content-Length': '1' })
      response.end(payload.subarray(0, 1))
      return
    }
    if (request.url === '/ignores-range' && !request.headers.range) wholeRequests++
    const body = request.url === '/ignores-range' ? payload : payload.subarray(0, 4)
    response.writeHead(200, { 'Content-Length': String(body.length) })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  for (const id of ids) {
    await cancelJobAndWait(id)
    forgetInternalJob(id)
  }
  clearFinishedJobs()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
})

async function begin(options = {}) {
  const job = await startDownload({ url: base + '/ok', dir: root, exactDir: true, preserveName: true, ...options })
  ids.add(job.id)
  return job
}

async function finished(job, status) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const current = getJob(job.id)
    if (['done', 'failed', 'cancelled'].includes(current?.status)) {
      assert.equal(current.status, status, current?.error || '')
      return current
    }
    await wait(20)
  }
  assert.fail('本地下载未进入终态')
}

test('实际分段返回整文件时只发布一次完整单流下载', async () => {
  const job = await begin({ url: base + '/ignores-range', filename: 'range.jar' })
  const done = await finished(job, 'done')
  assert.equal(wholeRequests, 1)
  assert.equal(done.received, payload.length)
  assert.equal(done.total, payload.length)
  assert.deepEqual(await fs.readFile(job.path), payload)
})

test('重试沿用原始安装方案，不重复附加下载分类目录', async () => {
  configure({ subdirByType: true })
  try {
    const job = await begin({
      url: base + '/retry', filename: 'core.jar', exactDir: false,
      meta: { type: 'servercore' },
      startScript: { runtime: { mc: '1.21.1', loader: 'vanilla' }, info: { launchJar: 'core.jar' }, mem: '2G' }
    })
    assert.equal((await finished(job, 'failed')).canRetry, true)
    allowRetry = true
    const next = await retryJob(job.id)
    ids.add(next.id)
    await finished(next, 'done')
    assert.equal(next.dir, job.dir)
    const launch = JSON.parse(await fs.readFile(path.join(next.dir, 'server-launch.json'), 'utf8'))
    assert.equal(launch.args[1], next.filename)
  } finally {
    configure({ subdirByType: false })
  }
})

test('原版重下绑定实际的新核心，并保护手工修改的脚本', async () => {
  const dir = path.join(root, 'standalone')
  await fs.mkdir(dir)
  const name = 'minecraft_server.1.21.1.jar'
  await fs.writeFile(path.join(dir, name), 'old fixture')
  const options = {
    dir, filename: name, meta: { type: 'servercore' },
    startScript: { runtime: { mc: '1.21.1', loader: 'vanilla' }, info: { launchJar: name }, mem: '2G' }
  }
  for (let index = 0; index < 2; index++) {
    const job = await begin(options)
    await finished(job, 'done')
    assert.equal(job.dir, dir)
    assert.notEqual(job.filename, name)
    const launch = JSON.parse(await fs.readFile(path.join(dir, 'server-launch.json'), 'utf8'))
    assert.equal(launch.args[1], job.filename)
  }
  const script = path.join(dir, 'start.bat')
  await fs.writeFile(script, 'custom script')
  const isolated = await begin(options)
  await finished(isolated, 'done')
  assert.notEqual(isolated.dir, dir)
  assert.equal(await fs.readFile(script, 'utf8'), 'custom script')
})

test('清理已结束社区任务时保留在途下载和转换子任务', async () => {
  const active = await begin({ url: base + '/hold', filename: 'pending.jar' })
  const internal = await begin({
    filename: 'internal.jar', meta: { type: 'servercore', source: 'pack-converter' }
  })
  const regular = await begin({ filename: 'ordinary.jar', meta: { type: 'mod' } })
  await finished(internal, 'done')
  await finished(regular, 'done')
  assert.ok(clearFinishedJobs('community') >= 1)
  assert.equal(getJob(regular.id), null)
  assert.equal(getJob(active.id)?.status, 'running')
  assert.equal(getJob(internal.id)?.status, 'done')
  await assert.rejects(retryJob(internal.id), /无法/)
  await cancelJobAndWait(active.id)
})
