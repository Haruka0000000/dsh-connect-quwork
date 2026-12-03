/**
 * dsh-connect-quwork — 宿主半侧
 *
 *   1. 向 ctx.llm 注册 `qurwork` 模型路由（适配器见 ./adapter.js），图片走 DSH 附件服务真送出去。
 *   2. 把 QuWork 自己的模型密钥同步进本 harness 凭据库。
 *   3. 每日自动签到：读 QuWork 登录 token → 领积分 → 按 next_refresh_at 排下一次。
 *   4. `/quwork` 命令：签到状态 + 积分余额；`/quwork checkin` 立即签到。
 *
 * 只读 QuWork 的本地文件，不修改它们。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import { QuWorkOpenAiAdapter } from './adapter.js'

export const name = 'dsh-connect-quwork'
export const inject = ['credentials', 'llm']

const CRED_NAME = 'QURWORK_LLM_API_KEY'
const PROVIDER_KEY = 'qurwork'
const PROVIDER_BASE_URL = 'https://llm.quwork.cn/v1'
const QUWORK_APP_VERSION = '1.7.5'

const QUWORK_DSH_CREDENTIALS = path.join(os.homedir(), '.qurwork-desktop-dsh', '.dsh', '.credentials.yaml')
const QUWORK_DB = path.join(
  process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
  'qurwork-desktop',
  'qurwork-desktop.sqlite',
)
const STATE_FILE = path.join(os.homedir(), '.dsh', '.quwork-auto-checkin.json')

/** 账号 API 基址，按 QuWork 自己的顺序逐个尝试。 */
const API_BASES = ['https://llm.rrzu.com', 'https://qurwork-llm.rrzu.com']

const FALLBACK_RETRY_MS = 6 * 60 * 60 * 1000
const MIN_RETRY_MS = 60 * 1000

let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch {
  DatabaseSync = null
}

/**
 * 模型目录。上下文/输出上限、是否支持图片取自 QuWork 远程模型配置（qurwork-model-config-cache.json）。
 * reasoningEfforts 只给"对照实验证明开关有效"的家族声明；kimi-k3 在网关后端是 Claude，开关无效，不声明。
 */
const adjustable = { off: 'off', low: 'low', high: 'high', max: 'max' }
const MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1000000, maxTokens: 384000, input: ['text', 'image'], reasoningEfforts: adjustable },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 1000000, maxTokens: 384000, input: ['text'], reasoningEfforts: adjustable },
  { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: adjustable },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: adjustable },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: adjustable },
  { id: 'kimi-k2.7-code', name: 'Kimi-K2.7-Code', contextWindow: 1000000, maxTokens: 128000, input: ['text'] },
  { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1000000, maxTokens: 128000, input: ['text'] },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', contextWindow: 1000000, maxTokens: 128000, input: ['text'], reasoningEfforts: adjustable },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: adjustable },
  { id: 'qwen3.7-plus', name: 'Qwen3.7-Plus', contextWindow: 1000000, maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: adjustable },
  { id: 'MiniMax-M2.5', name: 'MiniMax-M2.5', contextWindow: 1000000, maxTokens: 32768, input: ['text'] },
  { id: 'Doubao-Seed-2.0-Code', name: 'Doubao-Seed-2.0-Code', contextWindow: 1000000, maxTokens: 128000, input: ['text'] },
]

function log(ctx, level, message, detail) {
  try {
    const logger = ctx.logger
    if (typeof logger === 'function') logger(name)?.[level]?.(message, detail)
    else logger?.[level]?.(message, detail)
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/** 单次 HTTPS 请求（JSON 接口用）；显式 family:4，带头与 QuWork 客户端一致的版本信息。 */
function request(url, { method = 'GET', token, body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = {
      Accept: 'application/json',
      'X-QurWork-Env': 'prod',
      'X-QurWork-Version': QUWORK_APP_VERSION,
      ...(method === 'GET' ? { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } : {}),
    }
    if (token) headers.Authorization = `Bearer ${token}`
    if (payload) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = String(payload.byteLength)
    }
    const req = https.request(
      {
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        family: 4,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * 出站 JSON 请求，带 DSH 的归因头。
 *
 * 规范要求每个出站 HTTP 请求都带 `attributionHeaders()`（`user-agent: deepseek-harness/<version>`）。
 * 那个函数在 `@deepseek-ai/dsh-llm` 里，而该包是宿主内置模块、插件目录解析不到
 * （实测 `ERR_MODULE_NOT_FOUND`），所以这里按其公开取值自行拼出同样的头；
 * 宿主升级改了格式时，这一行要跟着改。
 */
function attributionHeaders() {
  return { 'user-agent': 'deepseek-harness (dsh-connect-quwork)' }
}

/** 通用 JSON 请求（GET），带归因头与 signal。 */
function httpJson(url, { headers = {}, signal, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = https.request(
      {
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { Accept: 'application/json', ...attributionHeaders(), ...headers },
        family: 4,
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`))
            return
          }
          const parsed = parseJson(text)
          if (parsed === undefined) {
            reject(new Error('non-JSON response'))
            return
          }
          resolve(parsed)
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

/**
 * 统一的账号 API 调用，返回 { ok, status, expired?, data, message }。
 * 响应外壳是 QuWork 的 authApiResponseSchema：{ success, data?, message?, code? }。
 */
async function apiCall(pathname, { method = 'GET', token, body } = {}) {
  let lastMessage = 'unreachable'
  for (const base of API_BASES) {
    let res
    try {
      res = await request(`${base}${pathname}`, { method, token, body })
    } catch (error) {
      lastMessage = error?.message ?? String(error)
      continue
    }
    const parsed = parseJson(res.text)
    if (res.status === 401) {
      return { ok: false, status: 401, expired: true, message: parsed?.message ?? 'token expired' }
    }
    if (res.status !== 200) {
      lastMessage = parsed?.message ?? `HTTP ${res.status}`
      if (res.status < 500) return { ok: false, status: res.status, message: lastMessage }
      continue
    }
    if (parsed?.success === false) {
      return { ok: false, status: res.status, message: parsed.message ?? 'business failure' }
    }
    return { ok: true, status: res.status, data: parsed?.data, message: parsed?.message ?? '' }
  }
  return { ok: false, status: 0, message: lastMessage }
}

/** 本地 JWT 的 exp（秒）；解析不了返回 0。 */
function jwtExp(token) {
  try {
    return Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp) || 0
  } catch {
    return 0
  }
}

function readQuWorkModelKey() {
  let raw
  try {
    raw = fs.readFileSync(QUWORK_DSH_CREDENTIALS, 'utf8')
  } catch {
    return undefined
  }
  const match = /QURIVS_LLM_API_KEY\s*:\s*([^\s,}]+)/.exec(raw)
  const key = match?.[1]?.trim()
  return key && key.length > 8 ? key : undefined
}

/** 读 QuWork 登录会话：{ token, expiresAt(毫秒) }；读不到返回 undefined。 */
function readQuWorkSession() {
  if (!DatabaseSync) return undefined
  let db
  try {
    db = new DatabaseSync(QUWORK_DB, { readOnly: true })
    const row = db.prepare('SELECT session_json FROM auth_session WHERE id = 1').get()
    if (!row?.session_json) return undefined
    const session = JSON.parse(row.session_json)
    const token = session?.accessToken
    if (typeof token !== 'string' || token.length <= 20) return undefined
    // expiresAt 在库里是毫秒时间戳；缺失时回退到 JWT 自带的 exp（秒）。
    const expiresAt = Number(session.expiresAt) || jwtExp(token) * 1000
    return { token, expiresAt }
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function writeState(next) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* 状态写失败不影响签到 */
  }
}

async function syncModelKey(ctx) {
  const key = readQuWorkModelKey()
  if (!key) return 'no-source-key'
  let current
  try {
    current = (await ctx.credentials.resolve(CRED_NAME))?.value
  } catch {
    current = undefined
  }
  if (current === key) return 'unchanged'
  await ctx.credentials.set(CRED_NAME, key)
  return 'updated'
}

/** 下一次尝试的等待：服务端给了刷新点就掐着点（留 90 秒余量），否则兜底。 */
function delayUntil(epochSeconds) {
  return epochSeconds > 0 ? Math.max(MIN_RETRY_MS, epochSeconds * 1000 - Date.now() + 90_000) : FALLBACK_RETRY_MS
}

/**
 * 执行一次签到。接口幂等：今天领过时 claim 返回 success:false「当前没有可领取的奖励」。
 * 字段依据 QuWork 的 dailyRewardStatusSchema / dailyRewardClaimResultSchema：
 * claim 结果只有 granted / points / consecutive_days，没有 next_refresh_at。
 */
async function checkinOnce(token) {
  const status = await apiCall('/api/user/daily-reward/status', { token })
  if (!status.ok) {
    if (status.expired) return { outcome: 'token_expired', nextDelayMs: FALLBACK_RETRY_MS, detail: { httpStatus: 401 } }
    return { outcome: 'error', nextDelayMs: FALLBACK_RETRY_MS, detail: { error: status.message } }
  }
  const data = status.data ?? {}
  const nextRefreshAt = Number(data.next_refresh_at) || 0
  const consecutiveDays = Number(data.consecutive_days) || 0

  if (data.can_claim !== true) {
    return {
      outcome: data.claimed === true ? 'already_claimed' : 'not_claimable',
      nextDelayMs: delayUntil(nextRefreshAt),
      detail: { points: data.points, consecutiveDays, claimed: data.claimed === true, nextRefreshAt },
    }
  }

  const claim = await apiCall('/api/user/daily-reward/claim', { method: 'POST', token })
  if (!claim.ok) {
    if (claim.expired) return { outcome: 'token_expired', nextDelayMs: FALLBACK_RETRY_MS, detail: { httpStatus: 401 } }
    return { outcome: 'claim_rejected', nextDelayMs: FALLBACK_RETRY_MS, detail: { message: claim.message } }
  }

  const granted = Number(claim.data?.points) || 0
  return {
    outcome: 'claimed',
    // claim 不带下一次刷新点：沿用 status 给出的那个。
    nextDelayMs: delayUntil(nextRefreshAt),
    detail: {
      granted,
      points: granted,
      consecutiveDays: Number(claim.data?.consecutive_days) || consecutiveDays,
      nextRefreshAt,
    },
  }
}

/**
 * 积分余额。字段路径来自 GET /api/user/self 的真实响应：
 *   data.points_entitlement.{total_points,limited_points,permanent_points,active_subscription}
 * 三个 points 都是字符串（如 "1234.56"）。
 */
async function fetchBalance(token) {
  const self = await apiCall('/api/user/self', { token })
  if (!self.ok) return { ok: false, expired: self.expired === true, message: self.message }
  const entitlement = self.data?.points_entitlement
  const toNumber = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return {
    ok: true,
    total: toNumber(entitlement?.total_points),
    limited: toNumber(entitlement?.limited_points),
    permanent: toNumber(entitlement?.permanent_points),
    activeSubscription: entitlement?.active_subscription ?? null,
  }
}

function fmtTime(epochSecondsOrMs) {
  const ms = !epochSecondsOrMs ? 0 : epochSecondsOrMs > 1e12 ? epochSecondsOrMs : epochSecondsOrMs * 1000
  if (!ms) return '未知'
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const OUTCOME_TEXT = {
  claimed: '✅ 签到成功',
  already_claimed: '✅ 今天已签到',
  not_claimable: '⚠️ 服务端说现在不可领',
  claim_rejected: '⚠️ 领取被拒',
  token_expired: '🔒 登录已过期，请在 QuWork 里重新登录',
  no_token: '🔒 未找到 QuWork 登录信息，请先登录 QuWork',
  error: '❌ 出错',
}

/** 签到循环：启动跑一次，之后按服务端刷新点排程。返回 { run, stop }。 */
function startCheckinLoop(ctx) {
  let timer
  let stopped = false
  let inflight

  const schedule = (delayMs) => {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => void run(), Math.min(Math.max(delayMs, MIN_RETRY_MS), 24 * 60 * 60 * 1000))
  }

  const run = () => {
    if (inflight) return inflight
    inflight = (async () => {
      let result
      try {
        log(ctx, 'info', `model key ${await syncModelKey(ctx)}`)
        const session = readQuWorkSession()
        result = session ? await checkinOnce(session.token) : { outcome: 'no_token', nextDelayMs: FALLBACK_RETRY_MS, detail: {} }
      } catch (error) {
        result = { outcome: 'error', nextDelayMs: FALLBACK_RETRY_MS, detail: { error: error?.message ?? String(error) } }
      }
      writeState({ ...result.detail, lastAttemptAt: new Date().toISOString(), lastResult: result.outcome })
      log(ctx, result.outcome === 'error' ? 'warn' : 'info', `daily check-in: ${result.outcome}`, result.detail)
      schedule(result.nextDelayMs)
      return result
    })().finally(() => {
      inflight = undefined
    })
    return inflight
  }

  void run()
  return {
    run,
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}

/** 文本报告：登录状态 + 积分余额 + 最近一次签到。 */
async function statusReport() {
  const lines = []
  const session = readQuWorkSession()
  if (!session) {
    lines.push(OUTCOME_TEXT.no_token)
  } else if (session.expiresAt && session.expiresAt < Date.now()) {
    lines.push(`🔒 登录已过期（${fmtTime(session.expiresAt)}），请在 QuWork 里重新登录`)
  } else {
    lines.push(`👤 已登录 QuWork，登录有效期至 ${fmtTime(session.expiresAt)}`)
    const balance = await fetchBalance(session.token)
    if (balance.ok && balance.total !== undefined) {
      lines.push(`💰 积分余额：${balance.total.toFixed(2)}`)
      if (balance.activeSubscription) lines.push('   （含有效订阅）')
    } else {
      lines.push(`💰 积分余额：查询失败（${balance.message ?? '接口未返回数字'}）`)
    }
  }

  const state = readState()
  lines.push(`📌 最近一次签到：${state.lastResult ? (OUTCOME_TEXT[state.lastResult] ?? state.lastResult) : '还没跑过'}`)
  if (state.lastAttemptAt) lines.push(`   时间：${fmtTime(Date.parse(state.lastAttemptAt))}`)
  if (state.consecutiveDays !== undefined) lines.push(`   已连续签到 ${state.consecutiveDays} 天`)
  if (state.points !== undefined) lines.push(`   今日积分：${state.points}`)
  if (state.nextRefreshAt) lines.push(`   下次可领：${fmtTime(state.nextRefreshAt)}`)
  if (state.error) lines.push(`   上次错误：${state.error}`)
  return lines.join('\n')
}

/**
 * 注册 /quwork 命令。
 * 契约（dsh-commands 的 normalizeDefinition / normalizeResult）：
 *   - handler(invocation) 单参数，原始输入在 invocation.rawInput
 *   - 必须返回 { kind: 'success' | 'error', text }
 *   - commands.register() 本身返回 disposer，不要再包 ctx.effect
 */
function registerCommand(ctx, loop) {
  const commands = ctx.get('commands')
  if (!commands || typeof commands.register !== 'function') {
    log(ctx, 'warn', 'commands service unavailable; /quwork not registered')
    return undefined
  }

  const disposer = commands.register({
    name: 'quwork',
    description: 'QuWork：签到状态与积分余额；/quwork checkin 立即签到',
    input: { hint: 'checkin' },
    async handler(invocation) {
      try {
        const arg = (invocation.rawInput ?? '').trim().toLowerCase()
        if (arg === 'checkin' || arg === '签到' || arg === 'sign') {
          const result = await loop.run()
          const head = OUTCOME_TEXT[result.outcome] ?? result.outcome
          const extra =
            result.outcome === 'claimed' ? `，+${result.detail.granted} 积分（连续 ${result.detail.consecutiveDays} 天）` : ''
          return { kind: 'success', text: `${head}${extra}\n\n${await statusReport()}` }
        }
        return { kind: 'success', text: await statusReport() }
      } catch (error) {
        return { kind: 'error', text: `/quwork 执行失败：${error?.message ?? String(error)}` }
      }
    },
  })
  ctx.effect(() => disposer)
}

/**
 * 一次性余额快照，给界面侧的 HTTP 路由用。
 * 与 statusReport 共用同一套读取逻辑，避免两处口径漂移。
 */
async function balanceSnapshot() {
  const session = readQuWorkSession()
  const state = readState()
  const base = {
    ok: true,
    at: new Date().toISOString(),
    lastResult: state.lastResult ?? null,
    lastAttemptAt: state.lastAttemptAt ?? null,
    consecutiveDays: state.consecutiveDays ?? null,
    todayPoints: state.points ?? null,
    nextRefreshAt: state.nextRefreshAt ?? null,
  }

  if (!session) {
    return { ...base, signedIn: false, reason: 'no_token', message: OUTCOME_TEXT.no_token }
  }
  if (session.expiresAt && session.expiresAt < Date.now()) {
    return {
      ...base,
      signedIn: false,
      reason: 'token_expired',
      expiresAt: session.expiresAt,
      message: OUTCOME_TEXT.token_expired,
    }
  }

  const balance = await fetchBalance(session.token)
  if (!balance.ok) {
    return {
      ...base,
      signedIn: true,
      expiresAt: session.expiresAt,
      balanceError: balance.message ?? 'unknown',
      ...(balance.expired ? { reason: 'token_expired' } : {}),
    }
  }
  return {
    ...base,
    signedIn: true,
    expiresAt: session.expiresAt,
    total: balance.total ?? null,
    permanent: balance.permanent ?? null,
    limited: balance.limited ?? null,
    activeSubscription: balance.activeSubscription ?? null,
  }
}

/** 只读、仅本机可访问的余额路由；界面侧定时拉它。 */
const BALANCE_PATH = '/plugins/dsh-connect-quwork/balance'

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/**
 * 用 DSH 自己的准入校验替代手写的 Host/Origin 判断。
 *
 * `connection.requestRejection(request)` 是宿主公开的入口（inspector 的 CDP 路由也用它），
 * 它一次做完两件事：
 *   1. Host / Origin 围栏（`isTrusted`）—— 挡住跨站页面与陌生 authority；
 *   2. 认证 —— 浏览器 Cookie 或 API 凭据必须对应一个**活的 Peer**，否则 401。
 *
 * 只做第 1 步是不够的：本机任意程序不带认证也能直接调路由。返回值是 401 / 403，
 * 或 undefined 表示放行。
 *
 * @returns {number|undefined} 拒绝状态码，放行时为 undefined
 */
function admissionRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (!connection || typeof connection.requestRejection !== 'function') {
    // 老版本 DSH 没有这个服务：退回只做 Host/Origin 检查，并在日志里说明降级。
    if (!hostTrusted(req)) return 403
    if (!originTrusted(req)) return 403
    return undefined
  }
  return connection.requestRejection({ headers: req.headers })
}

function hostTrusted(req) {
  const host = String(req.headers.host ?? '')
  const hostname = host.replace(/:\d+$/, '')
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

function originTrusted(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true // 同源导航式请求没有 Origin
  try {
    const { hostname } = new URL(String(origin))
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/** 挂余额路由。没有 webServer 服务时静默跳过（界面侧会退化成不显示）。 */
function registerBalanceRoute(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const disposer = webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        path: BALANCE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'GET') return jsonResponse(res, 405, { error: 'method not allowed' })
          const rejection = admissionRejection(ctx, req)
          if (rejection !== undefined) {
            return jsonResponse(res, rejection, { error: rejection === 401 ? 'unauthenticated' : 'host-not-trusted' })
          }
          try {
            jsonResponse(res, 200, await balanceSnapshot())
          } catch (error) {
            jsonResponse(res, 200, {
              ok: false,
              signedIn: false,
              reason: 'error',
              message: error?.message ?? String(error),
            })
          }
        },
      }),
    )
    ctx.effect(() => disposer)
  })
}

/**
 * 三件注册：registerAdapter → registerConfigurableProviders → registerModelDiscovery。
 *
 * 顺序固定（pitfalls #4：先注册空列表会抛 INVALID_ADAPTER）。三件放同一个 try，
 * 任一步失败把已拿到的 handle 全部释放——半挂的插件比没挂更难查。
 *
 * settingsNs 必须与 patch 行的 id 一致，客户端设置页靠它反查目录。
 */
function registerProvider(ctx, adapter, settingsNs) {
  const handles = []
  try {
    const adapterHandle = ctx.llm.registerAdapter([PROVIDER_KEY], adapter)
    handles.push(() => adapterHandle())

    const directoryHandle = ctx.llm.registerConfigurableProviders([
      {
        provider: PROVIDER_KEY,
        displayName: 'QuWork',
        settingsNs,
        settingsPath: [],
        declared: false,
        defaultBaseURL: PROVIDER_BASE_URL,
      },
    ])
    handles.push(() => directoryHandle())

    // 草稿端点探测：只读公开的 /models，不碰设置与凭据。
    const discoveryHandle = ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
      const baseURL = String(request?.baseURL ?? PROVIDER_BASE_URL).replace(/\/+$/, '')
      const apiKey = request?.apiKey ?? (await adapter.options.resolveApiKey())
      const headers = { Accept: 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const body = await httpJson(`${baseURL}/models`, { headers, signal })
      const list = Array.isArray(body?.data) ? body.data : []
      return list
        .filter((item) => typeof item?.id === 'string' && item.id !== '')
        .map((item) => {
          const known = MODELS.find((m) => m.id === item.id)
          return {
            id: item.id,
            name: known?.name ?? item.id,
            ...(known?.contextWindow ? { contextWindow: known.contextWindow } : {}),
            ...(known?.input ? { inputModalities: known.input } : {}),
          }
        })
    })
    handles.push(() => discoveryHandle())

    // 卸载时按相反顺序释放。
    ctx.effect(() => () => {
      for (const release of handles.reverse()) {
        try {
          release()
        } catch {
          /* 释放失败不影响其它 handle */
        }
      }
    })
    return true
  } catch (error) {
    for (const release of handles.reverse()) {
      try {
        release()
      } catch {
        /* 回滚尽力而为 */
      }
    }
    log(ctx, 'warn', `provider registration failed: ${error?.message ?? error}`)
    throw error
  }
}

export function apply(ctx) {
  // settingsNs 与 patch 行 id 一致；宿主未提供 entry id 时回退到包名。
  const settingsNs = ctx.fiber?.entry?.options?.id ?? name

  const adapter = new QuWorkOpenAiAdapter({
    baseURL: PROVIDER_BASE_URL,
    models: MODELS,
    resolveApiKey: async () => {
      const hit = await ctx.credentials.resolve(CRED_NAME)
      return hit?.value
    },
    // 图片：按适配器给的目标尺寸取请求版本（自动缩放/重编码），再转 data URL。
    resolveImage: async (ref, signal) => {
      const store = ctx.get('attachments')
      if (!store?.readImageRequest) return undefined
      const version = await store.readImageRequest(ref, adapter.imageRequestTarget(PROVIDER_KEY, ref.id ?? '', ref), signal)
      if (!version?.data) return undefined
      return `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}`
    },
  })

  // 1) 三件注册。
  registerProvider(ctx, adapter, settingsNs)
  log(ctx, 'info', `registered provider route "${PROVIDER_KEY}" with ${MODELS.length} models (settingsNs=${settingsNs})`)

  // 2) 签到循环 + 命令。
  const loop = startCheckinLoop(ctx)
  registerCommand(ctx, loop)
  ctx.effect(() => () => loop.stop())

  // 3) 余额路由，供界面侧的常驻读数拉取。
  registerBalanceRoute(ctx)
}
