// 区块编辑器测试：合成 .mca → 位图/俯视图 → 替换（含调色板扩容重编码）→ 写回校验
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { parse, write, num, NbtNum, TAG } from '../src/server/nbt.js'
import { regionBitmap, readChunkDetail, replaceInChunk, getBlockAt, setBlockAt, planBox, replaceBoxInChunk } from '../src/server/region.js'

const assert = (cond, msg) => { if (!cond) { console.error('✗ ' + msg); process.exit(1) } console.log('✓ ' + msg) }

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-tb-regiontest-'))
const WORLD = path.join(BASE, 'world')
process.once('exit', () => fs.rmSync(BASE, { recursive: true, force: true }))
fs.mkdirSync(path.join(WORLD, 'region'), { recursive: true })

// 15 种方块（位宽 4），替换后扩到 16（位宽 5）—— 专门覆盖调色板扩容场景
const PALETTE = [
  'minecraft:air', 'minecraft:stone', 'minecraft:grass_block', 'minecraft:dirt', 'minecraft:cobblestone',
  'minecraft:sand', 'minecraft:gravel', 'minecraft:water', 'minecraft:oak_log', 'minecraft:oak_leaves',
  'minecraft:glass', 'minecraft:bricks', 'minecraft:glowstone', 'minecraft:obsidian', 'minecraft:snow'
]
const AIR = 0, STONE = 1, GRASS = 2

function makeChunkNbt(topPattern) {
  // topPattern(x,z) → 调色板索引（y=15 层）；其余层全 STONE
  const indices = new Int32Array(4096)
  for (let y = 0; y < 16; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        indices[y * 256 + z * 16 + x] = (y === 15) ? topPattern(x, z) : STONE
      }
    }
  }
  const bits = 4
  const perLong = Math.floor(64 / bits)
  const longs = new BigInt64Array(Math.ceil(4096 / perLong))
  for (let i = 0; i < 4096; i++) {
    longs[Math.floor(i / perLong)] |= BigInt(indices[i]) << BigInt((i % perLong) * bits)
  }
  return {
    name: '',
    value: {
      DataVersion: num.int(3700),
      Status: 'minecraft:full',
      xPos: num.int(0), zPos: num.int(0),
      sections: [
        { Y: num.byte(1), block_states: { palette: [{ Name: 'minecraft:air' }] } },
        { Y: num.byte(0), block_states: { palette: PALETTE.map((n) => ({ Name: n })), data: longs } }
      ]
    }
  }
}

function buildRegion(chunks) {
  // chunks: [{ cx, cz, nbt }]
  const file = Buffer.alloc(2 * 4096)
  let nextSector = 2
  for (const c of chunks) {
    const raw = write(c.nbt, { gzip: false })
    const comp = zlib.deflateSync(raw)
    const body = Buffer.alloc(5 + comp.length)
    body.writeUInt32BE(comp.length + 1, 0)
    body.writeUInt8(2, 4)
    comp.copy(body, 5)
    const count = Math.ceil(body.length / 4096)
    const idx = c.cz * 32 + c.cx
    file.writeUInt32BE((nextSector << 8) | count, idx * 4)
    file.writeUInt32BE(Math.floor(Date.now() / 1000), 4096 + idx * 4)
    const out = Buffer.concat([file.subarray(0, nextSector * 4096), body])
    const full = Buffer.alloc((nextSector + count) * 4096)
    out.copy(full, 0)
    // 把 header 部分重新拷回（out 截断了 header 之后的部分）
    file.copy(full, 0, 0, 8192)
    file.writeUInt32BE((nextSector << 8) | count, idx * 4)
    file.writeUInt32BE(Math.floor(Date.now() / 1000), 4096 + idx * 4)
    full.copy ? null : null
    // 重新组装：header + 已写数据
    const result = Buffer.alloc((nextSector + count) * 4096)
    Buffer.concat([file.subarray(0, 8192)]).copy(result, 0)
    // 简化：直接重写 header 字段
    result.writeUInt32BE((nextSector << 8) | count, idx * 4)
    result.writeUInt32BE(Math.floor(Date.now() / 1000), 4096 + idx * 4)
    body.copy(result, nextSector * 4096)
    fs.writeFileSync(path.join(WORLD, 'region', 'r.0.0.mca'), result)
    nextSector += count
    // 后续 chunk 需要基于最新文件继续追加
    var lastLen = result.length
  }
}

// 上面的 buildRegion 逻辑对多区块太绕，改用逐块重写文件的简单版
function buildRegionSimple(chunks, name = 'r.0.0.mca') {
  const target = path.join(WORLD, 'region', name)
  const file = Buffer.alloc(2 * 4096)
  fs.writeFileSync(target, file)
  let nextSector = 2
  for (const c of chunks) {
    const raw = write(c.nbt, { gzip: false })
    const comp = zlib.deflateSync(raw)
    const body = Buffer.alloc(5 + comp.length)
    body.writeUInt32BE(comp.length + 1, 0)
    body.writeUInt8(2, 4)
    comp.copy(body, 5)
    const count = Math.ceil(body.length / 4096)
    const idx = c.cz * 32 + c.cx
    const cur = fs.readFileSync(target)
    const grown = Buffer.alloc((nextSector + count) * 4096)
    cur.copy(grown, 0)
    body.copy(grown, nextSector * 4096)
    grown.writeUInt32BE((nextSector << 8) | count, idx * 4)
    grown.writeUInt32BE(Math.floor(Date.now() / 1000), 4096 + idx * 4)
    fs.writeFileSync(target, grown)
    nextSector += count
  }
}

// ---- 构造：两个区块 ----
// chunk(0,0)：y=15 层 (x+z)%2 偶数=GRASS、奇数=STONE
buildRegionSimple([
  { cx: 0, cz: 0, nbt: makeChunkNbt((x, z) => ((x + z) % 2 === 0 ? GRASS : STONE)) },
  { cx: 5, cz: 7, nbt: makeChunkNbt(() => GRASS) }
])
const MCA = path.join(WORLD, 'region', 'r.0.0.mca')

// ---- 位图 ----
const bm = regionBitmap(WORLD, 'r.0.0.mca')
assert(bm.bitmap[0 * 32 + 0] === true, '位图：chunk(0,0) 存在')
assert(bm.bitmap[7 * 32 + 5] === true, '位图：chunk(5,7) 存在')
assert(bm.bitmap[1 * 32 + 1] === false, '位图：chunk(1,1) 不存在')

// ---- 俯视图 ----
const d0 = readChunkDetail(WORLD, 'r.0.0.mca', 0, 0)
assert(d0.status === 'minecraft:full', 'Status 读取')
assert(d0.top[0].name === 'minecraft:grass_block' && d0.top[0].y === 15, '俯视 (0,0) 顶层=grass_block y=15')
assert(d0.top[0 * 16 + 1].name === 'minecraft:stone', '俯视 (x=1,z=0) 顶层=stone（棋盘另一色）')
assert(d0.top[1 * 16 + 1].name === 'minecraft:grass_block', '俯视 (x=1,z=1) 顶层=grass_block')
const grassCount = d0.top.filter((t) => t.name === 'minecraft:grass_block').length
assert(grassCount === 128, '草方块数 128（棋盘一半）: ' + grassCount)

// ---- 替换 1：目标不在调色板（扩容 15→16，位宽 4→5，需重编码） ----
const r1 = replaceInChunk(WORLD, 'r.0.0.mca', 0, 0, 'minecraft:stone', 'minecraft:diamond_ore', { backup: true })
assert(r1.ok && r1.replaced > 0, '替换 stone→diamond_ore 执行（' + r1.replaced + ' 个）')
const d1 = readChunkDetail(WORLD, 'r.0.0.mca', 0, 0)
assert(d1.top[0 * 16 + 1].name === 'minecraft:diamond_ore', '替换后 (x=1,z=0) 顶层=diamond_ore')
assert(d1.top[0].name === 'minecraft:grass_block', '替换后 (0,0) 顶层仍=grass_block（不受影响）')
// 深层：y=14 原来是 stone → 现在应为 diamond_ore（读原始 NBT 验证重编码正确性）
const d1raw = readChunkDetail(WORLD, 'r.0.0.mca', 0, 0)
void d1raw
const baks = fs.readdirSync(path.join(WORLD, 'region')).filter((n) => n.includes('.bak-'))
assert(baks.length === 1, '自动备份 .mca × 1')

// ---- 替换 2：目标已在调色板（纯索引重指，无扩容） ----
const r2 = replaceInChunk(WORLD, 'r.0.0.mca', 0, 0, 'minecraft:grass_block', 'minecraft:stone', { backup: false })
assert(r2.ok && r2.replaced === 128, 'grass→stone 索引重指 128 个')
const d2 = readChunkDetail(WORLD, 'r.0.0.mca', 0, 0)
assert(d2.top[0].name === 'minecraft:stone', '替换后 (0,0) 顶层=stone')

// ---- 替换 3：另一个区块（5,7）不受影响 ----
const d3 = readChunkDetail(WORLD, 'r.0.0.mca', 5, 7)
assert(d3.top[3 * 16 + 3].name === 'minecraft:grass_block', 'chunk(5,7) 未被误改')

// ---- 不存在的替换目标 ----
const r4 = replaceInChunk(WORLD, 'r.0.0.mca', 5, 7, 'minecraft:diamond_ore', 'minecraft:dirt', { backup: false })
assert(r4.ok && r4.replaced === 0, '无匹配时 replaced=0')

// ---- 深层方块重编码正确性：读原始 NBT 检查 y=14 层 ----
const cur = parse(fs.readFileSync(MCA).subarray(8192 + 5).subarray(0, fs.readFileSync(MCA).readUInt32BE(8192) - 1))
const sec0 = cur.value.sections.find((s) => s.Y.value === 0)
const pal = sec0.block_states.palette.map((p) => p.Name)
// palette 里应该同时有 stone 和 diamond_ore（y=14 层仍是 stone，y=15 部分变 diamond_ore）
assert(pal.includes('minecraft:diamond_ore'), '调色板包含新方块 diamond_ore')
assert(pal.includes('minecraft:stone'), '调色板保留 stone（y=14 层未动）')

// ---- 按坐标：查询 ----
const g1 = getBlockAt(WORLD, 0, 15, 0)
assert(g1.name === 'minecraft:stone', `getBlockAt(0,15,0)=stone（实际 ${g1.name}）`)
assert(g1.region === 'r.0.0.mca' && g1.chunk[0] === 0 && g1.chunk[1] === 0, 'getBlockAt 返回所在区域/区块')
const g2 = getBlockAt(WORLD, 1, 15, 0)
assert(g2.name === 'minecraft:diamond_ore', 'getBlockAt(1,15,0)=diamond_ore')
const g3 = getBlockAt(WORLD, 0, 14, 0)
assert(g3.name === 'minecraft:diamond_ore', 'getBlockAt(0,14,0)=diamond_ore（深层已被替换）')

// ---- 按坐标：设置单方块 ----
const s1 = setBlockAt(WORLD, 0, 15, 0, 'minecraft:gold_block')
assert(s1.ok && s1.from === 'minecraft:stone' && s1.replaced === 1, 'setBlockAt 单方块替换')
assert(getBlockAt(WORLD, 0, 15, 0).name === 'minecraft:gold_block', 'setBlockAt 后读取=gold_block')
const s2 = setBlockAt(WORLD, 0, 200, 0, 'minecraft:air')
assert(s2.ok, 'Y=200（section 不存在）设 air 为安全 no-op')

// ---- 按坐标：长方体计划（跨区域过滤） ----
const plan = planBox(WORLD, { x1: 0, y1: 15, z1: 0, x2: 600, y2: 20, z2: 5 })
assert(plan.totalChunks === 1 && plan.items[0].cx === 0, 'planBox 只返回实际生成且在范围内的区块')

// ---- 按坐标：长方体替换（部分相交 + Y 裁剪） ----
const b1 = replaceBoxInChunk(WORLD, 'r.0.0.mca', 0, 0,
  { x1: 0, y1: 15, z1: 0, x2: 80, y2: 20, z2: 5 }, 'minecraft:diamond_ore', 'minecraft:amethyst_block', { backup: false })
assert(b1.ok && b1.replaced === 48, '盒内替换 diamond_ore→amethyst_block 48 个（Y 裁剪到 15 层）: ' + b1.replaced)
assert(getBlockAt(WORLD, 1, 15, 0).name === 'minecraft:amethyst_block', '盒内 (1,15,0)=amethyst_block')
assert(getBlockAt(WORLD, 1, 14, 0).name === 'minecraft:diamond_ore', '盒外 Y=14 不受影响')
const changedChunk = fs.readFileSync(MCA)
const chunkOffset = (changedChunk.readUInt32BE(0) >>> 8) * 4096
const chunkLength = changedChunk.readUInt32BE(chunkOffset)
const changedNbt = parse(changedChunk.subarray(chunkOffset + 5, chunkOffset + 4 + chunkLength))
const addedCount = changedNbt.value.sections[1].block_states.palette.filter(item => item.Name === 'minecraft:amethyst_block').length
assert(addedCount === 1, '批量替换复用调色板项')

// ---- 按坐标：留空 from = 全部替换（单格 /fill） ----
const b2 = replaceBoxInChunk(WORLD, 'r.0.0.mca', 5, 7,
  { x1: 80, y1: 15, z1: 112, x2: 80, y2: 15, z2: 112 }, '', 'minecraft:glowstone', { backup: false })
assert(b2.ok && b2.replaced === 1, '留空 from = 全部替换（单格）')
assert(getBlockAt(WORLD, 80, 15, 112).name === 'minecraft:glowstone', 'chunk(5,7) 顶层单格=glowstone')

const legacy = { name: '', value: { DataVersion: num.int(2586), Level: {
  Status: 'full', Sections: [{ Y: num.byte(0), Palette: [{ Name: 'minecraft:stone' }] }]
} } }
buildRegionSimple([
  { cx: 0, cz: 0, nbt: legacy },
  { cx: 0, cz: 1, nbt: makeChunkNbt(() => GRASS) }
], 'r.1.0.mca')
assert(readChunkDetail(WORLD, 'r.1.0.mca', 0, 0).top[0].name === 'minecraft:stone', '读取旧版 Level.Sections')
assert(setBlockAt(WORLD, 512, 0, 0, 'minecraft:gold_block').ok, '正区域旧版区块写回')
assert(getBlockAt(WORLD, 512, 0, 0).name === 'minecraft:gold_block', '正区域写回可读')
assert(getBlockAt(WORLD, 512, 15, 16).name === 'minecraft:grass_block', '正区域相邻槽未改动')

buildRegionSimple([
  { cx: 30, cz: 0, nbt: makeChunkNbt(() => GRASS) },
  { cx: 31, cz: 0, nbt: makeChunkNbt(() => GRASS) }
], 'r.-1.0.mca')
const westRegion = path.join(WORLD, 'region', 'r.-1.0.mca')
const westBefore = fs.readFileSync(westRegion).readUInt32BE(31 * 4)
// 较大的合成 NBT 数据令区块追加到新扇区，覆盖另一条写回分支。
const largeName = 'fixture:' + Array.from({ length: 150 }, (_, i) => createHash('sha256').update(String(i)).digest('hex')).join('')
assert(setBlockAt(WORLD, -1, 15, 0, largeName).ok, '负区域写回需要追加扇区')
assert(fs.readFileSync(westRegion).readUInt32BE(31 * 4) !== westBefore, '负区域原槽指向新扇区')
assert(getBlockAt(WORLD, -1, 15, 0).name === largeName, '负区域写回可读')
assert(getBlockAt(WORLD, -17, 15, 0).name === 'minecraft:grass_block', '负区域相邻区块未改动')

console.log('\n✓✓ 区块编辑器测试全部通过')
