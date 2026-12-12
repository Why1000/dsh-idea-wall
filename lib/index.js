/**
 * Host half of the 灵感墙 plugin: service wiring only.
 *
 * Split of duties:
 *   - `lib/store.js` owns every file (one folder = one directory of notes).
 *   - `lib/http.js` exposes the store over two `/api/idea-wall/*` routes, which is
 *     how the sidebar panel talks to us (and which also runs the model passes).
 *   - `lib/index.js` (this file) only resolves where the data lives and registers
 *     two agent tools, so the same wall is reachable from a normal conversation.
 *
 * The store is constructed synchronously against a lazily-resolved data root, so
 * plugin load order cannot deadlock it.
 */

import Schema from '@deepseek-ai/schemastery'
import { resolveDataDir } from './paths.js'
import { IdeaStore } from './store.js'
import { registerRoutes } from './http.js'
import { renderNoteMarkdown } from './prompts.js'
import { UNDECIDED, normaliseSettings } from './prefs.js'
export { DEFAULT_SETTINGS, QUIET_LIMIT_MS, UNDECIDED, validateSettingsPatch } from './prefs.js'

export const name = 'dsh-idea-wall'

/**
 * Services this plugin must see before it activates.
 *
 * Declared in `./inject.js` (import side effect + re-export) instead of inline on
 * purpose: pnpm store and NTFS folders are case-insensitive, so an inline
 * `export const inject = { required: […] }` is read by the Loader as
 * `{ required: … }` — the plugin then waits for services literally named
 * `required` and `optional` and never activates. The array form has no key that
 * can collide with a service name.
 *
 * `webServer` is mandatory (the panel is useless without it). `llm` runs a pass,
 * `sessions` + `sessionProjections` let a pass follow the composer's model pick,
 * and `tools` exposes the wall to a conversation.
 */
export { inject } from './inject.js'

export const Config = Schema.object({
  /** Pin one model for every thinking pass, as `provider/model`; empty = follow the user's current model. */
  model: Schema.string().default(''),
  /** Where the wall lives; empty = `<DSH data dir>/idea-wall`. */
  dataDir: Schema.string().default(''),
  /**
   * 思考的触发方式（面板里「思考方式」可以随时改，面板上的选择优先）。
   * 不写 = 未决定：面板会请用户自己选「自动」或「手动」，不替用户先花钱。
   * `auto` 安静即读 / `manual` 只有点「思考」才读。
   */
  thinkMode: Schema.union(['auto', 'manual']).description('自动思考：auto = 停笔即读；manual = 只有点「思考」才读；不写 = 由面板里选'),
  thinkQuietMs: Schema.number().min(1000).max(300000).default(5000).description('编辑器停多久算读完（毫秒）'),
  thinkGuardMs: Schema.number().min(0).max(5000).default(800).description('最后一次打字后至少等多久才动手（毫秒）'),
})

/**
 * The producer config fragment: a pinned route nests under its provider field.
 * @param {object} config - resolved plugin config
 * @returns {object} `{}` or `{ model }`
 */
function producerConfig(config) {
  return config.model === '' ? {} : { model: config.model }
}

/**
 * Every tool must declare its output contract (`{ schema, render }`); the panel
 * itself is the place to look at the result, so the renderer adds nothing.
 */
const TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  // Must be a JSON value: returning `undefined` here makes the host reject the
  // whole tool result ("output.render returned non-lossless JSON"), even though
  // the write already happened. Keep it small — the panel is where you look.
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Register agent-facing tools. Contained on purpose: if the tool service is not
 * mounted, the panel still works.
 * @param {object} ctx - plugin context
 * @param {IdeaStore} store - the wall
 */
function registerTools(ctx, store) {
  // `ctx.get` 不触发 cordis 的注入追踪；`ctx.tools` 只有在声明过追踪时才是 getter，
  // 本插件的 inject 是数组式（只追踪)，所以统一走 get()。
  const tools = ctx.get('tools')
  if (tools === undefined) return

  tools.register({
    name: 'idea_wall_capture',
    description: 'Record one idea on the 灵感墙 (a sticky note). Use when the user says 记一下 / 存个灵感 / 灵感墙.',
    parameters: {
      type: 'object',
      properties: {
        noteText: { type: 'string', description: '灵感正文，原样保存。' },
        title: { type: 'string', description: '可选短标题；省略时取正文第一行。' },
        folder: { type: 'string', description: '可选文件夹名；省略时放进「收集」。' },
      },
      required: ['noteText'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    execute: async ({ noteText, title, folder }) => {
      await store.load()
      // ensureFolder creates the folder when the user names one that does not
      // exist yet (it is async: it also creates the drawer directory on disk).
      const target = await store.run(() => store.ensureFolder(folder === undefined || folder === '' ? '收集' : folder))
      const idea = await store.run(() => store.createIdea({ folderId: target.id, title, noteText }))
      return { ok: true, ideaId: idea.id, title: idea.title, folder: target.name }
    },
  })

  tools.register({
    name: 'idea_wall_read',
    description:
      'Read the 灵感墙. Accepted ideas carry their final summary; black-box ideas are title-only unless includeSealed is true.',
    parameters: {
      type: 'object',
      properties: {
        includeSealed: { type: 'boolean', description: '是否连黑盒标题一起返回（默认 false）。' },
        folder: { type: 'string', description: '可选：只看某个文件夹。' },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    execute: async ({ includeSealed, folder }) => {
      await store.load()
      const ideas = store
        .snapshot()
        .ideas.filter((idea) => idea.scope === 'drawer' || includeSealed === true)
        .filter((idea) => folder === undefined || idea.folder === folder)
        .map((idea) => ({
          id: idea.id,
          title: idea.title,
          folder: idea.folder,
          scope: idea.scope,
          core: idea.tree?.summary ?? null,
          summary: idea.summary?.title ?? null,
        }))
      return { ok: true, count: ideas.length, ideas }
    },
  })

  // 思考节奏也交给对话：用户说「改成手动思考」「停 10 秒再读」时，模型改的就是面板上那一份。
  tools.register({
    name: 'idea_wall_settings',
    description:
      'Read or change when the 灵感墙 reads a note (auto after quiet, or only when the user clicks 思考). Omit setters to read.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 'manual'], description: 'auto = 停笔即读；manual = 只有点「思考」才读。' },
        quietMs: { type: 'number', description: '停笔多久算读完，1000–300000 毫秒。' },
        guardMs: { type: 'number', description: '最后一次打字后至少等多久才动手，0–5000 毫秒，且必须短于 quietMs。' },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    execute: async (patch) => {
      await store.load()
      const clean = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined))
      if (Object.keys(clean).length === 0) return { ok: true, ...store.snapshot() }
      const saved = await store.run(() => store.updateSettings(clean))
      return { ok: true, ...saved }
    },
  })

  // 备份与还原也交给对话：用户说「把灵感墙备份一下」「用这个备份还原」时不用开面板。
  tools.register({
    name: 'idea_wall_backup',
    description:
      'Back up or restore the 灵感墙. `export` writes one JSON file (read-only over the data); `list` shows the shelf; `restore` replaces or merges from a file in backups/.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['export', 'list', 'restore'], description: 'export = 立刻做一份备份；list = 列已有备份；restore = 用某个备份还原。' },
        file: { type: 'string', description: 'restore 用的备份文件名（list 里给出的 name）。' },
        mode: { type: 'string', enum: ['replace', 'merge'], description: 'replace = 整盘换入（默认）；merge = 只把备份里的便签加进来。' },
        settings: { type: 'boolean', description: 'restore 时是否连思考节奏设置一起还原（默认 false）。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    execute: async ({ action, file, mode, settings }) => {
      await store.load()
      if (action === 'export') {
        const backup = await store.run(() => store.writeBackup())
        return { ok: true, ...backup, backupsRoot: store.backupsDir }
      }
      if (action === 'list') {
        return { ok: true, backupsRoot: store.backupsDir, backups: await store.run(() => store.listBackups()) }
      }
      if (action === 'restore') {
        if (typeof file !== 'string' || file === '') return { ok: false, error: 'backup-not-found', message: '要给一个备份文件名。' }
        const parsed = await store.run(() => store.readBackup(file))
        const result = await store.run(() =>
          store.restoreBackup(parsed, { mode: mode === 'merge' ? 'merge' : 'replace', settings: settings === true }),
        )
        return { ok: true, ...result }
      }
      return { ok: false, error: 'bad-action', message: `不认识的动作：${action}` }
    },
  })
}

/**
 * @param {object} ctx - plugin context
 * @param {object} config - resolved plugin config
 */
export function apply(ctx, config) {
  // 环境变量只在配置文件没写时生效；两者都没有 → 未决定（面板会问）。
  const fromEnv = String(process.env.DSH_IDEA_WALL_MODE ?? process.env.IDEA_WALL_MODE ?? '')
    .trim()
    .toLowerCase()
  const mode = config.thinkMode ?? (fromEnv === 'auto' || fromEnv === 'manual' ? fromEnv : UNDECIDED)
  // config 里的节奏只是底稿：面板上用户选过的值存在磁盘上，盖在它上面。
  const settings = normaliseSettings({
    mode,
    quietMs: config.thinkQuietMs,
    guardMs: config.thinkGuardMs,
  })
  const store = new IdeaStore(resolveDataDir(ctx, config.dataDir), {
    producer: producerConfig(config),
    settings,
  })
  // The client panel rides on the host's own Web server; without it there is nothing to serve.
  try {
    registerRoutes(ctx, store, config)
  } catch (error) {
    ctx.logger?.warn?.('idea-wall: routes not registered: %s', error instanceof Error ? error.message : String(error))
  }
  registerTools(ctx, store)
}

/** Re-exported so a test (or another plugin) can render the same markdown the panel exports. */
export { renderNoteMarkdown }
