import net from 'node:net'
import { addLog, getStore, nowText, saveStore, touchPush } from './store.ts'
import { broadcast } from './bus.ts'
import { lookupProductName, prunePlanCache } from './plandb.ts'
import type { PushChannel, Tag } from './types.ts'

const timers = new Map<string, NodeJS.Timeout>()
const lastError = new Map<string, number>()

function emitLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, channel: PushChannel) {
  const settings = getStore().settings
  const rank = { debug: 0, info: 1, warn: 2, error: 3 }
  if (rank[level] < rank[settings.logLevel]) return
  const log = addLog({ level, source: 'Push', message, deviceId: channel.id })
  broadcast({ type: 'log', data: log })
}

function throttle(key: string, ms = 20000) {
  const now = Date.now()
  const prev = lastError.get(key) ?? 0
  if (now - prev < ms) return false
  lastError.set(key, now)
  return true
}

function snapshot(channel: PushChannel): Tag[] {
  const tags = getStore().tags.filter((tag) => tag.enabled)
  if (channel.tagFilter === 'group' && channel.tagGroups?.length) {
    return tags.filter((tag) => tag.group && channel.tagGroups?.includes(tag.group))
  }
  return tags
}

// ── 变化推送：点位值读入内存，仅值（或质量）发生变化的点位写入数据库 ──
const lastPushed = new Map<string, Map<string, { value: string | number | boolean | null; quality: string }>>()

/** 匹配「卷曲X完成长度」点位，返回前缀（如「卷曲1」）；不匹配返回 null */
function windingQtyBase(name: string): string | null {
  const m = /^(.*卷曲\d)完成长度$/.exec(name)
  return m ? m[1] : null
}

/** 匹配「卷曲X开始」/「卷曲X完成」触发信号点位，返回前缀（如「卷曲1」）；不匹配返回 null */
function windingTriggerBase(name: string): string | null {
  const m = /^(.*卷曲\d)(开始|完成)$/.exec(name)
  return m ? m[1] : null
}

/** 不写数据库的点位：高速连续波动量（如「卷曲速度」）只保留内存当前值 */
function excludedFromPush(tag: Tag): boolean {
  return tag.name === '卷曲速度' || tag.name.endsWith('卷曲速度')
}

/** 布尔信号是否为「真」（true / 1 / 'true' / '1'） */
function isOn(v: unknown): boolean {
  return v === true || v === 1 || String(v) === '1' || String(v).toLowerCase() === 'true'
}

function changedTags(channel: PushChannel): Tag[] {
  const tags = snapshot(channel)
  const last = lastPushed.get(channel.id)
  // 从未读到过值的点位（如设备尚未启用/首次轮询前）不推送，避免空值垃圾入库
  const readable = tags.filter(
    (tag) =>
      tag.currentValue !== null &&
      tag.currentValue !== undefined &&
      // 「卷曲速度」等连续波动量只读入内存显示，不写数据库
      !excludedFromPush(tag),
  )
  if (!last) return readable
  // 「卷曲X完成长度」在 PLC 里持续累计，不随自身值变化入库；
  // 仅当同一设备的「卷曲X完成」信号变化时，随触发信号一起写入当前长度
  const base = readable.filter((tag) => {
    if (windingQtyBase(tag.name)) return false
    const prev = last.get(tag.id)
    if (!prev) return true
    return prev.value !== (tag.currentValue ?? null) || prev.quality !== tag.quality
  })
  const extra: Tag[] = []
  for (const trigger of base) {
    const baseName = windingTriggerBase(trigger.name)
    if (!baseName) continue
    // 仅在完成信号从 true→false（下降沿，即卷曲结束）时写入当前完成长度
    const prev = last.get(trigger.id)
    if (!prev || !isOn(prev.value) || isOn(trigger.currentValue)) continue
    const qty = readable.find(
      (t) => t.deviceName === trigger.deviceName && t.name === `${baseName}完成长度`,
    )
    if (qty && !extra.includes(qty)) extra.push(qty)
  }
  return [...base, ...extra]
}

type PushedSnap = { id: string; value: string | number | boolean | null; quality: string }

function commitPushed(channel: PushChannel, sent: Tag[], snap?: PushedSnap[]) {
  let last = lastPushed.get(channel.id)
  if (!last) {
    last = new Map()
    lastPushed.set(channel.id, last)
  }
  // 优先按“发送时刻”的值快照提交：推送期间点位可能已翻转（如完成脉冲 1→0），
  // 若按提交时刻的实时值提交，会把已推送的边沿误标为已处理，造成下次变化漏推
  if (snap) {
    for (const s of snap) last.set(s.id, { value: s.value, quality: s.quality })
    return
  }
  for (const tag of sent) {
    last.set(tag.id, { value: tag.currentValue ?? null, quality: tag.quality })
  }
}

function tagValue(tag: Tag) {
  return {
    id: tag.id,
    name: tag.name,
    device: tag.deviceName,
    address: tag.address,
    value: tag.currentValue ?? null,
    unit: tag.unit ?? '',
    quality: tag.quality,
  }
}

/**
 * 取「卷曲X完成」对应的计划号：同一设备下「卷曲X规格」/「卷曲X计划」点位的当前值。
 * （这两个点位在 PLC 里绑定的是 MES_WIND1_PLAN / MES_WIND2_PLAN 计划号）
 * 变化推送模式下相关点位可能不在本次推送体里，找不到时回退查内存点位表。
 */
function findWindingPlanNo(
  values: ReturnType<typeof payload>['values'],
  device: string,
  name: string,
): string | undefined {
  const m = /^(.*卷曲\d)(开始|完成)$/.exec(name)
  if (!m) return undefined
  const tag =
    values.find((v) => v.device === device && v.name === `${m[1]}规格`) ??
    values.find((v) => v.device === device && v.name === `${m[1]}计划`)
  if (tag) {
    const s = String(tag.value ?? '').trim()
    if (s) return s
  }
  const st = getStore().tags.find(
    (t) => t.deviceName === device && (t.name === `${m[1]}规格` || t.name === `${m[1]}计划`),
  )
  const s2 = st ? String(st.currentValue ?? '').trim() : ''
  return s2 || undefined
}

function payload(channel: PushChannel, sent?: Tag[]) {
  const tags = sent ?? changedTags(channel)
  return {
    ts: nowText(),
    channel: channel.name,
    values: tags.map(tagValue),
  }
}

function setStatus(channel: PushChannel, status: PushChannel['status']) {
  if (channel.status === status && status !== 'running') return
  channel.status = status
  if (status === 'running') touchPush(channel)
  else channel.updatedAt = nowText()
  saveStore()
  broadcast({ type: 'push', data: { ...channel } })
}

// ── TDengine（REST）写入：dbType === 'tdengine' ─────────────────
// 目标：db_sync.data_logging（与 DB_Sync 报表系统共用，历史数据连续）
let tdIdSeq: number | null = null // id 自增序列，首次推送时从库中 MAX(id) 续接

function tdEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/** 由毫秒时间戳 + 微秒偏移生成唯一 ts 字面量（本地墙钟语义） */
function tdTs(epochMs: number, offsetUs: number): string {
  const d = new Date(epochMs)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const frac = String(d.getMilliseconds() * 1000 + offsetUs).padStart(6, '0') // 墙钟毫秒*1000 + 点位微秒偏移
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${frac}`
  )
}

async function pushTdengine(channel: PushChannel, body: ReturnType<typeof payload>) {
  const host = channel.dbHost || '127.0.0.1'
  const port = channel.dbPort || 6041
  const database = channel.database || 'db_sync'
  const table = channel.table || 'data_logging'
  const user = channel.dbUsername || 'root'
  const pass = channel.dbPassword || 'taosdata'
  const url = `http://${host}:${port}/rest/sql/${database}`

  // 首次推送：续接 id 自增序列
  if (tdIdSeq === null) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') },
        body: `SELECT MAX(\`id\`) FROM \`${table}\``,
        signal: AbortSignal.timeout(5000),
      })
      const j = (await r.json()) as { data?: unknown[][] }
      tdIdSeq = Number(j.data?.[0]?.[0] ?? 0) || 0
    } catch {
      tdIdSeq = 0
    }
    console.log(`[Push] TDengine id 序列续接自 ${tdIdSeq}`)
  }

  const specByPlanNo = new Map<string, string | undefined>()
  const rows: string[] = []
  for (const [i, item] of body.values.entries()) {
    const isOn = String(item.value ?? '') === '1' || item.value === true
    let spec: string | undefined
    if (isOn) {
      const planNo = findWindingPlanNo(body.values, item.device, item.name)
      if (planNo) {
        if (!specByPlanNo.has(planNo)) specByPlanNo.set(planNo, await lookupProductName(planNo))
        spec = specByPlanNo.get(planNo)
      }
    }
    tdIdSeq! += 1
    const ts = tdTs(Date.now(), i) // 推送时刻(毫秒) + 点位序号错开微秒，避免同 ts 覆盖
    rows.push(
      `('${ts}',${tdIdSeq!},'${spec == null ? '' : tdEscape(spec)}','${tdEscape(item.id)}',` +
        `'${tdEscape(item.name)}','${tdEscape(item.device)}','${tdEscape(String(item.value ?? ''))}','${tdEscape(item.quality)}')`,
    )
  }

  // 分块写入：每次 1000 行，避免首次全量推送时单条 SQL 超长
  for (let ci = 0; ci < rows.length; ci += 1000) {
    const sql =
      `INSERT INTO \`${table}\` (ts, id, \`卷曲规格\`, tag_id, tag_name, device_name, value, quality) VALUES ` +
      rows.slice(ci, ci + 1000).join(' ')
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
        'Content-Type': 'text/plain',
      },
      body: sql,
      signal: AbortSignal.timeout(5000),
    })
    const j = (await res.json()) as { status?: string; code?: number; desc?: string }
    // TDengine 3.x REST 成功时只返回 code=0（无 status 字段），两种格式都要兼容
    const codeBad = typeof j.code === 'number' && j.code !== 0
    const statusBad = j.status !== undefined && j.status !== 'succ'
    if (codeBad || statusBad) {
      throw new Error(`TDengine 写入失败: ${j.desc || JSON.stringify(j)}`)
    }
  }
}

// ── 边沿队列：轮询发现「卷曲X完成/开始」跳变时立即入队并触发推送，
//    即使推送在途（互斥跳过）或推送耗时，边沿值也不会丢 —— 推送体里会带上队列中的历史值
const _edgeQueue = new Map<string, Array<{ value: string | number | boolean | null; quality: string }>>()

export function notifyIfTrigger(tag: Tag, prevValue: unknown) {
  if (!windingTriggerBase(tag.name)) return
  if (isOn(prevValue) === isOn(tag.currentValue)) return
  const q = _edgeQueue.get(tag.id) ?? []
  q.push({ value: tag.currentValue ?? null, quality: tag.quality })
  _edgeQueue.set(tag.id, q)
  for (const ch of getStore().pushChannels) {
    if (ch.enabled) void pushOnce(ch)
  }
}

/** 取出边沿队列（peek，不删除；成功提交后按条数清理） */
function peekEdges(): Array<{ tag: Tag; key: string; entries: Array<{ value: string | number | boolean | null; quality: string }> }> {
  const out: Array<{ tag: Tag; key: string; entries: Array<{ value: string | number | boolean | null; quality: string }> }> = []
  for (const [id, entries] of _edgeQueue) {
    if (!entries.length) continue
    const tag = getStore().tags.find((t) => t.id === id)
    if (!tag) { _edgeQueue.delete(id); continue }
    out.push({ tag, key: id, entries })
  }
  return out
}

function dropEdges(taken: Array<{ key: string; entries: unknown[] }>) {
  for (const t of taken) {
    const q = _edgeQueue.get(t.key)
    if (!q) continue
    q.splice(0, Math.min(t.entries.length, q.length))
    if (!q.length) _edgeQueue.delete(t.key)
  }
}

const _pushingChans = new Set<string>()
async function pushOnce(channel: PushChannel) {
  // 并发互斥：上一批推送尚未完成时跳过本次，避免同一变化被重复推送
  // （推送耗时超过轮询间隔时，下一个 tick 在 commitPushed 之前会再次把同一点位判为“有变化”）
  if (_pushingChans.has(channel.id)) return
  _pushingChans.add(channel.id)
  try {
    await pushOnceInner(channel)
  } finally {
    _pushingChans.delete(channel.id)
  }
}

async function pushOnceInner(channel: PushChannel) {
  const sent = changedTags(channel)
  const taken = peekEdges()
  // 边沿伪点位：携带入队时刻的值（可能与当前内存值不同，如脉冲 1→0 全程发生在推送在途期间）
  const edges: Tag[] = taken.flatMap((t) =>
    t.entries.map((e) => ({ ...t.tag, currentValue: e.value, quality: e.quality })))
  // 合并去重：相邻同 tag 同值同质量只保留一条
  const all: Tag[] = []
  for (const t of [...sent, ...edges]) {
    const p = all[all.length - 1]
    if (p && p.id === t.id && p.currentValue === t.currentValue && p.quality === t.quality) continue
    all.push(t)
  }
  if (!all.length) return // 无变化不推送，也不写库
  const body = payload(channel, all)
  // 发送时刻的值快照（payload 内已是此值），推送完成后按快照提交
  const sentSnap: PushedSnap[] = all.map((t) => ({
    id: t.id, value: t.currentValue ?? null, quality: t.quality,
  }))
  const text = JSON.stringify(body)
  try {
    if (channel.type === 'http') {
      if (!channel.url) throw new Error('未配置请求地址')
      const headers: Record<string, string> = { 'Content-Type': channel.contentType || 'application/json' }
      if (channel.headers) Object.assign(headers, JSON.parse(channel.headers))
      const res = await fetch(channel.url, {
        method: channel.method || 'POST',
        headers,
        body: text,
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } else if (channel.type === 'tcp') {
      if (!channel.host || !channel.tcpPort) throw new Error('未配置 TCP 目标')
      await new Promise<void>((resolve, reject) => {
        const socket = net.createConnection({ host: channel.host!, port: channel.tcpPort! }, () => {
          socket.write(`${text}\n`, () => {
            socket.end()
            resolve()
          })
        })
        socket.setTimeout(3000)
        socket.on('timeout', () => {
          socket.destroy()
          reject(new Error('TCP 超时'))
        })
        socket.on('error', reject)
      })
    } else if (channel.type === 'mqtt') {
      const mqtt = await import('mqtt')
      const url = `mqtt://${channel.broker}:${channel.port || 1883}`
      await new Promise<void>((resolve, reject) => {
        const client = mqtt.connect(url, {
          clientId: channel.clientId || `plc-aotu-${channel.id}`,
          username: channel.username,
          password: channel.password,
          connectTimeout: 3000,
        })
        const done = (error?: Error) => {
          client.end(true)
          if (error) reject(error)
          else resolve()
        }
        client.on('connect', () => {
          client.publish(channel.topic || 'plc/data', text, { qos: channel.qos ?? 0 }, (error) => {
            done(error || undefined)
          })
        })
        client.on('error', (error) => done(error))
      })
    } else if (channel.type === 'mysql') {
      if (channel.dbType === 'tdengine') {
        await pushTdengine(channel, body)
      } else {
      const mysql = await import('mysql2/promise')
      if (!channel.dbHost || !channel.database || !channel.table) throw new Error('未配置数据库')
      const conn = await mysql.createConnection({
        host: channel.dbHost,
        port: channel.dbPort || 3306,
        user: channel.dbUsername,
        password: channel.dbPassword,
        database: channel.database,
        connectTimeout: 3000,
      })
      try {
        if (channel.createTable !== false) {
          await conn.query(
            `CREATE TABLE IF NOT EXISTS \`${channel.table}\` (
              id BIGINT PRIMARY KEY AUTO_INCREMENT,
              ts DATETIME,
              tag_id VARCHAR(64),
              tag_name VARCHAR(128),
              device_name VARCHAR(128),
              value VARCHAR(255),
              quality VARCHAR(32)
            )`
          )
        }
        const specByPlanNo = new Map<string, string | undefined>()
        for (const item of body.values) {
          const isOn = String(item.value ?? '') === '1' || item.value === true
          let spec: string | undefined
          if (isOn) {
            const planNo = findWindingPlanNo(body.values, item.device, item.name)
            if (planNo) {
              // 同一次推送内同一计划号只查一次（lookupProductName 内部还有 5 分钟缓存）
              if (!specByPlanNo.has(planNo)) specByPlanNo.set(planNo, await lookupProductName(planNo))
              spec = specByPlanNo.get(planNo)
            }
          }
          if (spec !== undefined) {
            // 卷曲完成 → 计划号对应 ProductName 写入「卷曲规格」列
            await conn.query(
              `INSERT INTO \`${channel.table}\` (ts, tag_id, tag_name, device_name, value, quality, \`卷曲规格\`) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [body.ts, item.id, item.name, item.device, String(item.value ?? ''), item.quality, spec],
            )
          } else {
            await conn.query(
              `INSERT INTO \`${channel.table}\` (ts, tag_id, tag_name, device_name, value, quality) VALUES (?, ?, ?, ?, ?, ?)`,
              [body.ts, item.id, item.name, item.device, String(item.value ?? ''), item.quality],
            )
          }
        }
      } finally {
        await conn.end()
      }
      }
    }
    commitPushed(channel, all, sentSnap)
    dropEdges(taken)
    touchPush(channel)
    setStatus(channel, 'running')
  } catch (error) {
    setStatus(channel, 'error')
    if (throttle(`push-${channel.id}`)) {
      emitLog('error', `通道 [${channel.name}] 推送失败: ${(error as Error).message}`, channel)
    }
  }
}

function schedule(channel: PushChannel) {
  stopOne(channel.id)
  if (!channel.enabled) {
    if (channel.status !== 'stopped') setStatus(channel, 'stopped')
    return
  }
  const interval = Math.max(50, channel.pushInterval || 1000)
  void pushOnce(channel)
  timers.set(channel.id, setInterval(() => {
    const current = getStore().pushChannels.find((item) => item.id === channel.id)
    if (current) void pushOnce(current)
  }, interval))
}

function stopOne(id: string) {
  const timer = timers.get(id)
  if (timer) clearInterval(timer)
  timers.delete(id)
}

export function syncPusher() {
  const channels = getStore().pushChannels
  const enabled = new Set(channels.filter((item) => item.enabled).map((item) => item.id))
  for (const id of [...timers.keys()]) {
    if (!enabled.has(id)) stopOne(id)
  }
  prunePlanCache()
  for (const channel of channels) schedule(channel)
}

export function stopPusher() {
  for (const id of [...timers.keys()]) stopOne(id)
}
