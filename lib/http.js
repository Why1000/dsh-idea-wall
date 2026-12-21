/**
 * HTTP surface for the 灵感墙 host half.
 *
 * The browser half is a plugin bundle with no bridge of its own, so it talks
 * to the Host over two ordinary routes registered on `ctx.webServer`:
 *
 *   GET  /api/idea-wall/state   → folders + ideas (black-box bodies redacted)
 *   POST /api/idea-wall/call    → { action, …payload } → { ok:true, …data }
 *
 * Every reply is JSON, and every failure is `{ ok:false, error:<code>, message }`
 * with a Chinese message the note itself can show. Nothing here is model-visible.
 *
 * Admission is the Host's job, not ours: every route below is registered with
 * `auth: 'required'` (DSH ≥ 0.2.3), so the WebServer settles DNS-rebinding /
 * Origin / Sec-Fetch-Site checks and the caller's credentials through
 * `connection` before a handler is entered. The admitted `PeerScope` arrives as
 * the third handler argument. `admitted()` keeps the handlers fail-closed on a
 * Host old enough to ignore `auth` and call us without a peer — we refuse
 * rather than serve notes to an unauthenticated caller.
 */

import {
  DIGEST_LIMITS,
  THINK_LIMITS,
  digestSystem,
  digestUser,
  flattenTree,
  renderNoteMarkdown,
  thinkSystem,
  thinkUser,
} from './prompts.js'
import { ThinkFailure } from './failure.js'
import { complete, extractJson, normaliseDigest, normaliseTree, resolveRoute } from './llm.js'
import { publicIdea } from './store.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Exact route the client reads the wall from. */
export const STATE_PATH = '/api/idea-wall/state'

/** Exact route the client issues every command on. */
export const CALL_PATH = '/api/idea-wall/call'

/** Download one backup file (`?file=<name>`); writes a fresh one when absent. */
export const BACKUP_PATH = '/api/idea-wall/backup'

/** Upload a backup file (raw JSON body) to restore it. */
export const RESTORE_PATH = '/api/idea-wall/restore'

/** A backup may be far bigger than one note: 64 MB is the upload ceiling. */
const MAX_RESTORE_BYTES = 64 * 1024 * 1024

/** A thinking pass may not run longer than this. */
const PASS_TIMEOUT_MS = 120_000

/** Largest request body accepted on `/call` — a note, not an upload. */
const MAX_BODY_BYTES = 256 * 1024

/**
 * Error codes the client may show verbatim; anything else becomes `bad-request`
 * so an unexpected stack never leaks a path into the UI.
 */
const KNOWN_CODES = new Set([
  'folder-name-required',
  'folder-not-found',
  'folder-dir-busy',
  'folder-not-empty',
  'folder-last-one',
  'folder-target-missing',
  'folder-cycle',
  'folder-too-deep',
  'backup-not-found',
  'bad-backup',
  'idea-not-found',
  'idea-sealed',
  'not-thought',
  'not-sealed',
  'stale-rev',
  'bad-decision',
  'bad-patch',
  'unchanged',
  'too-short',
  'no-note',
  'bad-action',
  'bad-request',
  'bad-settings',
])

/** Turn any thrown value into the wire shape. */
function failure(error, status = 400) {
  const code =
    typeof error?.code === 'string' && KNOWN_CODES.has(error.code)
      ? error.code
      : error instanceof ThinkFailure
        ? error.code
        : 'bad-request'
  const raw = typeof error?.message === 'string' && error.message !== '' ? error.message : '操作失败'
  // `codedError` prefixes the code for logs ("folder-dir-busy: …"); the panel
  // shows the human half only.
  const prefix = `${code}: `
  const message = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
  return { status, body: { ok: false, error: code, message } }
}

/** Write one JSON reply. */
function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * Refuse to run a handler unless the Host handed us an admitted Peer.
 *
 * DSH ≥ 0.2.3 denies unauthenticated requests itself and only then calls the
 * handler with `peer`. An older WebServer drops the `auth` field on the floor
 * and calls `handler(req, res)` — `peer` is then `undefined`. Returning false
 * here is what turns that silent downgrade into a visible 503 instead of an
 * open notes API.
 */
function admitted(res, peer) {
  if (peer !== undefined && peer !== null) return true
  if (!res.writableEnded) {
    send(res, 503, {
      ok: false,
      error: 'admission-unavailable',
      message: '这次请求没有通过宿主的路由准入，灵感墙没有读取或改动任何数据。请把 DeepSeek Harness 升级到 0.2.3 或更高版本。',
    })
  }
  return false
}

/**
 * Read and parse a bounded JSON body; an empty body means `{}`.
 *
 * The body is buffered with events, not `for await (req)`: some Node builds
 * settle their stream on a libuv handle that is already closing
 * (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`), which kills the
 * whole Host. Events + one `data` listener have no such tail.
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      if (error !== null && error !== undefined) reject(error)
      else resolve(value)
    }
    const onData = chunk => {
      size += chunk.length
      if (size > limit) {
        finish(Object.assign(new Error('请求体过大'), { code: 'bad-request' }))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      // `parseBody` throws on malformed JSON. This runs inside an event
      // listener, not inside `new Promise`'s executor, so an unguarded throw
      // would escape as an uncaught exception and take the whole Host down
      // instead of rejecting this one request. Turn it into a rejection.
      try {
        finish(undefined, parseBody(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        finish(error)
      }
    }
    const onError = error => finish(Object.assign(new Error('请求体读取失败'), { code: 'bad-request', cause: error }))
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
  })
}

/** Parse one request body; an empty body means `{}`. */
function parseBody(raw) {
  const text = raw.trim()
  if (text === '') return {}
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON。'), { code: 'bad-request' })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('请求体必须是一个对象。'), { code: 'bad-request' })
  }
  return value
}

/**
 * A pass may never outlive its HTTP request by much: the browser can navigate
 * away, and an abandoned stream would still bill. Returning a signal combines
 * the connection closing with a hard ceiling.
 */
function passSignal(req) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PASS_TIMEOUT_MS)
  const onClose = () => controller.abort()
  req.once('close', onClose)
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
      req.off('close', onClose)
    },
  }
}

/**
 * Run one thinking pass and commit it, unless the note changed while we were
 * reading (in which case the pass is discarded and the client is told so).
 * `force` skips the "same text" reuse but never the "too short" floor; `automatic`
 * is the client's account of who started the pass and is echoed back unchanged.
 * @returns {Promise<{idea: object, pass: {reused: boolean, fingerprint: string, tree: object|null, automatic: boolean}}>}
 */
async function think(scope, store, config, payload, signal) {
  const ideaId = String(payload.ideaId ?? '')
  const force = payload.force === true
  // Who fired this pass (the client's countdown says so); carried back on `pass`
  // so the panel can word the notice — "停笔够了" vs "你点的".
  // A caller that stays silent defaults to the wall's own mode (auto → countdown).
  const automatic = payload.automatic === undefined ? store.snapshot().settings?.mode !== 'manual' : payload.automatic === true
  const idea = store.get(ideaId)
  if (idea.scope !== 'drawer') throw new ThinkFailure('idea-sealed', '这条灵感在黑盒里，先掀盖再想。')

  // The gate is re-checked on the host, not trusted from the click: a second
  // tab, a stale page, or a double-click all land here with the same text.
  const gate = store.gate(ideaId)
  if (gate.reason === 'too-short') throw new ThinkFailure('too-short', '这条便签还太短，先写满一句话再来读。')
  if (gate.unchanged && !force) {
    return { idea, pass: { reused: true, fingerprint: gate.fingerprint, tree: idea.tree ?? null, automatic } }
  }

  const route = resolveRoute(scope, config.model, typeof payload.sessionId === 'string' ? payload.sessionId : undefined)
  if (route === undefined) throw new ThinkFailure('NO_MODEL', '当前没有可用的模型，请先在输入栏选一个模型。')

  const text = await complete(scope, route, {
    system: thinkSystem({ scope: idea.scope }),
    user: thinkUser({ title: idea.title, folder: idea.folder, noteText: idea.noteText }),
    signal,
    maxTokens: 2_400,
  })
  const tree = normaliseTree(extractJson(text), THINK_LIMITS)

  // If the user edited the note while the model was thinking, the tree answers
  // a question they no longer ask: discard it instead of overwriting.
  const after = store.gate(ideaId)
  if (after.fingerprint !== gate.fingerprint) {
    throw new ThinkFailure('stale-rev', '思考途中便签被改动了，这张旧思考已丢弃，请再读一次。')
  }

  const committed = await store.commitRead(idea, { tree, passId: `pass-${Date.now()}` })
  return { idea: committed, pass: { reused: false, fingerprint: gate.fingerprint, tree, automatic } }
}

/** Run one digest pass for an idea the user already thought through. */
async function digest(scope, store, config, payload, signal) {
  const idea = store.get(String(payload.ideaId ?? ''))
  if (idea.scope !== 'drawer') throw new ThinkFailure('idea-sealed', '这条灵感在黑盒里，不能生成总结。')
  if (idea.tree === null || idea.tree === undefined) throw new ThinkFailure('not-thought', '先让这条灵感被读过一遍，再生成总结。')
  const route = resolveRoute(scope, config.model, typeof payload.sessionId === 'string' ? payload.sessionId : undefined)
  if (route === undefined) throw new ThinkFailure('NO_MODEL', '当前没有可用的模型，请先在输入栏选一个模型。')

  const text = await complete(scope, route, {
    system: digestSystem({ scope: idea.scope }),
    user: digestUser({ noteText: idea.noteText }, flattenTree(idea.tree)),
    signal,
    maxTokens: 1_600,
  })
  const summary = normaliseDigest(extractJson(text), DIGEST_LIMITS)
  const saved = await store.saveSummary(idea.id, summary)
  // The drawer's note.md becomes the durable record of an accepted idea.
  return { idea: saved, summary, markdown: renderNoteMarkdown(saved, saved.summary) }
}

/**
 * Wire shape → flat fields. The client sends `{ action, …fields }`; older
 * callers nested the same fields under `payload`. Accepting both keeps one
 * route tolerant without ever reading a field twice.
 */
function flat(payload) {
  const nested = payload?.payload
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) return { ...payload, ...nested }
  return payload ?? {}
}

/**
 * Dispatch one `POST /call`.
 * @param {object} scope - plugin context
 * @param {object} store - IdeaStore
 * @param {object} config - resolved plugin config
 * @param {object} payload - parsed request body
 * @param {AbortSignal} signal - cancelled when the request dies or the ceiling hits
 * @returns {Promise<object>} wire body
 */
async function dispatch(scope, store, config, raw, signal) {
  const payload = flat(raw)
  const action = String(payload.action ?? '')
  await store.load()
  switch (action) {
    // 0. 打开面板：只读快照
    case 'state':
      return { ok: true, ...store.snapshot() }
    // 1. 创建文件夹
    case 'create-folder': {
      const folder = await store.run(() => store.createFolder(payload.name ?? payload.folderName, payload.group, payload.parentId ?? null))
      return { ok: true, folder, ...store.snapshot() }
    }
    case 'rename-folder': {
      const state = await store.run(() => store.renameFolder(String(payload.folderId ?? ''), payload.name))
      return { ok: true, ...state }
    }
    case 'update-folder': {
      // 只把调用方真正传了的字段放进 patch。旧写法无条件写 `group: payload.group`，
      // 重命名（只带 name）时也会造出一个 own property `group: undefined`，
      // store.updateFolder 里的 hasOwnProperty('group') 于是成立，把该标题的
      // 分组标签清掉 —— 表现就是「重命名一个分组内的标题，它就掉出分组」。
      // 显式传 null / '' 仍然表示「移出分组」，语义不变。
      const patch = {}
      if (typeof payload.name === 'string') patch.name = payload.name
      if (payload.group !== undefined) patch.group = payload.group
      const state = await store.run(() => store.updateFolder(String(payload.folderId ?? ''), patch))
      return { ok: true, ...state, message: '标题改好了' }
    }
    case 'group-folders': {
      const ids = Array.isArray(payload.folderIds) ? payload.folderIds.map(String) : []
      const state = await store.run(() => store.setFolderGroup(ids, payload.group))
      return { ok: true, ...state, message: ids.length > 1 ? '已经归到一组了' : '分组改好了' }
    }
    case 'delete-folder': {
      const state = await store.run(() => store.deleteFolder(String(payload.folderId ?? ''), { moveTo: payload.moveTo }))
      return { ok: true, ...state }
    }
    // 2–3. 创建便签并写进内容
    case 'create-idea': {
      const idea = await store.run(() =>
        store.createIdea({ folderId: payload.folderId, title: payload.title, noteText: payload.noteText }),
      )
      return { ok: true, idea: publicIdea(idea), ...store.snapshot() }
    }
    case 'update-idea': {
      const idea = await store.run(() =>
        store.updateIdea(String(payload.ideaId ?? ''), {
          title: payload.title,
          noteText: payload.noteText,
          rev: payload.rev,
        }),
      )
      return { ok: true, idea: publicIdea(idea), ...store.snapshot() }
    }
    case 'move-idea': {
      const idea = await store.run(() => store.moveIdea(String(payload.ideaId ?? ''), String(payload.folderId ?? '')))
      return { ok: true, idea: publicIdea(idea), ...store.snapshot() }
    }
    case 'delete-idea': {
      await store.run(() => store.deleteIdea(String(payload.ideaId ?? '')))
      return { ok: true, ...store.snapshot() }
    }
    // 4-pre. 思考节奏：谁来读、停多久算读完（面板上改，落盘，重启还在）
    case 'update-settings': {
      const patch = payload.settings ?? payload.patch ?? payload.payload ?? {}
      const saved = await store.run(() => store.updateSettings(patch))
      return { ok: true, ...saved, message: '思考方式已保存' }
    }
    // 4. 读一遍 → 自动触发思考
    case 'gate': {
      return { ok: true, gate: store.gate(String(payload.ideaId ?? '')) }
    }
    case 'think': {
      const result = await think(scope, store, config, payload, signal)
      // ok:true 是信封的一部分：客户端一律按 ok 判成败，少了它「读一遍」会被当成失败。
      return { ok: true, ...result, idea: publicIdea(result.idea), ...store.snapshot() }
    }
    // 5–7. 留下 / 不留 的分支
    case 'vote': {
      const idea = await store.run(() => store.vote(String(payload.ideaId ?? ''), payload.decision))
      const message =
        payload.decision === 'discard'
          ? '已放进黑盒：主人不要看。想反悔就点「掀盖」。'
          : '留下了：已写进抽屉 drawer/。'
      return { ok: true, idea: publicIdea(idea), message, ...store.snapshot() }
    }
    case 'reveal': {
      const idea = await store.run(() => store.reveal(String(payload.ideaId ?? ''), payload.revealed === true))
      return { ok: true, idea: publicIdea(idea), ...store.snapshot() }
    }
    // 8. 最终总结
    case 'digest': {
      return { ok: true, ...(await digest(scope, store, config, payload, signal)) }
    }
    case 'export': {
      const idea = store.get(String(payload.ideaId ?? ''))
      return { ok: true, markdown: renderNoteMarkdown(idea, idea.summary) }
    }
    // 9. 备份 / 还原 / 层级
    case 'set-folder-parent': {
      const state = await store.run(() =>
        store.setFolderParent(String(payload.folderId ?? ''), payload.parentId ?? null),
      )
      return { ok: true, ...state, message: '层级改好了' }
    }
    case 'export-backup': {
      // 只读：写出去的只有 backups/ 里的一个新文件，抽屉与黑盒一个字都不动。
      const backup = await store.run(() => store.writeBackup())
      return { ok: true, backup, message: `备份好了：${backup.name}` }
    }
    case 'list-backups': {
      return { ok: true, backups: await store.run(() => store.listBackups()), backupsRoot: store.backupsDir }
    }
    case 'restore-backup': {
      const mode = payload.mode === 'merge' ? 'merge' : 'replace'
      const settings = payload.settings === true
      const file = typeof payload.file === 'string' ? payload.file : ''
      const backup = payload.backup ?? payload.data
      if (file !== '') {
        const parsed = await store.run(() => store.readBackup(file))
        const result = await store.run(() => store.restoreBackup(parsed, { mode, settings }))
        return { ok: true, ...result, message: mode === 'merge' ? '合并进来了' : '按备份还原好了' }
      }
      if (backup === null || typeof backup !== 'object') {
        throw new ThinkFailure('bad-backup', '没找到要还原的备份内容。')
      }
      const result = await store.run(() => store.restoreBackup(backup, { mode, settings }))
      return { ok: true, ...result, message: mode === 'merge' ? '合并进来了' : '按备份还原好了' }
    }
    default:
      throw new ThinkFailure('bad-action', `未知操作：${action}`)
  }
}

/**
 * Register both routes for the lifetime of the plugin.
 * @param {object} ctx - plugin context
 * @param {object} store - IdeaStore
 * @param {object} config - resolved config
 */
export function registerRoutes(ctx, store, config) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: STATE_PATH,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!admitted(res, peer)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            send(res, 405, { ok: false, error: 'method-not-allowed', message: '只接受 GET。' })
            return
          }
          try {
            await store.load()
            // `snapshot()` is the full data payload; `ok` is added separately so a
            // stray `ok` field in the store can never flip the envelope.
            send(res, 200, { ...store.snapshot(), ok: true })
          } catch (error) {
            const { status, body } = failure(error, 500)
            send(res, status, body)
          }
        },
      }),
    'dsh-idea-wall: state route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: CALL_PATH,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!admitted(res, peer)) return
          if (req.method !== 'POST') {
            send(res, 405, { ok: false, error: 'method-not-allowed', message: '只接受 POST。' })
            return
          }
          let payload
          try {
            payload = await readBody(req)
          } catch (error) {
            const { status, body } = failure(error)
            send(res, status, body)
            return
          }
          const { signal, done } = passSignal(req)
          try {
            const body = await dispatch(ctx, store, config, payload, signal)
            if (!res.writableEnded) send(res, 200, body)
          } catch (error) {
            if (!res.writableEnded) {
              const { status, body } = failure(error, signal.aborted && !(error instanceof ThinkFailure) ? 499 : 400)
              send(res, status, body)
            }
          } finally {
            done()
          }
        },
      }),
    'dsh-idea-wall: call route',
  )

  // ---------------------------------------------------------------- 备份 / 还原
  // 下载：GET /api/idea-wall/backup?file=<name>（不带 file 就现做一份）
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: BACKUP_PATH,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!admitted(res, peer)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            send(res, 405, { ok: false, error: 'method-not-allowed', message: '只接受 GET。' })
            return
          }
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const wanted = String(url.searchParams.get('file') ?? '')
          let name = wanted
          try {
            await store.load()
            if (name === '') name = (await store.run(() => store.writeBackup())).name
            const file = pathForBackup(store, name)
            const text = await readFile(file)
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="${encodeURIComponent(name)}"`,
              'cache-control': 'no-store',
              'content-length': text.length,
            })
            res.end(text)
          } catch (error) {
            const { status, body } = failure(error, 400)
            send(res, status, body)
          }
        },
      }),
    'dsh-idea-wall: backup download route',
  )

  // 上传：POST /api/idea-wall/restore?mode=replace|merge&settings=1
  // 请求体就是备份文件本身（不套一层 JSON），所以上限单独放宽到 64 MB。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: RESTORE_PATH,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!admitted(res, peer)) return
          if (req.method !== 'POST') {
            send(res, 405, { ok: false, error: 'method-not-allowed', message: '只接受 POST。' })
            return
          }
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const mode = url.searchParams.get('mode') === 'merge' ? 'merge' : 'replace'
          const settings = url.searchParams.get('settings') === '1'
          let payload
          try {
            payload = await readBody(req, MAX_RESTORE_BYTES)
          } catch (error) {
            const { status, body } = failure(error)
            send(res, status, body)
            return
          }
          try {
            await store.load()
            const result = await store.run(() => store.restoreBackup(payload, { mode, settings }))
            send(res, 200, {
              ok: true,
              ...result,
              message: mode === 'merge' ? '合并进来了' : '按备份还原好了',
            })
          } catch (error) {
            const { status, body } = failure(error, 400)
            send(res, status, body)
          }
        },
      }),
    'dsh-idea-wall: restore route',
  )
}

/** Absolute path of one backup inside `backups/` (name-only, no traversal). */
function pathForBackup(store, name) {
  const safe = String(name).replace(/[\\/]/gu, '-')
  if (!safe.endsWith('.json')) throw new ThinkFailure('backup-not-found', `没找到这个备份：「${String(name)}」。`)
  return join(store.backupsDir, safe)
}
