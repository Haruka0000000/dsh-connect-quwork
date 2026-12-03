/**
 * OpenAI 兼容适配器：把 QuWork 网关（https://llm.quwork.cn/v1）接成 DSH 的 provider 路由。
 *
 * DSH 的 llm 服务按结构使用适配器（不做 instanceof 校验），而
 * `@deepseek-ai/dsh-llm` 只存在于 asar 内、插件目录解析不到，因此这里
 * 不继承它，直接提供同名方法。协议是标准 OpenAI chat-completions（SSE）。
 */
import https from 'node:https'

/** QuWork 客户端每个请求都带的两个身份头（api-request-service 的真实行为）。 */
const QUWORK_ENV_HEADER = 'X-QurWork-Env'
const QUWORK_VERSION_HEADER = 'X-QurWork-Version'
const QUWORK_APP_VERSION = '1.7.5'

/**
 * 各模型家族的思考开关写法，全部来自对网关的对照实验：
 *
 *   写法                          deepseek-flash  deepseek-v4-pro  glm-5.3-flash  qwen3.8-flash
 *   不带任何字段                       思考 56 字       思考 67 字       思考 82 字      思考 145 字
 *   thinking:{type:disabled}            0 字            0 字            3 字             0 字
 *   reasoning_effort:"off"          HTTP 400        HTTP 400        HTTP 400        HTTP 400
 *   enable_thinking:false               思考 63 字       思考 71 字       思考 74 字          0 字
 *
 * 结论：关思考用 thinking:{type:disabled}；`reasoning_effort:"off"` 会被上游拒绝，绝不能发。
 * kimi-k3 在网关后端是 Claude（报错里出现 Claude thinking budget），任何开关都不理会，
 * 因此它不声明档位。
 */
const THINKING = {
  deepseek: { off: { thinking: { type: 'disabled' } }, on: { thinking: { type: 'enabled' } } },
  glm: { off: { thinking: { type: 'disabled' } }, on: { thinking: { type: 'enabled' } } },
  qwen: { off: { thinking: { type: 'disabled' } }, on: { thinking: { type: 'enabled' } } },
}

/** DSH 的档位名 → 各家族发给上游的 reasoning_effort 拼写；没有对应项的家族不发该字段。 */
const EFFORT_WIRE = {
  deepseek: { low: 'low', high: 'high', max: 'max' },
  glm: {},
  qwen: { low: 'low', high: 'high', max: 'max' },
}

function thinkingFamily(modelId) {
  const id = String(modelId).toLowerCase()
  if (id.startsWith('deepseek')) return 'deepseek'
  if (id.startsWith('glm')) return 'glm'
  if (id.startsWith('qwen')) return 'qwen'
  return undefined
}

/**
 * 把 DSH 的 reasoningEffort 翻成请求体字段。
 * 返回空对象表示"这个模型不认思考开关，什么都不发"。
 */
function thinkingFields(modelId, reasoningEffort) {
  const family = thinkingFamily(modelId)
  if (!family) return {}
  const toggle = THINKING[family]
  if (reasoningEffort === 'off') return { ...toggle.off }
  if (reasoningEffort === undefined || reasoningEffort === null) return {}
  const out = { ...toggle.on }
  const wire = EFFORT_WIRE[family][reasoningEffort]
  if (wire !== undefined) out.reasoning_effort = wire
  else if (reasoningEffort === 'xhigh') out.reasoning_effort = 'high'
  return out
}

function adapterError(message, code, status) {
  const error = new Error(message)
  error.code = code
  if (status !== undefined) error.status = status
  return error
}

/**
 * 发起 SSE 请求并拿到可异步迭代的响应流。
 * 用 node:https（family:4）：本机 Electron 宿主里 fetch 到该网关会失败，https.request 稳定可用。
 */
function openSse(url, { headers, body, signal, timeoutMs = 600000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const req = https.request(
      {
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(payload.byteLength) },
        family: 4,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status !== 200) {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            reject(
              adapterError(
                `dsh-connect-quwork: QuWork 网关返回 HTTP ${status}：${text.slice(0, 400)}`,
                status === 401 || status === 403 ? 'AUTHENTICATION' : 'PROVIDER',
                status,
              ),
            )
          })
          return
        }
        resolve(res)
      },
    )
    if (signal) {
      const abort = () => req.destroy(adapterError('aborted', 'ABORTED'))
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    req.on('timeout', () => req.destroy(adapterError('dsh-connect-quwork: 网关响应超时', 'TIMEOUT')))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

/** 从 DSH 消息的 content 块里取纯文本。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/**
 * 把一条 DSH 消息转成 OpenAI 消息。
 * @param message DSH 消息
 * @param ctx 转换上下文：{ resolveImage?: async (ref) => dataUrl }，给了就把图片真送出去
 */
async function toOpenAiMessage(message, ctx = {}) {
  const role = message.role

  if (role === 'system' || role === 'developer') {
    return { role: 'system', content: textOf(message.content) }
  }

  if (role === 'user') {
    const blocks = Array.isArray(message.content) ? message.content : []
    let text = ''
    const images = []
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') text += block.text
      else if (block?.type === 'image') {
        if (typeof ctx.resolveImage === 'function' && block.attachment) {
          const url = await ctx.resolveImage(block.attachment)
          if (url) images.push(url)
        } else if (!block.offloaded) {
          text += '\n[图片未能读取]'
        }
      } else if (block?.type === 'file') {
        text += '\n[文件内容见附件]'
      }
    }
    if (images.length === 0) return { role: 'user', content: text }
    const content = []
    if (text) content.push({ type: 'text', text })
    for (const url of images) content.push({ type: 'image_url', image_url: { url } })
    return { role: 'user', content }
  }

  if (role === 'assistant') {
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = textOf(message.content)
    const toolCalls = blocks
      .filter((block) => block?.type === 'tool-call')
      .map((block) => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: block.arguments ?? '{}' },
      }))
    const out = { role: 'assistant', content: text || null }
    if (toolCalls.length > 0) out.tool_calls = toolCalls
    return out
  }

  if (role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.toolCallId,
      content: textOf(message.content) || '(no output)',
    }
  }

  return { role: 'user', content: textOf(message.content) }
}

/**
 * 从一条消息里取出图片块。DSH 的 read_image 把图片放在**工具结果**里，
 * 而 OpenAI 的 tool 消息不能带图，所以这些图要另起一条 user 消息补发。
 */
function imagesOf(message) {
  if (!Array.isArray(message?.content)) return []
  return message.content.filter((block) => block?.type === 'image' && block.attachment)
}

/**
 * 把 DSH 消息序列转成 OpenAI 消息序列。
 * 工具结果里的图片会被收集起来，紧跟在该 tool 消息之后用一条 user 消息补发，
 * 否则模型只能看到"图片元数据"而看不到像素。
 */
async function toOpenAiMessages(messages, ctx = {}) {
  const out = []
  for (const message of messages ?? []) {
    out.push(await toOpenAiMessage(message, ctx))

    const images = imagesOf(message)
    if (images.length === 0) continue

    // 有图但当前模型不支持 → 明确告知，而不是让模型以为"没有图"。
    if (typeof ctx.resolveImage !== 'function') {
      out.push({ role: 'user', content: '[此处有图片，但当前模型不支持图片输入]' })
      continue
    }
    const urls = []
    for (const block of images) {
      const url = await ctx.resolveImage(block.attachment)
      if (url) urls.push(url)
    }
    if (urls.length === 0) continue
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: `（以下是上一步工具读取到的图片，共 ${urls.length} 张）` },
        ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    })
  }
  return out
}

function finishOf(reason) {
  if (reason === 'tool_calls' || reason === 'tool-calls') return { kind: 'tool-calls' }
  if (reason === 'length') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

export class QuWorkOpenAiAdapter {
  /**
   * @param {object} options
   * @param {() => Promise<string | undefined>} options.resolveApiKey 每次请求时解析 Key
   * @param {string} options.baseURL
   * @param {Array<object>} options.models 目录（id/name/contextWindow/maxTokens/input/reasoningEfforts）
   * @param {(ref: object, target: object, signal?: AbortSignal) => Promise<{data:Uint8Array, mediaType:string}|undefined>} [options.resolveImage]
   *        读取图片像素（见 host.js：走 ctx.attachments.readImageRequest）
   * @param {(provider: string, model: string, image: object) => object} [options.imageRequestTarget]
   */
  constructor(options) {
    this.options = options
    this.baseURL = options.baseURL.replace(/\/+$/, '')
    this.catalog = new Map(options.models.map((model) => [model.id, model]))
  }

  providerInfo(provider) {
    return { id: provider, name: 'QuWork' }
  }

  /**
   * 只重试传输层与超时。
   *
   * 规范 pitfalls #6：默认策略会把 429/额度错误也重试，账单更难看。
   * 鉴权、额度、协议错一律立即上抛——它们重试一次也不会变好。
   *
   * 形状必须满足宿主 `ResolvedRetryPolicy`（mode + backoff 四个字段），
   * 少一个字段宿主解析时会当成非法策略。
   */
  providerRetryPolicy(_provider) {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['TRANSPORT', 'TIMEOUT']),
      initialDelayMs: 500,
      maxDelayMs: 4000,
      jitterRatio: 0.2,
    })
  }

  /** 本路由不声明请求图片计价。 */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** 把图片压到目标尺寸以内，避免超长上下文里图太大。 */
  imageRequestTarget(_provider, _model, image) {
    const width = image.width ?? 0
    const height = image.height ?? 0
    const scale = Math.min(1, 1568 / Math.max(width, height, 1))
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      maxBytes: 1048576,
    }
  }

  /** 默认把模型元数据和派发绑定到同一次调用。 */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /** 选择器目录。`provider` 必须回填传入的 route，不能写死。 */
  async listModels(provider) {
    return [...this.catalog.values()].map((model) => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: model.input ?? ['text'],
    }))
  }

  async resolveModel(provider, model) {
    const entry = this.catalog.get(model) ?? { id: model, name: model }
    const efforts = entry.reasoningEfforts
    return {
      provider,
      id: model,
      name: entry.name ?? model,
      inputModalities: entry.input ?? ['text'],
      ...(entry.contextWindow ? { context: { contextWindow: entry.contextWindow } } : {}),
      ...(entry.maxTokens ? { defaultMaxTokens: entry.maxTokens } : {}),
      ...(efforts
        ? {
            reasoning: {
              efforts: Object.keys(efforts).map((id) => ({ id, name: id })),
            },
          }
        : {}),
    }
  }

  async *stream(options) {
    const apiKey = await this.options.resolveApiKey()
    if (!apiKey) {
      throw adapterError('dsh-connect-quwork: 没有可用的 QuWork 模型密钥（QURWORK_LLM_API_KEY）', 'MISSING_CREDENTIAL')
    }

    const model = this.catalog.get(options.model) ?? { id: options.model }
    const supportsImage = Array.isArray(model.input) && model.input.includes('image')
    const resolveImage = supportsImage && this.options.resolveImage ? this.options.resolveImage : undefined

    // 纯文本模型收到图会出错；这里显式拒绝，而不是悄悄丢图让模型"看不见"。
    // 注意也要看工具结果里的图（read_image 返回的就在那里）。
    if (!resolveImage) {
      const carriesImage = (options.messages ?? []).some((m) => {
        const blocks = Array.isArray(m?.content) ? m.content : []
        return blocks.some((b) => b?.type === 'image' && !b.offloaded)
      })
      if (carriesImage) {
        throw adapterError(`dsh-connect-quwork: 模型 "${options.model}" 不支持图片输入，请换用标了"image"的模型`, 'UNSUPPORTED_CONTENT')
      }
    }

    const messages = []
    if (options.system) messages.push({ role: 'system', content: options.system })
    messages.push(...(await toOpenAiMessages(options.messages, { resolveImage })))

    const body = {
      model: options.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      body.tools = options.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description ?? '',
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      }))
    }
    if (typeof options.maxTokens === 'number') body.max_tokens = options.maxTokens
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
    Object.assign(body, thinkingFields(options.model, options.reasoningEffort))

    let response
    try {
      response = await openSse(`${this.baseURL}/chat/completions`, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          Accept: 'text/event-stream',
          [QUWORK_ENV_HEADER]: 'prod',
          [QUWORK_VERSION_HEADER]: QUWORK_APP_VERSION,
        },
        body,
        signal: options.signal,
      })
    } catch (error) {
      if (error?.code && typeof error.code === 'string' && error.code !== 'PROVIDER' && error.code !== 'AUTHENTICATION') {
        throw error
      }
      throw adapterError(
        `dsh-connect-quwork: 连不上 QuWork 网关（${this.baseURL}）：${error?.message ?? error}`,
        'PROVIDER',
      )
    }

    // 块索引：reasoning=0，text=1，工具调用从 2 起。
    let reasoningText = ''
    let textOut = ''
    let reasoningStarted = false
    let textStarted = false
    let nextIndex = 2
    let finishReason = 'stop'
    let usage
    const toolCalls = new Map()

    const decoder = new TextDecoder()
    let buffer = ''

    const flushLine = function* (line) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const payload = trimmed.slice(5).trim()
      if (payload === '' || payload === '[DONE]') return

      let frame
      try {
        frame = JSON.parse(payload)
      } catch {
        return
      }
      if (frame.usage) usage = frame.usage
      const choice = frame.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        if (!reasoningStarted) {
          reasoningStarted = true
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        }
        reasoningText += delta.reasoning_content
        yield { type: 'reasoning-delta', index: 0, text: delta.reasoning_content }
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (!textStarted) {
          textStarted = true
          yield { type: 'block-start', index: 1, blockType: 'text' }
        }
        textOut += delta.content
        yield { type: 'text-delta', index: 1, text: delta.content }
      }

      for (const call of delta.tool_calls ?? []) {
        const key = call.index ?? 0
        let entry = toolCalls.get(key)
        if (!entry) {
          entry = { index: nextIndex++, id: call.id ?? `call_${key}`, name: call.function?.name ?? '', arguments: '' }
          toolCalls.set(key, entry)
          yield { type: 'block-start', index: entry.index, blockType: 'tool-call' }
        }
        if (call.id) entry.id = call.id
        if (call.function?.name) entry.name = call.function.name
        const argsDelta = call.function?.arguments ?? ''
        if (argsDelta) entry.arguments += argsDelta
        yield {
          type: 'tool-call-delta',
          index: entry.index,
          id: entry.id,
          name: entry.name || undefined,
          argumentsDelta: argsDelta,
        }
      }

      if (choice.finish_reason) finishReason = choice.finish_reason
    }

    for await (const chunk of response) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) yield* flushLine(line)
    }
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) yield* flushLine(line)
    }

    if (reasoningStarted) {
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoningText } }
    }
    if (textStarted) {
      yield { type: 'block-end', index: 1, block: { type: 'text', text: textOut } }
    }
    for (const entry of toolCalls.values()) {
      yield {
        type: 'block-end',
        index: entry.index,
        block: { type: 'tool-call', id: entry.id, name: entry.name, arguments: entry.arguments || '{}' },
      }
    }
    if (usage) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: usage.prompt_tokens ?? 0,
          outputTokens: usage.completion_tokens ?? 0,
          totalTokens: usage.total_tokens ?? 0,
          ...(usage.completion_tokens_details?.reasoning_tokens
            ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
            : {}),
          ...(usage.prompt_tokens_details?.cached_tokens
            ? { cacheReadTokens: usage.prompt_tokens_details.cached_tokens }
            : {}),
        },
      }
    }
    yield { type: 'finish', reason: finishOf(finishReason) }
  }
}
