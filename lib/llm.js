/**
 * Model access for the 灵感墙 host half.
 *
 * One job: given a system prompt and a user message, stream a text answer
 * through the Host's own model service. Everything about providers, keys,
 * retries and proxies stays in `ctx.llm`, exactly as the model picker in the
 * composer sees it — the plugin never reads a key of its own.
 *
 * Route resolution, in order:
 *   1. an explicit `config.model { provider, model }`;
 *   2. this session's pick (`sessionProjections.modelSelection.next|lastUsed`);
 *   3. the deployment default (`agentDefaultModel.currentSelection()`).
 *
 * Reasoning deltas is never surfaced: they are billed but dropped, because the
 * tree is what the user asked to see.
 */

import { ThinkFailure } from './failure.js'

/** Hard cap on what one pass may stream back, so a runaway reply cannot bill forever. */
const MAX_OUTPUT_CHARS = 24_000

/**
 * Pick the provider/model pair this pass runs on.
 * @param {object} scope - plugin context (exposes `llm`, `sessions`, `sessionProjections`, `agentDefaultModel`)
 * @param {{provider?: string, model?: string, reasoningEffort?: string}|undefined} pinned - from plugin config
 * @param {string|undefined} sessionId - the browser-reported Session id
 * @returns {{provider: string, model: string, reasoningEffort?: string}|undefined}
 */
export function resolveRoute(scope, pinned, sessionId) {
  if (typeof pinned?.provider === 'string' && pinned.provider !== '' && typeof pinned?.model === 'string' && pinned.model !== '') {
    return {
      provider: pinned.provider,
      model: pinned.model,
      ...(typeof pinned.reasoningEffort === 'string' && pinned.reasoningEffort !== ''
        ? { reasoningEffort: pinned.reasoningEffort }
        : {}),
    }
  }
  if (typeof sessionId === 'string' && sessionId !== '') {
    try {
      const session = scope.get('sessions')?.get(sessionId)
      const projections = scope.get('sessionProjections')
      if (session !== undefined && session !== null && projections !== undefined) {
        const selection = projections.snapshot(session, ['modelSelection']).values.modelSelection
        const picked = selection?.pending ?? selection?.lastUsed
        if (picked !== null && picked !== undefined && typeof picked.provider === 'string') return picked
      }
    } catch {
      // A projection read must never block a pass; fall through to the default.
    }
  }
  const fallback = scope.get('agentDefaultModel')?.currentSelection()
  return fallback !== null && fallback !== undefined && typeof fallback.provider === 'string' ? fallback : undefined
}

/**
 * Run one completion and return its plain text.
 * @param {object} scope - plugin context exposing `llm`
 * @param {{provider: string, model: string, reasoningEffort?: string}} route - chosen model
 * @param {{system: string, user: string, signal: AbortSignal, maxTokens?: number}} request - one prompt
 * @returns {Promise<string>} the model's text
 */
export async function complete(scope, route, request) {
  const llm = scope.llm
  if (llm === undefined || llm === null) throw new ThinkFailure('NO_LLM', '当前 Harness 没有提供模型服务。')

  // Signals reach here from an HTTP request, a tool call, or a test harness; keep
  // one local name and never assume methods older runtimes lack (throwIfAborted
  // is Node 17.3+), so a lean signal cannot break a pass.
  const signal = request.signal ?? new AbortController().signal
  // 只在 streaming 循环里逐块检查取消；prepareCall 不接受 signal（宿主签名是 3 个参数且内部自己管理取消）。
  const throwIfAborted = () => {
    if (!signal.aborted) return
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }

  let providers = []
  try {
    providers = llm.listProviders()
  } catch {
    providers = []
  }
  if (Array.isArray(providers) && providers.length > 0 && !providers.some(entry => entry?.id === route.provider)) {
    throw new ThinkFailure('NO_ADAPTER', `模型提供商「${route.provider}」未启用，请在输入栏重新选一个模型。`)
  }

  // 一次调用只发一个请求对象：宿主会校验 prepareCall 的配置与 stream 的配置逐字段一致，
  // 并在派发前补全默认值，所以 prepare 后 stream 必须复用它。
  const llmRequest = {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    system: request.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
    maxTokens: request.maxTokens ?? 2_048,
    purpose: 'idea-wall',
    signal,
  }

  let call
  try {
    // 宿主签名是 prepareCall(config, signal?, configure?)：config 是 { provider, model, ...controls }，
    // 不能把 provider 当第一个参数传（会抛 "no adapter registered for provider undefined"）。
    call = await llm.prepareCall(llmRequest, signal)
  } catch (error) {
    if (signal.aborted) throw error
    const code = typeof error?.code === 'string' ? error.code : 'PREPARE_FAILED'
    throw new ThinkFailure('PREPARE_FAILED', `模型准备失败（${code}）：${error?.message ?? '未知错误'}`)
  }

  let text = ''
  let finish
  try {
    for await (const chunk of call.stream(llmRequest)) {
      throwIfAborted()
      if (chunk?.type === 'text-delta') {
        text += chunk.text
        if (text.length > MAX_OUTPUT_CHARS) throw new ThinkFailure('TOO_LARGE', '模型输出过长，已中止，便签未改动。')
      } else if (chunk?.type === 'finish') {
        finish = chunk.reason
      }
    }
  } catch (error) {
    if (error instanceof ThinkFailure || signal.aborted) throw error
    throw new ThinkFailure('STREAM_FAILED', `模型调用失败：${error?.message ?? '未知错误'}`)
  }

  if (finish !== undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const code = typeof finish.failure?.code === 'string' ? finish.failure.code : 'UNKNOWN'
    throw new ThinkFailure(code, `模型没有给出结果（${code}）。`)
  }

  const trimmed = text.trim()
  if (trimmed === '') throw new ThinkFailure('EMPTY_REPLY', '模型返回了空内容，请再点一次。')
  return trimmed
}

/**
 * Pull one JSON object out of a model reply, tolerating code fences and shy
 * prose around it. Models are told to answer with JSON only; this is the belt.
 * @param {string} text - raw reply
 * @returns {unknown} parsed JSON, or undefined when nothing parses
 */
export function extractJson(text) {
  const cleaned = String(text ?? '')
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/```\s*$/u, '')
    .trim()
  const attempts = [cleaned]
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start !== -1 && end > start) attempts.push(cleaned.slice(start, end + 1))
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate)
    } catch {
      // try the next shape
    }
  }
  return undefined
}

/** Coerce one value to a trimmed single-line string with a length budget. */
function line(value, max) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Validate and normalise a `think` reply into the tree the client renders.
 * Keeps only the shape the UI promises: one core plus 1..5 branches with 0..4
 * details each. A reply that cannot produce a core is a failure, not a guess.
 * @param {unknown} value - parsed JSON
 * @param {{maxBranches: number, maxDetailsPerBranch: number}} limits - caps from prompts.js
 * @returns {{summary: string, branches: Array<{title: string, summary: string, details: string[]}>}}
 */
export function normaliseTree(value, limits) {
  const raw = value !== null && typeof value === 'object' ? value : {}
  const summary = line(raw.summary ?? raw.core ?? raw.title, 120)
  if (summary === '') throw new ThinkFailure('BAD_TREE', '模型没有给出核心总结，请再点一次。')
  const branches = []
  for (const branch of Array.isArray(raw.branches) ? raw.branches : []) {
    const title = line(branch?.title ?? branch?.name, 40)
    const point = line(branch?.summary ?? branch?.point, 160)
    const details = (Array.isArray(branch?.details) ? branch.details : [])
      .map(detail => line(typeof detail === 'string' ? detail : detail?.text, 220))
      .filter(detail => detail !== '')
      .slice(0, limits.maxDetailsPerBranch)
    if (title === '' && point === '' && details.length === 0) continue
    branches.push({ title: title || '分支', summary: point, details })
    if (branches.length >= limits.maxBranches) break
  }
  if (branches.length === 0) throw new ThinkFailure('BAD_TREE', '模型没有展开任何分支，请再点一次。')
  return { summary, branches }
}

/**
 * Validate and normalise a `digest` reply.
 * @param {unknown} value - parsed JSON
 * @param {{maxSections: number}} limits - caps from prompts.js
 * @returns {{title: string, summary: string, sections: Array<{heading: string, body: string}>}}
 */
export function normaliseDigest(value, limits) {
  const raw = value !== null && typeof value === 'object' ? value : {}
  const title = line(raw.title, 60)
  const summary = line(raw.summary, 200)
  const sections = []
  for (const section of Array.isArray(raw.sections) ? raw.sections : []) {
    const heading = line(section?.heading ?? section?.title, 40)
    const body = line(section?.body ?? section?.text, 600)
    if (heading === '' && body === '') continue
    sections.push({ heading: heading || '要点', body })
    if (sections.length >= limits.maxSections) break
  }
  if (summary === '' && sections.length === 0) throw new ThinkFailure('BAD_DIGEST', '模型没有给出可用总结，请再试一次。')
  return { title, summary, sections }
}
