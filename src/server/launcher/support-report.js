import fs from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { getInternalAccount, listAccounts } from './accounts.js'
import { listLogs } from './content.js'
import { getSessionSnapshot } from './launch.js'
import { analyzeCrash } from './launch-plan.js'
import { instancePaths } from './state.js'
import { store } from '../store.js'

const FILE_BYTES = 256 * 1024
const EXCERPT_LINES = 60
const LINE_LENGTH = 1000
const HIDDEN = '[已隐藏]'
const DUMP_NAME = /^(?:hs_err|replay_pid|java_pid|javacore|heapdump|core(?:[._-]|$))/i
const DUMP_START = /^\s*(?:\[\d{2}:\d{2}:\d{2}\][ \t]*(?:\[[^\]\r\n]+\][ \t]*)*)?(?:#\s*(?:A fatal error has been detected by the Java Runtime Environment|There is insufficient memory for the Java Runtime Environment|SIG[A-Z]+ \(0x|Problematic frame:|Core dump will be written)|-{5,}\s*(?:T H R E A D|P R O C E S S|S Y S T E M|BEGIN .*PRIVATE KEY)|Full thread dump\b|JAVA PROFILE\b|0SECTION\b|Thread dump for\b)/i
const SYSTEM_DETAILS = /^\s*-- System Details --\s*$/im
const LOG_RECORD = /^\[\d{2}:\d{2}:\d{2}\][ \t]*(?:\[|INFO\b|WARN\b|ERROR\b|DEBUG\b|FATAL\b|TRACE\b)/m
const STACK_FRAME = /^\s*(?:at\s+|\.\.\. \d+ more\b)/
const ERROR_LINE = /\b(?:description|caused by|suppressed|mod (?:id|file|version)|failure message|actual version|expected version):|\b\w*(?:exception|error)\b|\b(?:failed|crashed|fatal|incompatible|missing dependency|which is missing)\b|\brequires\s+.+\bversion\b/i

const SECRET_KEY = '(?:(?:(?:auth(?:entication)?|oauth|access|refresh|client|session|id|device|user|xsrf|csrf)[ _-]?)?token|auth[_-]session|session(?:[ _-]?id)?|client[ _-]?id|xuid|password|passwd|pwd|(?:client[ _-]?)?secret|api[ _-]?key|credential(?:s)?)'
const SECRET_VALUE = String.raw`"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;"'\[\]{}<>]+`
const SECRET_FIELD = new RegExp(`(?<![\\w-])(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)(?:${SECRET_VALUE})`, 'gi')
const SECRET_ARG = new RegExp(`(--${SECRET_KEY}(?:["']?[ \\t]*[=,][ \\t]*|[ \\t]+))(?:${SECRET_VALUE})`, 'gi')
const URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s"'<>]+/gi
const SERVER_ADDRESS = /((?:\bconnecting to|\bconnected to(?: server)?|\b(?:server|host|proxy|remote)(?:[ _-]?(?:address|host|ip|name))?\s*[:=]|\b(?:UnknownHostException|unresolved address):|--(?:quickPlayMultiplayer|server)(?:[ \t]+|=))[ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;()]+)(?:,[ \t]*\d{1,5}\b)?/gi
const DNS_ADDRESS = /(?<![\w.$-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:[a-z\d-]+:\d{1,5}\b|(?:local|lan|internal|intranet|home|corp|example|test|onion|com|net|org|io|dev|gg|xyz|edu|gov|cn)\b)(?![\w$-]|\.[\w-])/gi
const IP_ADDRESS = /\[[\da-f:.]+(?:%[\w.-]+)?\](?::\d{1,5})?|(?<![\w:])(?:[a-f\d]*:){2,}[a-f\d:.]*(?:%[\w.-]+)?|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?!\w|\.\d)/gi
const PATH_START = String.raw`(?:[a-z]:[/\\]|\\\\|//(?=[^/\s])|~[/\\]|%[a-z][a-z\d_]*%[/\\]|/(?!/))`
const PATH_PART = String.raw`[^\r\n"<>|,;=()\[\]]|\([^()\r\n]*\)|\[[^\[\]\r\n]*\](?=[/\\])`
const LOCAL_PATH = new RegExp(`"${PATH_START}[^"\\r\\n]*"|'${PATH_START}[^'\\r\\n]*'|(?<![\\w.$>\\]\\)\\\\/])${PATH_START}(?:${PATH_PART})+`, 'gi')

function redact(text, secrets) {
  let clean = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|§[\da-fk-or]/gi, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\\\//g, '/')
  for (const secret of secrets) clean = clean.replaceAll(secret, HIDDEN)
  return clean
    .replace(/(["']?(?:authorization|proxy-authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*).*/gi, '$1' + HIDDEN)
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+/-]+=*/gi, HIDDEN)
    .replace(/\bXBL3\.0\s+x=[^\s"']+/gi, HIDDEN)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, HIDDEN)
    .replace(SECRET_ARG, '$1' + HIDDEN)
    .replace(SECRET_FIELD, '$1' + HIDDEN)
    .replace(URL, '[地址已隐藏]')
    .replace(SERVER_ADDRESS, '$1[地址已隐藏]')
    .replace(/(\[准备\][ \t]*账户：).*/g, '$1' + HIDDEN)
    .replace(LOCAL_PATH, (value) => {
      const jar = /[/\\]([a-z\d][a-z\d._+-]*\.jar)["']?\s*$/i.exec(value)?.[1]
      return jar ? `[路径已隐藏]/${jar}` : '[路径已隐藏]'
    })
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[地址已隐藏]')
    .replace(/\blocalhost(?::\d{1,5})?\b/gi, '[地址已隐藏]')
    .replace(DNS_ADDRESS, (value, offset, line) => {
      // Java 堆栈的 (File.java:42) 与主机加端口形状相同。
      if (line[offset - 1] === '(' && line[offset + value.length] === ')' && /\.(?:java|kt|kts|scala|groovy):\d+$/i.test(value)) return value
      return '[地址已隐藏]'
    })
    .replace(IP_ADDRESS, (value) => {
      const address = value.startsWith('[') ? value.slice(1, value.indexOf(']')) : value
      if (isIP(address) || isIP(address.replace(/:\d+$/, '')) === 4) return '[地址已隐藏]'
      const bare = address.replace(/\.$/, '')
      return isIP(bare) ? '[地址已隐藏]' + address.slice(bare.length) : value
    })
}

function knownSecrets() {
  if (!store.has('launcherAccounts')) return []
  const secrets = new Set()
  for (const { id } of listAccounts().items) {
    const account = getInternalAccount(id)
    for (const value of [account?.accessToken, account?.refreshToken, account?.clientToken]) {
      if (typeof value === 'string' && value.length >= 6) secrets.add(value)
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

async function selectLog(inst, source, file) {
  if (source !== undefined && !['game', 'launcher', 'crash'].includes(source)) throw new Error('不支持的求助报告来源')
  if (file !== undefined && file !== '') {
    if (!source || typeof file !== 'string' || /[/\\:\x00-\x1f]/.test(file) || DUMP_NAME.test(file)) {
      throw new Error('不支持的求助报告文件')
    }
    const allowed = source === 'game' ? ['latest.log', 'debug.log'].includes(file)
      : source === 'crash' ? /^crash-.+\.txt$/i.test(file) : /.+\.log$/i.test(file)
    if (!allowed) throw new Error('不支持的求助报告文件')
    return { source, name: file }
  }
  const { items, crashes } = await listLogs(inst)
  const game = items.find(item => item.source === 'game' && item.name === 'latest.log') || items.find(item => item.source === 'game')
  const launcher = items.find(item => item.source === 'launcher' && !DUMP_NAME.test(item.name))
  const crash = crashes[0] && { source: 'crash', name: crashes[0].name }
  if (source) return { game, launcher, crash }[source]
  return game || launcher || crash
}

async function readExcerptInput(inst, { source, name }) {
  const paths = instancePaths(inst)
  const dir = { game: path.join(paths.gameDir, 'logs'), launcher: paths.logsDir, crash: paths.crashDir }[source]
  const file = path.join(dir, name)
  try {
    // 日志目录不能被重定向，显式配置的实例目录仍可位于其他位置。
    const [directory, entry] = await Promise.all([fs.lstat(dir), fs.lstat(file)])
    if (!directory.isDirectory() || !entry.isFile()) throw new Error('日志不是普通文件')
    const handle = await fs.open(file, 'r')
    try {
      const size = (await handle.stat()).size
      const offset = source === 'crash' ? 0 : Math.max(0, size - FILE_BYTES)
      const buffer = Buffer.alloc(Math.min(size, FILE_BYTES))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      let text = buffer.toString('utf8', 0, bytesRead)
      if (offset) {
        const header = Buffer.alloc(4096)
        const { bytesRead: headerBytes } = await handle.read(header, 0, header.length, 0)
        if (header.toString('utf8', 0, headerBytes).split(/\r?\n/).some(line => DUMP_START.test(line))) {
          return { text: '', omitted: true }
        }
        const newline = text.indexOf('\n')
        text = newline < 0 ? '' : text.slice(newline + 1)
        const firstRecord = LOG_RECORD.exec(text)
        text = firstRecord ? text.slice(firstRecord.index) : ''
      }
      if (offset + bytesRead < size) text = text.slice(0, Math.max(0, text.lastIndexOf('\n')))
      if (/\x00/.test(text)) return { text: '', omitted: true }
      const lines = text.split(/\r?\n|\r/)
      const dump = lines.findIndex(line => DUMP_START.test(line))
      return { text: (dump < 0 ? lines : lines.slice(0, dump)).join('\n'), omitted: dump >= 0 }
    } finally {
      await handle.close()
    }
  } catch {
    throw new Error('无法读取所选日志')
  }
}

function diagnosticLines(text, hints) {
  const lines = text.trimEnd().split('\n')
  const evidence = new Set(hints.flatMap(hint => hint.evidence.map(entry => entry.line - 1)))
  const selected = new Set()
  for (let index = 0; index < lines.length && selected.size < EXCERPT_LINES; index++) {
    if ((!evidence.has(index) && !ERROR_LINE.test(lines[index])) || STACK_FRAME.test(lines[index])) continue
    selected.add(index)
    for (let next = index + 1; next < lines.length && next <= index + 8 && selected.size < EXCERPT_LINES; next++) {
      if (!STACK_FRAME.test(lines[next])) break
      selected.add(next)
    }
  }
  if (!selected.size) return lines.filter(line => line.trim()).slice(-24)
  return [...selected].map(index => lines[index])
}

const onlyVersion = (value) => typeof value === 'string' && /^[a-z\d][a-z\d._+-]{0,63}$/i.test(value) ? value : ''

export async function createSupportReport(inst, { source, file } = {}) {
  const selected = await selectLog(inst, source, file)
  const input = selected ? await readExcerptInput(inst, selected) : { text: '', omitted: false }
  const secrets = knownSecrets()
  const javaVersion = /(?:^\s*Java Version:\s*|\[准备\]\s*Java\s+|\b(?:java|openjdk) version\s+"?|\bJava is [^\n,]+, version\s+)(\d{1,2}(?:[._+-][\da-z]+)*)/im.exec(input.text)?.[1]
  const javaMajor = Number(/^(?:1\.)?(\d+)/.exec(javaVersion || '')?.[1]) || getSessionSnapshot(inst.id)?.javaMajor || 0
  const java = javaVersion ? redact(javaVersion, secrets) : javaMajor || '未知'
  const loader = [onlyVersion(inst.loader) || 'vanilla', onlyVersion(inst.loaderVersion)].filter(Boolean).join(' ')
  const mc = redact(onlyVersion(inst.mc), secrets)
  const details = selected?.source === 'crash' ? input.text.search(SYSTEM_DETAILS) : -1
  const text = redact(details < 0 ? input.text : input.text.slice(0, details), secrets)
  const hints = analyzeCrash(text, { javaMajor, mc, memory: inst.memory?.max, sourceFile: 'log' })
  const limit = line => line.length > LINE_LENGTH ? line.slice(0, LINE_LENGTH) + ' …（已截断）' : line
  const sourceLabel = { game: '游戏日志', launcher: '启动器日志', crash: '游戏崩溃报告' }
  const report = [
    'MC Toolbox 求助报告',
    `Minecraft：${mc || '未知'}`,
    `加载器：${redact(loader, secrets)}`,
    `Java：${java}`,
    `来源：${sourceLabel[selected?.source] || '无可用日志'}`
  ]
  if (hints.length) {
    report.push('', '诊断提示')
    for (const { title, detail, suggestion } of hints) report.push(limit(`- ${title}：${detail} ${suggestion}`))
  }
  const excerpt = diagnosticLines(text, hints)
  report.push('', '日志片段', ...(excerpt.length ? excerpt.map(limit) : ['（无可用片段）']))
  if (input.omitted) report.push('', '（已排除原始转储）')
  return { filename: 'mc-toolbox-support-report.txt', text: report.join('\n') + '\n' }
}
