/**
 * Browser half of 灵感墙 (the idea wall).
 *
 * This file is a CLIENT PLUGIN, not a module the Host imports. The Host never
 * sees it: `@deepseek-ai/dsh-client-modules` finds it through
 * `package.json` → `exports["./client"]` → `dsh.client` and ships it to the
 * page, where it must call `window.__ModuleLoader__.load({ id, factory })` —
 * the registration facade. Everything else (CSS, fetch helpers, components)
 * lives INSIDE the factory closure, so registering the bundle has no side
 * effects and materialising it runs exactly once.
 *
 * One sidebar entry, one main panel, three faces:
 *   · 便签墙 — folders on the left, sticky notes on the right;
 *   · 思考图 — the note's mind map: a core node (the model's one-line summary)
 *              with branch nodes around it, each opening into detail bubbles;
 *   · 定稿   — "生成总结" writes the idea down as text a later conversation can
 *              use, and "送进输入框 / 复制" hands it over.
 *
 * The flow the panel implements (numbers are the user's own steps):
 *   1. 新建文件夹          create-folder
 *   2. 新建便签            create-idea
 *   3. 写进去              the note editor (debounced autosave)
 *   4. 读一遍 → 自动思考   scheduleRead(): the ONLY place a pass is triggered.
 *   5. 留下 / 不留          vote('keep') / vote('discard')
 *   6. 留下                写进抽屉 (drawer/): the card stays, stamped 已留下
 *   7. 不留                放进黑盒: the body is wiped on disk, the card shows
 *                          ▓ 已封存，主人不要看 ▓, 掀盖 re-opens it
 *   8. 生成总结            digest(): durable, copyable text
 *
 * Trigger rule for step 4 (see scheduleRead) — WHO reads, and WHEN, is the
 * user's choice, made in the 思考方式 bar above the editor and saved on disk
 * (`settings.json`, see lib/prefs.js):
 *   mode 'auto'    the editor going quiet is a read;
 *   mode 'manual'  only the 思考 button reads — going quiet does nothing.
 * A pass starts only when ALL of these hold —
 *   a. the editor has been quiet for settings.quietMs (default 5 s) AND the last
 *      edit was at least settings.guardMs ago (default 0.8 s — a fast typist never
 *      trips it); both numbers are live: a change mid-countdown wins, because the
 *      timer is re-armed from the newest settings and re-checked at start;
 *   b. the debounced autosave has landed (first save, then look) and the note is
 *      not sealed;
 *   c. the Host gate reports `shouldThink` — i.e. the note's fingerprint differs
 *      from the one recorded after the last committed pass. Same text never pays
 *      for a second pass; the saved tree is simply shown again.
 * Clicking a note schedules a read by the same rule (it never forces a pass);
 * 思考 = 立即读 bypasses (a) but still honours (c): unchanged text is reused.
 * 重新思考 is the only button that forces a fresh pass.
 */

window.__ModuleLoader__.load({
  id: 'dsh-idea-wall',
  factory: require => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** Sidebar panel id; also the `main` slot key. */
    const PANEL_ID = 'idea-wall'

    /** Host routes (see lib/http.js). */
    const STATE_PATH = '/api/idea-wall/state'
    const CALL_PATH = '/api/idea-wall/call'
/** 下载一份备份（`?file=<name>`；不带 file 就让宿主现做一份）。 */
const BACKUP_PATH = '/api/idea-wall/backup'
/** 上传一份备份（请求体就是备份文件本身）。 */
const RESTORE_PATH = '/api/idea-wall/restore'

    /**
     * Default 思考节奏; the Host sends the user's saved choice with every
     * snapshot (`settings`), and the 思考方式 bar edits it.
     */
    const DEFAULT_SETTINGS = { mode: 'auto', quietMs: 5000, guardMs: 800, autosaveMs: 700 }
    /** Same ranges the Host enforces (lib/prefs.js), so the UI never offers a value it would reject. */
    const QUIET_MIN_MS = 1000
    const QUIET_MAX_MS = 300000
    const GUARD_STEPS = [0, 200, 300, 500, 800, 900, 1000, 1500, 2000, 3000]
    /** 档位的人话说明：改完就知道差别在哪 */
    const GUARD_HINT = {
      0: '不停顿也照读',
      200: '两成秒内还在敲字就不算读完',
      300: '0.3 秒内还在敲字就不算读完',
      500: '半秒内还在敲字不算读完',
      800: '0.8 秒内还在敲字不算读完',
      900: '一秒内连续敲字就不算读完',
      1000: '整整一秒不敲才算停手',
      1500: '一秒半不敲才算停手',
      2000: '两秒不敲才算停手',
      3000: '三秒不敲才算停手',
    }

    /**
     * Fold a Host snapshot's settings into a usable rhythm. `mode` may be
     * 'unknown': the Host says "either" (YAML key or env var), and the panel must
     * ask the user rather than guess, because guessing "auto" starts model
     * passes nobody asked for.
     */
    function adoptSettings(data) {
      const source = data?.settings !== null && typeof data?.settings === 'object' ? data.settings : {}
      const quietMs = Number.isFinite(source.quietMs) ? source.quietMs : DEFAULT_SETTINGS.quietMs
      return {
        mode: source.mode === 'manual' || source.mode === 'unknown' ? source.mode : source.mode === 'auto' ? 'auto' : 'unknown',
        quietMs,
        guardMs: Number.isFinite(source.guardMs) ? source.guardMs : DEFAULT_SETTINGS.guardMs,
        autosaveMs: Number.isFinite(source.autosaveMs) ? source.autosaveMs : DEFAULT_SETTINGS.autosaveMs,
      }
    }

    /* ---------------------------------------------------------------- *
     * Network: two tiny wrappers, same-origin
     * ---------------------------------------------------------------- */

    /** POST one command; throws an Error carrying the host's Chinese message. */
    async function call(action, payload = {}) {
      const where = `${action}/fetch(${typeof fetch})`
      let response
      try {
        response = await fetch(CALL_PATH, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...payload }),
        })
      } catch (err) {
        // Never let a transport failure collapse into a bare "操作失败".
        throw Object.assign(new Error(`${err?.message ?? err} @${where}`), { code: 'network' })
      }
      const data = await response.json().catch(() => ({
        ok: false,
        error: 'bad-json',
        message: '宿主返回了非 JSON 内容。',
      }))
      // 失败只看「有没有明确失败」：ok:false 或带了 error 码。少了 ok 字段的成功回包不该被当成失败。
      const failed = data?.ok === false || (typeof data?.error === 'string' && data.error !== '')
      if (failed) {
        const error = new Error(data?.message ?? data?.error ?? '操作失败')
        error.code = data?.error
        throw error
      }
      return data
    }

    /** Read the whole wall. */
    async function readState() {
      const response = await fetch(STATE_PATH, { credentials: 'same-origin' })
      const data = await response.json()
      if (data?.ok !== true) throw new Error(data?.message ?? '无法读取灵感墙')
      return data
    }

    /** An empty model for the first render. */
    function emptyModel() {
      return { folders: [], ideas: [], paths: {} }
    }

    /** Fold a host snapshot into the panel model (the host always sends the whole wall). */
    function adoptModel(data) {
      return {
        folders: Array.isArray(data.folders) ? data.folders : [],
        ideas: Array.isArray(data.ideas) ? data.ideas : [],
        paths: data.paths !== null && typeof data.paths === 'object' ? data.paths : {},
      }
    }

    /**
     * The digest is **derived** from the saved summary, never from transient
     * state: summary lives on the note and survives reloads, so this helper
     * is what makes the text come back after 留下 / 刷新 / 重载.
     */
    function digestToMarkdown(summary) {
      if (summary === null || summary === undefined || typeof summary !== 'object') return null
      const lines = []
      if (summary.title) lines.push(`**${summary.title}**`, '')
      if (summary.summary) lines.push(summary.summary, '')
      for (const section of Array.isArray(summary.sections) ? summary.sections : []) {
        lines.push(`### ${section.heading ?? ''}`, '', section.body ?? '', '')
      }
      const text = lines.join('\n').trim()
      return text === '' ? null : text
    }

    /* ---------------------------------------------------------------- *
     * Small pieces
     * ---------------------------------------------------------------- */

    /** The sidebar icon: two overlapping sticky notes. */
    function IdeaWallIcon({ size = 18, active = false }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': true },
        h('rect', {
          x: 2.2, y: 3.2, width: 9.2, height: 9.2, rx: 1.6,
          stroke: 'currentColor', strokeWidth: 1.3, opacity: active ? 1 : 0.8,
        }),
        h('rect', {
          x: 6.6, y: 7.4, width: 9.2, height: 9.2, rx: 1.6,
          fill: 'var(--dsw-alias-bg-base,#fff)', stroke: 'currentColor', strokeWidth: 1.3,
        }),
        h('path', {
          d: 'M9.4 10.4h4.2M9.4 12.6h2.8M4.4 6h3',
          stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round',
        }),
      )
    }

    /** One-line preview. */
    function preview(text, max = 90) {
      const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
      return flat.length > max ? `${flat.slice(0, max)}…` : flat
    }

    /** Stable rotation per id, so a note does not jump when re-rendered. */
    function tilt(id) {
      let hash = 0
      for (const char of String(id)) hash = (hash * 31 + char.charCodeAt(0)) % 1000
      return `${((hash % 7) - 3) * 0.35}deg`
    }

    /** Relative age. */
    function ago(iso) {
      const then = Date.parse(iso ?? '')
      if (!Number.isFinite(then)) return ''
      const seconds = Math.max(0, Math.round((Date.now() - then) / 1000))
      if (seconds < 60) return '刚刚'
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
      if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
      return `${Math.floor(seconds / 86400)} 天前`
    }

    /** Human size for backup rows. */
    function formatSize(bytes) {
      const size = Number(bytes)
      if (!Number.isFinite(size) || size <= 0) return '—'
      if (size < 1024) return `${size} B`
      if (size < 1024 * 1024) return `${Math.round(size / 102.4) / 10} KB`
      return `${Math.round(size / 104857.6) / 10} MB`
    }

    /* ---------------------------------------------------------------- *
     * Layout（可拖拽分栏 + 折叠，存在 localStorage 里）
     * ---------------------------------------------------------------- */

    const LAYOUT_KEY = 'dsh-idea-wall.layout.v1'

    /** 默认宽度/高度；数字都在下面 MIN/MAX 里夹过一遍才生效。 */
    const DEFAULT_LAYOUT = { treeW: 236, wallW: 420, boxH: 132, treeHidden: false, boxHidden: false }

    const LAYOUT_LIMITS = {
      treeMin: 176,
      treeMax: 420,
      wallMin: 280,
      wallMax: 720,
      readerMin: 320,
      boxMin: 72,
      boxMax: 420,
      treeListMin: 120,
      splitter: 6,
    }

    function clampSize(value, min, max) {
      const size = Number(value)
      if (!Number.isFinite(size)) return min
      return Math.min(Math.max(size, min), Math.max(min, max))
    }

    /** 存过的布局；坏了就当没存过，绝不因为一块 localStorage 打不开面板。 */
    function readStoredLayout() {
      try {
        const raw = window.localStorage.getItem(LAYOUT_KEY)
        if (raw === null) return { ...DEFAULT_LAYOUT }
        const parsed = JSON.parse(raw)
        return {
          treeW: clampSize(parsed?.treeW ?? DEFAULT_LAYOUT.treeW, LAYOUT_LIMITS.treeMin, LAYOUT_LIMITS.treeMax),
          wallW: clampSize(parsed?.wallW ?? DEFAULT_LAYOUT.wallW, LAYOUT_LIMITS.wallMin, LAYOUT_LIMITS.wallMax),
          boxH: clampSize(parsed?.boxH ?? DEFAULT_LAYOUT.boxH, LAYOUT_LIMITS.boxMin, LAYOUT_LIMITS.boxMax),
          treeHidden: parsed?.treeHidden === true,
          boxHidden: parsed?.boxHidden === true,
        }
      } catch (err) {
        return { ...DEFAULT_LAYOUT }
      }
    }

    function writeStoredLayout(layout) {
      try {
        window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
      } catch (err) {
        /* 隐私模式/配额满：布局只在这一次会话里生效，不影响别的功能 */
      }
    }

    /** 备份时间是 ISO 串，状态条上写成本地「12-12 15:08」更好认。 */
    function localTime(iso) {
      const raw = String(iso ?? '')
      const date = new Date(raw)
      if (Number.isNaN(date.getTime())) return raw
      const pad = value => String(value).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /* ---------------------------------------------------------------- *
     * Sticky note
     * ---------------------------------------------------------------- */

    /**
     * One sticky note.
     *
     * The card itself IS the button that opens the note, so the 挪到 entry lives
     * beside it rather than inside it (a button cannot nest a button): a wrapper
     * holds the card and a small pill, and the pill's menu is positioned `fixed`
     * from the pill's rect — the note column is a scroll box, and an absolutely
     * positioned menu would be clipped at its edges.
     *
     * 黑盒便签（scope 'private'）不给移动入口：它的正文已经不在这张卡里。
     *
     * @param {object} props - idea, active, thinking, onOpen, moveGroups, onMove
     */
    function StickyNote({ idea, active, thinking, onOpen, moveGroups, onMove }) {
      const sealed = idea.scope === 'private'
      // 「想过没有」看 tree：宿主对封存便签会藏掉 tree，所以还留了 thought 标记。
      const thought = idea.thought === true || (idea.tree !== null && idea.tree !== undefined)
      const classes = ['iw-note']
      if (active) classes.push('is-active')
      if (sealed) classes.push('is-sealed')
      if (thinking) classes.push('is-thinking')
      const groups = Array.isArray(moveGroups) ? moveGroups : []
      const movable = sealed !== true && groups.length > 0 && typeof onMove === 'function'
      if (movable) classes.push('is-movable')
      /** `null` = menu closed; otherwise the fixed-position box it was opened at. */
      const [menu, setMenu] = useState(null)
      const wrapRef = useRef(null)

      // 菜单开着时：点到外面或按 Esc 就收起（点菜单内部不算外面）。
      useEffect(() => {
        if (menu === null) return undefined
        const onDown = event => {
          if (wrapRef.current !== null && event.target instanceof Node && wrapRef.current.contains(event.target)) return
          setMenu(null)
        }
        const onKey = event => {
          if (event.key === 'Escape') setMenu(null)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [menu])

      /** Open the target list right above this pill, clamped into the viewport. */
      const toggleMenu = event => {
        event.preventDefault()
        event.stopPropagation()
        if (menu !== null) {
          setMenu(null)
          return
        }
        const rect = event.currentTarget.getBoundingClientRect()
        const width = 220
        setMenu({
          left: `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`,
          bottom: `${Math.max(8, window.innerHeight - rect.top + 6)}px`,
          width: `${width}px`,
          maxHeight: `${Math.min(320, Math.max(150, rect.top - 24))}px`,
        })
      }

      const menuNode =
        menu === null
          ? null
          : h(
              'div',
              { className: 'iw-note-move-menu', role: 'menu', 'aria-label': '把便签挪到', style: menu },
              h('div', { className: 'iw-note-move-head' }, '把这张便签挪到'),
              groups.map(group =>
                h(
                  'div',
                  { key: `move-group:${group.name ?? '·'}`, className: 'iw-note-move-group' },
                  group.name !== null && group.name !== undefined
                    ? h('div', { className: 'iw-note-move-group-name', title: group.name }, group.name)
                    : null,
                  group.folders.map(folder =>
                    h(
                      'button',
                      {
                        key: folder.id,
                        type: 'button',
                        role: 'menuitem',
                        className: `iw-note-move-item${folder.id === idea.folderId ? ' is-current' : ''}`,
                        disabled: folder.id === idea.folderId,
                        title: `${folder.path ?? folder.name}${typeof folder.count === 'number' ? ` · ${folder.count} 张便签` : ''}`,
                        onClick: event => {
                          event.preventDefault()
                          event.stopPropagation()
                          setMenu(null)
                          onMove(idea.id, folder.id)
                        },
                      },
                      // 清单里也按层缩进，否则「夜里想起」和它的父标题看起来是同级。
                      h(
                        'span',
                        {
                          className: 'iw-note-move-name',
                          style: folder.depth > 0 ? { paddingLeft: `${Math.min(folder.depth, 6) * 10}px` } : undefined,
                        },
                        folder.depth > 0 ? '└ ' : '',
                        folder.name,
                      ),
                      typeof folder.count === 'number' ? h('span', { className: 'iw-note-move-count' }, `${folder.count}`) : null,
                    ),
                  ),
                ),
              ),
            )

      /*
       * 状态双编码：图标 + 文字，颜色只作辅助。四态就在卡片右上角，不点开也认得出。
       *   ◌ 未读    ✓ 已思考    ▣ 已留下    ▓ 已封存
       */
      const state = sealed ? 'sealed' : idea.vote?.decision === 'keep' ? 'kept' : thought ? 'thought' : 'unread'
      const STATE_TEXT = { unread: '未读', thought: '已思考', kept: '已留下', sealed: '已封存' }
      const STATE_ICON = { unread: '◌', thought: '✓', kept: '▣', sealed: '▓' }
      return h(
        'div',
        { className: 'iw-note-wrap', ref: wrapRef },
        h(
          'button',
          {
            type: 'button',
            className: classes.join(' '),
            style: { '--iw-tilt': tilt(idea.id) },
            onClick: () => onOpen(idea.id),
            title: sealed ? '这条已封存（主人不要看）' : '点一下，读一遍并展开思考',
          },
          h(
            'span',
            { className: 'iw-note-head' },
            h('span', { className: 'iw-note-title' }, idea.title || '未命名灵感'),
            h(
              'span',
              { className: `iw-state iw-state--${state}`, title: `状态：${STATE_TEXT[state]}` },
              h('span', { className: 'iw-state-icon', 'aria-hidden': 'true' }, STATE_ICON[state]),
              STATE_TEXT[state],
            ),
          ),
          sealed
            ? h('span', { className: 'iw-note-body iw-note-body--sealed' }, '▓ 已封存，主人不要看 ▓')
            : h('span', { className: 'iw-note-body' }, preview(idea.noteText || '（空白便签）')),
          idea.tree?.summary ? h('span', { className: 'iw-note-core', title: idea.tree.summary }, `核心：${idea.tree.summary}`) : null,
          h('span', { className: 'iw-note-foot' }, h('span', { className: 'iw-note-time' }, ago(idea.updatedAt ?? idea.createdAt))),
          thinking ? h('span', { className: 'iw-note-scan' }) : null,
        ),
        movable
          ? h(
              'div',
              { className: 'iw-note-move' },
              h(
                'button',
                {
                  type: 'button',
                  className: `iw-note-move-btn${menu !== null ? ' is-open' : ''}`,
                  title: '更多：把这张便签挪到别的标题下',
                  'aria-label': '这张便签的更多操作',
                  'aria-haspopup': 'menu',
                  'aria-expanded': menu !== null,
                  onClick: toggleMenu,
                },
                '⋯',
              ),
              menuNode,
            )
          : null,
      )
    }

    /* ---------------------------------------------------------------- *
     * Mind map
     * ---------------------------------------------------------------- */

    function DetailBubble({ text }) {
      return h('li', { className: 'iw-detail' }, text)
    }

    /** One branch node; clicking the head toggles its detail bubbles. */
    function BranchNode({ branch, index, open, onToggle }) {
      const details = branch.details ?? []
      return h(
        'div',
        { className: `iw-branch${open ? ' is-open' : ''}`, style: { '--iw-delay': `${index * 70}ms` } },
        h(
          'button',
          { type: 'button', className: 'iw-branch-head', onClick: onToggle, 'aria-expanded': open },
          h('span', { className: 'iw-branch-title' }, branch.title),
          h('span', { className: 'iw-branch-hint' }, open ? '收起' : `${details.length} 条细节`),
        ),
        branch.summary ? h('p', { className: 'iw-branch-summary' }, branch.summary) : null,
        open && details.length > 0
          ? h('ul', { className: 'iw-details' }, details.map((detail, position) => h(DetailBubble, { key: position, text: detail })))
          : null,
      )
    }

    /**
     * The thinking tree: a core node in the middle, branches on two rails joined
     * by bezier edges measured at render time (the panel can be any width).
     */
    function MindMap({ tree, thinking, error, onRetry, hint }) {
      const [open, setOpen] = useState(() => ({}))
      const stageRef = useRef(null)
      const coreRef = useRef(null)
      const branchRefs = useRef([])
      const [edges, setEdges] = useState([])

      const branches = tree?.branches ?? []

      useEffect(() => {
        const stage = stageRef.current
        const core = coreRef.current
        if (stage === null || core === null) {
          setEdges([])
          return undefined
        }
        const measure = () => {
          const box = stage.getBoundingClientRect()
          const coreBox = core.getBoundingClientRect()
          const midY = coreBox.top - box.top + coreBox.height / 2
          const coreMid = coreBox.left - box.left + coreBox.width / 2
          const next = []
          branchRefs.current.forEach((node, index) => {
            if (node === null) return
            const rect = node.getBoundingClientRect()
            const y = rect.top - box.top + 18
            if (rect.left - box.left > coreMid) {
              const fromX = coreBox.left - box.left + coreBox.width
              const toX = rect.left - box.left
              next.push({ key: index, d: `M ${fromX} ${midY} C ${fromX + 42} ${midY}, ${toX - 42} ${y}, ${toX} ${y}` })
            } else {
              const fromX = coreBox.left - box.left
              const toX = rect.right - box.left
              next.push({ key: index, d: `M ${fromX} ${midY} C ${fromX - 42} ${midY}, ${toX + 42} ${y}, ${toX} ${y}` })
            }
          })
          setEdges(next)
        }
        measure()
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
        observer?.observe(stage)
        for (const node of branchRefs.current) if (node !== null) observer?.observe(node)
        return () => observer?.disconnect()
      }, [tree, open])

      if (thinking) {
        return h(
          'div',
          { className: 'iw-map iw-map--thinking' },
          h(
            'div',
            { className: 'iw-core iw-core--pulse' },
            h('span', { className: 'iw-core-label' }, '正在读这一遍…'),
            h('span', { className: 'iw-core-text' }, '把一个念头展开成一张图'),
          ),
        )
      }

      if (error !== null && error !== undefined) {
        return h(
          'div',
          { className: 'iw-map iw-map--error' },
          h('p', { className: 'iw-error' }, error),
          onRetry ? h('button', { type: 'button', className: 'iw-btn', onClick: onRetry }, '再读一遍') : null,
        )
      }

      if (tree === null || tree === undefined) {
        return h(
          'div',
          { className: 'iw-map iw-map--empty' },
          h('p', null, hint || '把想思考的事情写进便签，我就会读一遍。'),
          h('p', { className: 'iw-hint' }, '也可以点右上角的「读一遍」立刻触发；同样的文字只会被读一次。'),
        )
      }

      // Even branches → right rail, odd → left rail.
      const rails = [[], []]
      branches.forEach((branch, index) => rails[index % 2].push({ branch, index }))
      const renderSlot = entry =>
        h(
          'div',
          {
            key: entry.index,
            className: 'iw-branch-slot',
            ref: node => {
              branchRefs.current[entry.index] = node
            },
          },
          h(BranchNode, {
            branch: entry.branch,
            index: entry.index,
            open: open[entry.index] === true,
            onToggle: () => setOpen(current => ({ ...current, [entry.index]: current[entry.index] !== true })),
          }),
        )

      return h(
        'div',
        { className: 'iw-map', ref: stageRef },
        h('svg', { className: 'iw-edges', 'aria-hidden': true }, edges.map(edge => h('path', { key: edge.key, d: edge.d, className: 'iw-edge' }))),
        h('div', { className: 'iw-rail iw-rail--left' }, rails[1].map(renderSlot)),
        h(
          'div',
          { className: 'iw-core-wrap' },
          h(
            'div',
            { className: 'iw-core', ref: coreRef },
            h('span', { className: 'iw-core-label' }, '核心'),
            h('span', { className: 'iw-core-text' }, tree.summary),
            h('span', { className: 'iw-core-meta' }, `${branches.length} 个分支 · 点分支看细节`),
          ),
        ),
        h('div', { className: 'iw-rail iw-rail--right' }, rails[0].map(renderSlot)),
      )
    }

    /* ---------------------------------------------------------------- *
     * The panel
     * ---------------------------------------------------------------- */

    /** 灵感墙 panel: mounted into `main` and listed in `sidebar.panellist`. */
    function IdeaWallPanel(props) {
      const [model, setModel] = useState(emptyModel)
      const [folderId, setFolderId] = useState(null)
      const [draftTitle, setDraftTitle] = useState('')
      const [draftText, setDraftText] = useState('')
      const [selected, setSelected] = useState(null)
      const [thinking, setThinking] = useState(false)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [digestText, setDigestText] = useState(null)
      const [revealedText, setRevealedText] = useState('')
      /** 思考节奏 — the user's choice of who reads and how soon (synced with the Host). */
      const [settings, setSettings] = useState(DEFAULT_SETTINGS)
      const [settingsSource, setSettingsSource] = useState('default')
      const [pendingRead, setPendingRead] = useState(null)
      /** Non-null while the inline 「新文件夹」 input is open (null = closed). */
      const [folderDraft, setFolderDraft] = useState(null)
      /** 改名字：{ id, draft } */
      const [folderRename, setFolderRename] = useState(null)
      /** 等第二次点击确认删除的标题 id */
      const [folderConfirm, setFolderConfirm] = useState(null)
      /** 整理模式：null = 正常，Set = 正在勾选要归组的标题 */
      const [picking, setPicking] = useState(null)
      const [groupDraft, setGroupDraft] = useState('')
      /** 分组是否折叠：{ 组名: true } */
      const [foldedGroups, setFoldedGroups] = useState({})
      /** 正在「挪进另一个标题」的文件夹 id（null = 没在挪） */
      const [folderMove, setFolderMove] = useState(null)
      /** 选好了备份文件、等用户选整盘还原还是合并：{ name, text } */
      const [restoreDraft, setRestoreDraft] = useState(null)
      const [backups, setBackups] = useState([])
      /** 备份记录抽屉是不是摊开着——只有摊开时才去列盘上的备份 */
      const [showBackups, setShowBackups] = useState(false)
      /** 顶部「⋯」菜单开着吗（备份 / 备份记录 / 还原 / 思考设置 / 新建标题） */
      const [moreOpen, setMoreOpen] = useState(false)
      /** 思考设置弹层（低频参数退到二级，不再常驻第二行） */
      const [settingsOpen, setSettingsOpen] = useState(false)
      /** 正文保存状态：'' 静默 / saving 保存中 / saved 已保存 —— 底部状态条用它 */
      const [saveState, setSaveState] = useState('')
      /** 正在挑新父级的标题 id（null = 没在挑）；和 folderMove 的区别是它从行尾 ⋯ 进 */
      const [folderTarget, setFolderTarget] = useState(null)
      /** 行尾「⋯」菜单展开的是哪个标题（null = 都没开） */
      const [folderMenu, setFolderMenu] = useState(null)
      /** 「新建子标题」时记住父级：{ parentId, parentName } */
      const [folderParent, setFolderParent] = useState(null)
      /** 只看某一组（null = 不按组筛） */
      const [groupOnly, setGroupOnly] = useState(null)
      /** 阅读器右上「⋯」菜单 */
      const [readerMenu, setReaderMenu] = useState(false)
      /** 「不留」的二次确认（正文会被抹掉，不能一点就走） */
      const [discardConfirm, setDiscardConfirm] = useState(false)
      /** 分栏尺寸 / 折叠状态（localStorage 持久化，见 readStoredLayout） */
      const [layout, setLayout] = useState(readStoredLayout)
      /** 正在拖的分隔线：'' | 'tree' | 'wall' | 'box'（只影响光标与高亮） */
      const [dragging, setDragging] = useState('')
      const bodyRef = useRef(null)
      const layoutRef = useRef(layout)

      const draftTitleRef = useRef(draftTitle)
      const draftTextRef = useRef(draftText)
      /** Did the user type into the note that is currently open? */
      const dirtyRef = useRef(false)
      const selectedRef = useRef(selected)
      const thinkingRef = useRef(false)
      const lastEditAt = useRef(0)
      /** Newest rhythm; timers read through this ref so a mid-countdown change wins. */
      const settingsRef = useRef(DEFAULT_SETTINGS)
      /** Token of the read currently counting down; stale timers check it and go quiet. */
      const armedRef = useRef(null)
      /** Bumped by every arm/cancel so a timer callback that already fired can tell it was overtaken. */
      const readSeq = useRef(0)
      /** Whole seconds until the armed read; kept in state only so the hint ticks. */
      const countdownLeft = pendingRead === null ? null : Math.max(0, Math.ceil((pendingRead.until - Date.now()) / 1000))
      useEffect(() => {
        if (pendingRead === null) return undefined
        const timer = window.setInterval(() => setPendingRead(current => (current === null ? null : { ...current })), 500)
        return () => window.clearInterval(timer)
      }, [pendingRead === null])
      const idleTimer = useRef(null)
      const saveTimer = useRef(null)
      const noticeTimer = useRef(null)
      /** 隐藏的 `<input type=file>`：还原入口就是点它 */
      const restoreInput = useRef(null)
      draftTitleRef.current = draftTitle
      draftTextRef.current = draftText
      selectedRef.current = selected
      thinkingRef.current = thinking
      settingsRef.current = settings
      layoutRef.current = layout

      /**
       * 实际要画的宽度：intent（用户拖出来的尺寸）先算出来，再按当前容器宽度
       * 「按比例」收一遍——窗口变小收、窗口变大自己长回去，intent 本身不改。
       */
      const displaySizes = useCallback(next => {
        const body = bodyRef.current
        const treeVisible = next.treeHidden !== true
        if (body === null) return { treeW: next.treeW, wallW: next.wallW }
        const width = body.getBoundingClientRect().width
        let treeW = next.treeW
        let wallW = next.wallW
        if (!(width > 480)) return { treeW, wallW } // 极窄时交给媒体查询，单列布局
        const fixed = LAYOUT_LIMITS.splitter * (treeVisible ? 2 : 1)
        const available = Math.max(0, width - fixed - LAYOUT_LIMITS.readerMin)
        const over = (treeVisible ? treeW : 0) + wallW - available
        if (over > 0) {
          const sum = (treeVisible ? treeW : 0) + wallW
          const shrinkTree = sum === 0 ? 0 : Math.round((over * treeW) / sum)
          treeW = Math.max(LAYOUT_LIMITS.treeMin, treeW - shrinkTree)
          wallW = Math.max(LAYOUT_LIMITS.wallMin, wallW - (over - shrinkTree))
        }
        return { treeW, wallW }
      }, [])

      /** 把布局写进 .iw-body 的 CSS 变量；拖动时直接改变量，不走 React 重渲染。 */
      const applyLayout = useCallback(
        next => {
          const body = bodyRef.current
          if (body === null) return
          const shown = displaySizes(next)
          body.style.setProperty('--iw-tree-w', `${shown.treeW}px`)
          body.style.setProperty('--iw-wall-w', `${shown.wallW}px`)
          body.style.setProperty('--iw-box-h', `${next.boxH}px`)
          body.classList.toggle('is-tree-hidden', next.treeHidden === true)
          body.classList.toggle('is-box-hidden', next.boxHidden === true)
        },
        [displaySizes],
      )

      useEffect(() => {
        applyLayout(layout)
      }, [layout, applyLayout])

      /** 落盘 + 生效：折叠、还原默认、拖完手都走这里。 */
      const commitLayout = useCallback(
        patch => {
          const next = { ...layoutRef.current, ...patch }
          layoutRef.current = next
          writeStoredLayout(next)
          applyLayout(next)
          setLayout(next)
        },
        [applyLayout],
      )

      /** 当前容器还能放下多宽：窗口变小的时候按这个上限把栏收回来。 */
      const layoutLimits = useCallback(() => {
        const body = bodyRef.current
        const width = body === null ? 1200 : body.getBoundingClientRect().width
        const treeVisible = layoutRef.current.treeHidden !== true
        const fixed = LAYOUT_LIMITS.splitter * (treeVisible ? 2 : 1)
        const treeRoom = width - fixed - LAYOUT_LIMITS.wallMin - LAYOUT_LIMITS.readerMin
        const wallRoom = width - fixed - (treeVisible ? layoutRef.current.treeW : 22) - LAYOUT_LIMITS.readerMin
        return {
          treeMax: Math.min(LAYOUT_LIMITS.treeMax, Math.max(LAYOUT_LIMITS.treeMin, treeRoom)),
          wallMax: Math.min(LAYOUT_LIMITS.wallMax, Math.max(LAYOUT_LIMITS.wallMin, wallRoom)),
          width,
        }
      }, [])

      /**
       * 拖分隔线。pointerdown 记下起点，pointermove 只改 CSS 变量（光标实时跟手），
       * pointerup 才写 localStorage，避免拖动过程中反复 setState。
       */
      const beginResize = useCallback(
        (kind, event) => {
          if (typeof event.button === 'number' && event.button !== 0) return
          const body = bodyRef.current
          if (body === null) return
          event.preventDefault()
          const startX = event.clientX
          const startY = event.clientY
          // 起点用「当前画出来的宽度」，否则窗口缩过之后再拖会跳一下
          const base = { ...layoutRef.current, ...displaySizes(layoutRef.current) }
          const box = body.getBoundingClientRect()
          const limits = layoutLimits()
          const maxBox = Math.max(
            LAYOUT_LIMITS.boxMin,
            Math.min(LAYOUT_LIMITS.boxMax, box.height - LAYOUT_LIMITS.splitter - LAYOUT_LIMITS.treeListMin),
          )
          let latest = null
          setDragging(kind)
          body.classList.add('is-resizing')

          const onMove = move => {
            if (kind === 'tree') {
              latest = { treeW: clampSize(base.treeW + (move.clientX - startX), LAYOUT_LIMITS.treeMin, limits.treeMax) }
            } else if (kind === 'wall') {
              latest = { wallW: clampSize(base.wallW + (move.clientX - startX), LAYOUT_LIMITS.wallMin, limits.wallMax) }
            } else {
              // 往上拖 = 黑盒变高
              latest = { boxH: clampSize(base.boxH + (startY - move.clientY), LAYOUT_LIMITS.boxMin, maxBox) }
            }
            layoutRef.current = { ...layoutRef.current, ...latest }
            applyLayout(layoutRef.current)
          }

          const onUp = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
            window.removeEventListener('pointercancel', onUp)
            body.classList.remove('is-resizing')
            setDragging('')
            if (latest !== null) {
              writeStoredLayout(layoutRef.current)
              setLayout(layoutRef.current)
            }
          }

          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
          window.addEventListener('pointercancel', onUp)
        },
        [applyLayout, layoutLimits, displaySizes],
      )

      /** 窗口缩放：只重算显示宽度（intent 不动），所以窗口放大回来还能长回去。 */
      useEffect(() => {
        const body = bodyRef.current
        if (body === null || typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(() => {
          applyLayout(layoutRef.current)
        })
        observer.observe(body)
        return () => observer.disconnect()
      }, [applyLayout])

      const ideas = model.ideas
      const selectedIdea = useMemo(() => ideas.find(idea => idea.id === selected) ?? null, [ideas, selected])
      const openIdeas = ideas.filter(idea => idea.scope !== 'private')
      const sealedIdeas = ideas.filter(idea => idea.scope === 'private')
      const kept = ideas.filter(idea => idea.vote?.decision === 'keep').length
      const thought = ideas.filter(idea => idea.thought === true || (idea.tree !== null && idea.tree !== undefined)).length
      const sealedView = selectedIdea !== null && selectedIdea.scope === 'private'

      /** Merge a host reply into local state (wall + 思考节奏, both ride on every snapshot). */
      const absorb = useCallback(data => {
        if (data === null || typeof data !== 'object') return
        if (Array.isArray(data.ideas)) setModel(adoptModel(data))
        if (data.settings !== null && typeof data.settings === 'object') {
          setSettings(adoptSettings(data))
          setSettingsSource(typeof data.settingsSource === 'string' ? data.settingsSource : 'default')
        }
      }, [])

      /** Show a message briefly. */
      const flash = useCallback(message => {
        setNotice(message)
        window.clearTimeout(noticeTimer.current)
        noticeTimer.current = window.setTimeout(() => setNotice(current => (current === message ? null : current)), 3000)
      }, [])

      /**
       * Every failure leaves a red line in the reader. Clear it as soon as the
       * user opens another note or types again — an error from a previous view
       * must not sit above a healthy mind map and read as "this broke".
       */
      useEffect(() => {
        setError(null)
      }, [selected])
      // Opening the panel is a read.
      useEffect(() => {
        let cancelled = false
        /**
         * 插件刚重载完的头一两百毫秒，宿主可能还没把路由挂好：读失败或读回一面
         * 空墙就再试一次。否则面板会停在「0 便签」上，看起来像数据全丢了。
         */
        const read = attempt => {
          readState()
            .then(data => {
              if (cancelled) return
              absorb(data)
              if (attempt < 3 && Array.isArray(data.ideas) && data.ideas.length === 0) {
                window.setTimeout(() => {
                  if (!cancelled) read(attempt + 1)
                }, 700)
              }
            })
            .catch(err => {
              if (cancelled) return
              if (attempt < 3) {
                window.setTimeout(() => {
                  if (!cancelled) read(attempt + 1)
                }, 700)
                return
              }
              setError(err?.message ?? '无法读取灵感墙')
            })
        }
        read(1)
        // 顺手数一数盘上已有几份备份，好让「备份记录」按钮带个数字。
        void call('list-backups', {})
          .then(data => {
            if (!cancelled && Array.isArray(data?.backups)) setBackups(data.backups)
          })
          .catch(() => {})
        return () => {
          cancelled = true
        }
      }, [absorb])

      /**
       * The panel is not the only way in: a conversation ("记一下，放进『产品』")
       * can create folders and notes behind our back. Re-read when the window
       * regains focus so those show up without a reload — otherwise a folder the
       * user just created by asking the assistant looks like "创建失败".
       */
      useEffect(() => {
        let cancelled = false
        const refresh = () => {
          if (document.visibilityState === 'hidden') return
          readState()
            .then(data => {
              if (!cancelled) absorb(data)
            })
            .catch(() => {
              // A background refresh must never raise a red banner over a wall
              // the user is currently reading.
            })
        }
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        return () => {
          cancelled = true
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [absorb])

      // Leaving the panel cancels any pending automatic pass.
      useEffect(
        () => () => {
          window.clearTimeout(idleTimer.current)
          window.clearTimeout(saveTimer.current)
          window.clearTimeout(noticeTimer.current)
        },
        [],
      )

      /** Load one idea into the editor. */
      const load = useCallback(idea => {
        // Swapping notes inside the autosave window would otherwise drop the last
        // edit: flush the outgoing note while the refs still point at it.
        if (dirtyRef.current === true) void saveDraftRef.current?.({ silent: true })
        window.clearTimeout(idleTimer.current)
        const id = idea?.id ?? null
        const title = idea?.title ?? ''
        const noteText = idea?.noteText ?? ''
        window.clearTimeout(saveTimer.current)
        setSelected(id)
        setDraftTitle(title)
        setDraftText(noteText)
        setDigestText(digestToMarkdown(idea?.summary))
        setRevealedText('')
        setError(null)
        // 自动思考按当前选中便签的 id 判断"还是不是同一张"，守卫 ref 必须同步更新，
        // 否则刚复制下来的新便签会被误判为"已经换了一张"，读一遍就永不触发。
        selectedRef.current = id
        // The draft refs only mirror state on the *next* render, and `openNote` runs
        // load() → runPass() in the same tick; without this, the pass's leading
        // saveDraft would pair this note's id with the previous (usually empty)
        // draft and overwrite the note with blank text.
        draftTitleRef.current = title
        draftTextRef.current = noteText
        // A freshly loaded note is clean: nothing in the editor was typed by the user.
        dirtyRef.current = false
      }, [])

      /**
       * Step 4 — one thinking pass. The Host re-checks the gate itself, so this
       * is safe to fire from a click, a timer, or two tabs at once.
       */
      const runPass = useCallback(
        async (ideaId, { force = false, automatic = false } = {}) => {
          if (typeof ideaId !== 'string' || thinkingRef.current) return
          // Whatever counted down has just become this pass, or been overtaken by it.
          window.clearTimeout(idleTimer.current)
          armedRef.current = null
          setPendingRead(null)
          if (force !== true) {
            // 一键「思考」：先落盘，再按同一道门槛问一句（没改过的文字不重复花钱）。
            await saveDraftRef.current?.({ silent: true })
            if (selectedRef.current !== ideaId) return
            try {
              const probe = await call('gate', { ideaId })
              if (probe.gate?.shouldThink !== true) {
                flash(
                  probe.gate?.reason === 'too-short'
                    ? '还没写够，再写一点我就读。'
                    : '这段文字读过了，直接看上面的图；想重来点「重新思考」。',
                )
                return
              }
            } catch {
              /* a failed probe is not a reason to refuse a pass the user asked for */
            }
          }
          setThinking(true)
          setError(null)
          try {
            const data = await call('think', { ideaId, force, automatic })
            // `think` answers `{ idea, pass }` — the tree lives in `pass`, so
            // success is judged by the tree, not by an `ok` flag.
            absorb(data)
            const next = (data.ideas ?? []).find(idea => idea.id === ideaId)
            const tree = data.pass?.tree ?? next?.tree ?? null
            if (next !== undefined) {
              setSelected(next.id)
              setDraftTitle(next.title)
              setDraftText(next.noteText)
              // A fresh pass invalidates the old summary on the Host; mirror that here.
              setDigestText(digestToMarkdown(next.summary))
            }
            if (tree === null) throw new Error('读完了，但这一遍没有长出想法，再读一次试试。')
            flash(
              data.pass?.reused === true
                ? '这段文字已经读过，直接看上次的图'
                : data.pass?.automatic === true
                  ? '停笔够了，我读了一遍，图已经展开'
                  : '读完了，图已经展开',
            )
          } catch (err) {
            setError(err?.message ?? '思考失败')
          } finally {
            setThinking(false)
          }
        },
        [absorb, flash],
      )

      /** A fresh id for the next countdown; cancelling one makes its callbacks inert. */
      const nextReadToken = useCallback(() => `read-${++readSeq.current}`, [])

      /** Drop the countdown, if any, and the hint that goes with it. */
      const cancelRead = useCallback(() => {
        window.clearTimeout(idleTimer.current)
        idleTimer.current = null
        armedRef.current = null
        setPendingRead(null)
      }, [])

      /**
       * THE trigger for "读一遍自动触发思考" — now on the user's clock.
       *
       * Re-armed on every keystroke; fires once the editor has been quiet for
       * `settings.quietMs`, and only for the note still selected at that moment.
       * mode 'manual' arms nothing: the user clicks 思考 when they want a read.
       *
       * The rhythm is read live, twice more:
       *   · when this timer fires, and after the autosave lands — the timings are
       *     re-read then too, so if the user lengthened the quiet window during
       *     the countdown the read simply re-arms (and if they shortened it, the
       *     re-arm waits far less than the old window);
       *   · changing 思考节奏 from the bar calls this again with `restart: true`
       *     (same note, no extra edit), which re-counts from the newest numbers.
       *
       * Save first, then look: the autosave is flushed before the gate probe, so
       * a read never runs on a half-finished sentence and the Host decides from
       * the text the user actually sees whether it is new.
       */
      const scheduleRead = useCallback(
        (ideaId, { restart = false } = {}) => {
          window.clearTimeout(idleTimer.current)
          idleTimer.current = null
          const token = nextReadToken()
          armedRef.current = token
          const current = settingsRef.current
          if (current.mode !== 'auto') {
            armedRef.current = null
            setPendingRead(null)
            return
          }
          setPendingRead({ id: ideaId, token, until: Date.now() + current.quietMs })
          const arm = (delay, fromFire) => {
            idleTimer.current = window.setTimeout(onFire, delay)
            async function onFire() {
              if (armedRef.current !== token) return
              const now = settingsRef.current
              if (now.mode !== 'auto') {
                cancelRead()
                return
              }
              if (selectedRef.current !== ideaId || thinkingRef.current) {
                cancelRead()
                return
              }
              // Typing guard: not while the last edit is too fresh — count the rest again.
              const fresh = Date.now() - lastEditAt.current
              if (fresh < now.guardMs) {
                setPendingRead({ id: ideaId, token, until: Date.now() + (now.guardMs - fresh) })
                arm(now.guardMs - fresh + 50)
                return
              }
              if (fromFire) await saveDraftRef.current?.({ silent: true })
              if (armedRef.current !== token || selectedRef.current !== ideaId || thinkingRef.current) {
                cancelRead()
                return
              }
              // Quiet window, re-measured against the newest settings after the save.
              const latest = settingsRef.current
              if (latest.mode !== 'auto') {
                cancelRead()
                return
              }
              const idle = Date.now() - Math.max(lastEditAt.current, restart && fromFire ? restartAt : 0)
              if (idle < latest.quietMs) {
                setPendingRead({ id: ideaId, token, until: Date.now() + (latest.quietMs - idle) })
                arm(latest.quietMs - idle + 10)
                return
              }
              cancelRead()
              try {
                const data = await call('gate', { ideaId })
                if (data.gate?.shouldThink === true && data.gate?.reason !== 'too-short') await runPass(ideaId, { automatic: true })
                else if (data.gate?.reason === 'too-short') setError(null)
              } catch {
                // A gate probe that fails must not spam the panel; the next edit retries.
              }
            }
          }
          // Restarting from the bar counts from the moment of the change; a plain
          // re-arm (edit / new note) counts from the last edit, which is newer.
          const restartAt = restart ? Date.now() : 0
          const base = Math.max(lastEditAt.current, restartAt)
          arm(Math.max(0, base + current.quietMs - Date.now()) + 10, true)
        },
        [cancelRead, nextReadToken, runPass],
      )

      /**
       * Persist the editor into the selected idea.
       *
       * A 409 `rev-conflict` means someone (another tab, the idle read, a
       * previous save) wrote the note first. The editor's text is what the user
       * sees, so we retry once against the newest revision instead of turning
       * that race into a red "保存失败" banner the user cannot act on.
       */
      const saveDraft = useCallback(
        async ({ silent = false } = {}) => {
          const idea = modelRef.current.ideas.find(candidate => candidate.id === selectedRef.current) ?? null
          if (idea === null) return null
          // Nothing was typed into this note since it was loaded: never write, even
          // if the draft happens to look different. A pass that starts in the same
          // tick as load() must not be able to persist a stale/empty draft.
          if (dirtyRef.current !== true) return idea
          const title = draftTitleRef.current
          const noteText = draftTextRef.current
          if (title === idea.title && noteText === idea.noteText) {
            dirtyRef.current = false
            return idea
          }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const current = modelRef.current.ideas.find(candidate => candidate.id === idea.id) ?? idea
            try {
              const data = await call('update-idea', { ideaId: current.id, title, noteText, rev: current.rev })
              absorb(data)
              dirtyRef.current = false
              setSaveState('saved')
              if (!silent) flash('已保存')
              return data.idea
            } catch (err) {
              if (err?.code === 'stale-rev' && attempt === 0) {
                // Pull the newest revision, then write the draft on top of it.
                try {
                  absorb(await readState())
                } catch {
                  /* keep the local copy and let the retry decide */
                }
                continue
              }
              setSaveState('')
              if (!silent) setError(err?.message ?? '保存失败')
              return null
            }
          }
          return null
        },
        [absorb, flash],
      )
      // `saveDraft` is memoised on `ideas`; the idle-read timer runs from an older
      // closure. Reading through a ref keeps the save always on the newest list.
      const modelRef = useRef(model)
      modelRef.current = model
      // Referenced by the idle timer before `saveDraft` exists in that closure.
      const saveDraftRef = useRef(saveDraft)
      saveDraftRef.current = saveDraft

      /** Typing: update the draft, re-arm autosave, re-arm the automatic read. */
      const onEdit = useCallback(
        (field, value) => {
          if (field === 'title') setDraftTitle(value)
          else setDraftText(value)
          // Editing invalidates the saved summary on the Host, so drop the rendered copy too.
          setDigestText(null)
          dirtyRef.current = true
          const idea = selectedIdea
          if (idea === null || idea.scope === 'private') return
          setError(null)
          setSaveState('saving')
          lastEditAt.current = Date.now()
          window.clearTimeout(saveTimer.current)
          saveTimer.current = window.setTimeout(() => {
            void saveDraft({ silent: true })
          }, Number.isFinite(settings.autosaveMs) ? settings.autosaveMs : DEFAULT_SETTINGS.autosaveMs)
          // Nothing to auto-read in manual mode until the user asks for it.
          if (settingsRef.current.mode === 'auto') scheduleRead(idea.id)
        },
        [saveDraft, scheduleRead, selectedIdea],
      )

      /* ---- step 1: 创建文件夹 ---- */
      /**
       * Ask for the folder name **inside the panel**.
       *
       * `window.prompt` is not an option here: the desktop shell ships Chromium
       * with the native dialog removed (`window.prompt = () => { throw new
       * Error('prompt() is not supported.') }`), so a prompt-based flow throws
       * before `try` is even entered — the click produced no request, no error
       * banner, and no folder. An inline input is both portable and cancellable.
       */
      const beginCreateFolder = useCallback(() => {
        setError(null)
        setFolderDraft('')
      }, [])

      const cancelCreateFolder = useCallback(() => setFolderDraft(null), [])

      const createFolder = useCallback(
        async (rawName, parentId = null) => {
          const name = String(rawName ?? '').trim()
          if (name === '') {
            setFolderDraft(null)
            setFolderParent(null)
            return
          }
          try {
            const data = await call('create-folder', { name, parentId: parentId ?? null })
            absorb(data)
            setFolderId(data.folder?.id ?? null)
            setFolderDraft(null)
            setFolderParent(null)
            flash(`标题「${data.folder?.name ?? name}」已建好`)
          } catch (err) {
            setError(err?.message ?? '创建文件夹失败')
          }
        },
        [absorb, flash],
      )

      /* ---- step 1b: 删掉一个空文件夹 ---- */
      const deleteFolder = useCallback(
        async folder => {
          try {
            const data = await call('delete-folder', { folderId: folder.id, moveTo: folder.parentId ?? null })
            absorb(data)
            if (folderId === folder.id) setFolderId(null)
            setFolderConfirm(null)
            const moved = data.movedTo
            flash(
              moved !== null && moved !== undefined
                ? `「${folder.name}」删掉了，${moved.count} 张便签挪到了「${moved.name}」`
                : `「${folder.name}」删掉了`,
            )
          } catch (err) {
            setError(err?.message ?? '删除文件夹失败')
          }
        },
        [absorb, flash, folderId],
      )

      /* ---- step 1c: 改标题的名字 / 把几个标题归到一个分组 ---- */
      const renameFolder = useCallback(
        async (folderIdBeingRenamed, name) => {
          try {
            const data = await call('update-folder', { folderId: folderIdBeingRenamed, name })
            absorb(data)
            setFolderRename(null)
            flash('标题改好了')
          } catch (err) {
            setError(err?.message ?? '改名失败')
          }
        },
        [absorb, flash],
      )

      /**
       * 把一张便签挪到另一个标题下（含分组里的标题）。
       *
       * 走的是已有的 `move-idea` 命令：宿主只改 note 记录里的 folder，便签目录
       * 跟着换、正文一字不动。挪之前先把编辑器里的草稿落盘 —— move 会抬 rev，
       * 拖着一个脏草稿过去下一次自动保存就会撞上 stale-rev。
       *
       * 挪完只换数据、不动视图状态：当前筛选（folderId）和选中（selected）都
       * 保持原样，选中的便签被挪走后仍然读得到。
       */
      const moveIdeaTo = useCallback(
        async (ideaId, targetFolderId) => {
          if (typeof ideaId !== 'string' || typeof targetFolderId !== 'string') return
          const target = modelRef.current.folders.find(folder => folder.id === targetFolderId) ?? null
          try {
            await saveDraftRef.current?.({ silent: true })
            const data = await call('move-idea', { ideaId, folderId: targetFolderId })
            absorb(data)
            flash(target === null ? '便签挪好了' : `便签挪到「${target.name}」了`)
          } catch (err) {
            setError(err?.message ?? '挪动便签失败')
          }
        },
        [absorb, flash],
      )

      /* ---- step 1d: 把标题挪进另一个标题（多层嵌套）/ 搬回顶层 ---- */
      const moveFolderTo = useCallback(
        async (id, parentId) => {
          if (typeof id !== 'string') return
          try {
            const data = await call('set-folder-parent', { folderId: id, parentId })
            absorb(data)
            setFolderMove(null)
            const target =
              parentId === null || parentId === undefined
                ? null
                : (modelRef.current.folders.find(folder => folder.id === parentId) ?? null)
            flash(target === null ? '搬到顶层了' : `已经放进「${target.name}」里`)
          } catch (err) {
            setError(err?.message ?? '移动标题失败')
          }
        },
        [absorb, flash],
      )

      /* ---- 备份：宿主写一个 JSON 到 backups/，浏览器再下载同一份 ---- */
      const exportBackup = useCallback(async () => {
        setBusy('backup')
        try {
          // 这一步只让宿主读数据、写一个新文件；抽屉与黑盒一个字都不动。
          const data = await call('export-backup', {})
          const name = typeof data.backup?.name === 'string' ? data.backup.name : ''
          if (name === '') throw new Error('备份没有生成文件名')
          const anchor = document.createElement('a')
          anchor.href = `${BACKUP_PATH}?file=${encodeURIComponent(name)}`
          anchor.download = name
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          const kb = Math.max(1, Math.round((data.backup?.bytes ?? 0) / 1024))
          const counts = data.backup?.counts ?? {}
          flash(`备份好了：${name} · ${kb} KB · ${counts.folders ?? 0} 个标题 / ${counts.ideas ?? 0} 张便签`)
          try {
            const listed = await call('list-backups', {})
            if (Array.isArray(listed.backups)) setBackups(listed.backups)
          } catch {
            // 列表只是顺手刷新，失败不影响已经下好的备份。
          }
        } catch (err) {
          setError(err?.message ?? '备份失败')
        } finally {
          setBusy('')
        }
      }, [flash])

      /** 读一遍 backups/ 里的清单；失败就当没备份，不打扰用户。 */
      const refreshBackups = useCallback(async () => {
        try {
          const listed = await call('list-backups', {})
          if (Array.isArray(listed.backups)) setBackups(listed.backups)
          return Array.isArray(listed.backups) ? listed.backups : []
        } catch {
          return []
        }
      }, [])

      /** 直接把盘上某个备份读进来，交给「整盘还原 / 只合并」那一步确认。 */
      const pickServerBackup = useCallback(
        async name => {
          if (typeof name !== 'string' || name === '') return
          try {
            const response = await fetch(`${BACKUP_PATH}?file=${encodeURIComponent(name)}`, {
              credentials: 'same-origin',
            })
            if (!response.ok) throw new Error(`读不了这个备份（HTTP ${response.status}）`)
            const text = await response.text()
            let parsed
            try {
              parsed = JSON.parse(text)
            } catch {
              setError('这个备份文件不是合法 JSON，可能被改坏了。')
              return
            }
            if (parsed?.format !== 'dsh-idea-wall.backup') {
              setError('这个文件不是灵感墙的备份（缺少 format 标记）。')
              return
            }
            const counts = parsed.counts ?? {}
            setRestoreDraft({
              name,
              text,
              folders: counts.folders ?? (Array.isArray(parsed.folders) ? parsed.folders.length : 0),
              ideas: counts.ideas ?? (Array.isArray(parsed.ideas) ? parsed.ideas.length : 0),
            })
            setError(null)
          } catch (err) {
            setError(err?.message ?? '读不了这个备份')
          }
        },
        [],
      )

      /** 选好文件后先给用户看一眼：还原会替换整面墙，不能只靠一次点击。 */
      const pickRestoreFile = useCallback(async file => {
        if (file === null || file === undefined) return
        try {
          const text = await file.text()
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch {
            setError('这个文件不是 JSON，挑一个 idea-wall-*.json 备份文件。')
            return
          }
          if (parsed?.format !== 'dsh-idea-wall.backup') {
            setError('这个文件不是灵感墙的备份（缺少 format 标记）。')
            return
          }
          const counts = parsed.counts ?? {}
          setRestoreDraft({
            name: String(file.name ?? '备份文件'),
            text,
            folders: counts.folders ?? (Array.isArray(parsed.folders) ? parsed.folders.length : 0),
            ideas: counts.ideas ?? (Array.isArray(parsed.ideas) ? parsed.ideas.length : 0),
          })
          setError(null)
        } catch (err) {
          setError(err?.message ?? '读不了这个文件')
        }
      }, [])

      const restoreBackup = useCallback(
        async mode => {
          if (restoreDraft === null) return
          setBusy('restore')
          try {
            const response = await fetch(`${RESTORE_PATH}?mode=${mode === 'merge' ? 'merge' : 'replace'}`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: restoreDraft.text,
            })
            const data = await response.json().catch(() => null)
            if (data === null || data.ok !== true) {
              throw new Error(data?.message ?? '还原失败')
            }
            absorb(data)
            setRestoreDraft(null)
            const counts = data.imported ?? {}
            flash(
              mode === 'merge'
                ? `合并进来了：${counts.folders ?? 0} 个标题 / ${counts.ideas ?? 0} 张便签`
                : `按备份还原好了：${counts.folders ?? 0} 个标题 / ${counts.ideas ?? 0} 张便签`,
            )
          } catch (err) {
            setError(err?.message ?? '还原失败')
          } finally {
            setBusy('')
          }
        },
        [absorb, flash, restoreDraft],
      )

      const groupFolders = useCallback(
        async (folderIds, group) => {
          try {
            const data = await call('group-folders', { folderIds, group })
            absorb(data)
            setPicking(null)
            setGroupDraft('')
            flash(`已经把 ${folderIds.length} 个标题归到「${group}」`)
          } catch (err) {
            setError(err?.message ?? '归组失败')
          }
        },
        [absorb, flash],
      )

      const togglePick = useCallback(id => {
        setPicking(current => {
          if (current === null) return current
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }, [])

      /* ---- steps 2–3: 创建便签并写进去 ---- */
      const createIdea = useCallback(async () => {
        let target = folderId ?? model.folders[0]?.id
        if (target === undefined) {
          try {
            const data = await call('create-folder', { name: '未分类' })
            absorb(data)
            target = data.folder?.id
            setFolderId(target)
          } catch (err) {
            setError(err?.message ?? '创建文件夹失败')
            return
          }
        }
        try {
          const data = await call('create-idea', { folderId: target, title: '', noteText: '' })
          absorb(data)
          load(data.idea)
          flash('便签贴好了，把想思考的事情写进去吧')
        } catch (err) {
          setError(err?.message ?? '新建便签失败')
        }
      }, [absorb, flash, folderId, load, model.folders])

      /* ---- step 4: open a note (= read it: right away in auto, on 思考 in manual) ---- */
      const openNote = useCallback(
        ideaId => {
          const idea = modelRef.current.ideas.find(candidate => candidate.id === ideaId) ?? null
          load(idea)
          if (idea === null || idea.scope === 'private') return
          lastEditAt.current = 0
          if (settingsRef.current.mode === 'auto') void runPass(ideaId, { automatic: true })
          else scheduleRead(ideaId)
        },
        [load, runPass, scheduleRead],
      )

      /** 选择文件夹 / 黑盒之后不该再挂着上一张便签的倒计时。 */
      const chooseFolder = useCallback(
        id => {
          setFolderId(id)
          cancelRead()
        },
        [cancelRead],
      )

      /**
       * 思考方式写进 settings.json（宿主那份是唯一真相；配置项只是默认值）。
       * 自动模式下改了停笔/闸门时间，对当前这张便签立刻按新数字重新倒数，
       * 不必再打字一次；手动模式则把倒计时撤掉。
       */
      const saveSettings = useCallback(
        async patch => {
          try {
            const data = await call('update-settings', { settings: patch })
            absorb(data)
            flash(
              data.settings?.mode === 'manual'
                ? '改成手动思考了：写好后点「思考」我才读'
                : `自动思考：停笔 ${Math.round((data.settings?.quietMs ?? settings.quietMs) / 100) / 10} 秒我就读一遍`,
            )
            if (settingsRef.current.mode === 'auto' && selectedRef.current !== null) scheduleRead(selectedRef.current, { restart: true })
            else cancelRead()
          } catch (err) {
            setError(err?.message ?? '思考方式没保存成功')
          }
        },
        [absorb, cancelRead, flash, scheduleRead, settings.quietMs],
      )

      /* ---- 思考方式：自动 / 手动，停笔与闸门时间都归用户 ---- */
      const setMode = useCallback(mode => void saveSettings({ mode }), [saveSettings])
      const setQuiet = useCallback(
        milliseconds => {
          const quietMs = Math.min(QUIET_MAX_MS, Math.max(QUIET_MIN_MS, Math.round(Number(milliseconds) || DEFAULT_SETTINGS.quietMs)))
          if (quietMs === settings.quietMs) return
          // 闸门永远短于停笔时间，否则停笔条件自己就不可能成立。
          void saveSettings({ quietMs, guardMs: Math.min(settings.guardMs, Math.max(0, quietMs - 200)) })
        },
        [saveSettings, settings.guardMs, settings.quietMs],
      )
      const setGuard = useCallback(
        milliseconds => {
          const guardMs = Math.min(settings.quietMs - 200, Math.max(0, Math.round(Number(milliseconds) || 0)))
          if (guardMs === settings.guardMs) return
          void saveSettings({ guardMs })
        },
        [saveSettings, settings.guardMs, settings.quietMs],
      )
      const guardStep = useCallback(
        direction => {
          const now = settings.guardMs
          const next =
            direction > 0
              ? GUARD_STEPS.find(step => step > now)
              : [...GUARD_STEPS].reverse().find(step => step < now)
          setGuard(next ?? now)
        },
        [setGuard, settings.guardMs],
      )

      /** Clicking a sealed entry opens its placeholder (not a 掀盖). */
      const openSealed = useCallback(
        ideaId => {
          const idea = modelRef.current.ideas.find(candidate => candidate.id === ideaId) ?? null
          if (idea === null) return
          if (idea.exists === false) {
            flash('这条已经删了，只剩一个空位。')
            return
          }
          load(idea)
        },
        [flash, load],
      )

      /* ---- steps 5–7: 留下 / 不留 ---- */
      const vote = useCallback(
        async (decision, retried = false) => {
          if (selectedIdea === null) return
          await saveDraft({ silent: true })
          setBusy(decision)
          try {
            const data = await call('vote', { ideaId: selectedIdea.id, decision })
            absorb(data)
            const next = data.idea
            if (decision === 'keep') {
              flash(data.message ?? '留下：已经写进抽屉')
              if (next !== undefined) load(next)
            } else {
              // 7. 不留：提醒主人不要看 —— 卡片封存，正文在磁盘上也被清空。
              flash(data.message ?? '收起：已经放进黑盒，主人不要看')
              load(undefined)
            }
          } catch (err) {
            // Voting *after* reading is the whole point; if the save step that
            // precedes it raced another write, the decision must still land.
            if (err?.code === 'stale-rev' && !retried) {
              await saveDraft({ silent: true })
              return vote(decision, true)
            }
            setError(`${err?.message ?? '操作失败'}${err?.code ? `（${err.code}）` : ''}`)
          } finally {
            setBusy('')
          }
        },
        [absorb, flash, load, saveDraft, selectedIdea],
      )

      /** 掀盖: the only way a sealed note shows its text again. */
      const reveal = useCallback(
        async ideaId => {
          try {
            const data = await call('reveal', { ideaId, revealed: true })
            absorb(data)
            load(data.idea)
            setRevealedText('掀盖了——看完可以把「留下 / 不留」重新选一次')
            flash('掀盖了')
          } catch (err) {
            setError(err?.message ?? '掀盖失败')
          }
        },
        [absorb, flash, load],
      )

      /* ---- step 8: 生成总结 ---- */
      const digest = useCallback(async () => {
        if (selectedIdea === null) return
        await saveDraft({ silent: true })
        setBusy('digest')
        setError(null)
        try {
          const data = await call('digest', { ideaId: selectedIdea.id })
          absorb(data)
          setDigestText(digestToMarkdown(data.summary) ?? data.markdown ?? null)
          flash('总结写好了，可以复制到下一次对话')
        } catch (err) {
          setError(err?.message ?? '生成总结失败')
        } finally {
          setBusy('')
        }
      }, [absorb, flash, saveDraft, selectedIdea])

      /** Copy the digest: clipboard first, then a visible selection hint. */
      const copyDigest = useCallback(async () => {
        const text = digestText ?? (selectedIdea?.summary ? selectedIdea.summary.summary : null)
        if (text === null) return
        try {
          await navigator.clipboard.writeText(text)
          flash('已复制到剪贴板')
        } catch {
          flash('复制失败，请手动选中文本复制')
        }
      }, [digestText, flash, selectedIdea])

      /** 复制任意文本（正文等）。 */
      const copyText = useCallback(
        async text => {
          if (typeof text !== 'string' || text === '') {
            flash('这条便签还没有正文')
            return
          }
          try {
            await navigator.clipboard.writeText(text)
            flash('已复制到剪贴板')
          } catch {
            flash('复制失败，请手动选中文本复制')
          }
        },
        [flash],
      )

      /**
       * 选中的标题连同它的子标题一起显示：层级的用处就是「看这一支里的所有便签」，
       * 只显示直系便签会让父标题永远像是空的。
       */
      const folderScope = useMemo(() => {
        // 组筛选优先：点「只看本组」时，这一组的所有标题（含子树）都算在范围内。
        const roots = groupOnly !== null
          ? model.folders.filter(folder => (typeof folder.group === 'string' ? folder.group.trim() : '') === groupOnly).map(folder => folder.id)
          : folderId === null
            ? []
            : [folderId]
        if (roots.length === 0) return groupOnly !== null ? new Set() : null
        const children = new Map()
        for (const folder of model.folders) {
          const parent = folder.parentId ?? null
          if (parent === null) continue
          if (!children.has(parent)) children.set(parent, [])
          children.get(parent).push(folder.id)
        }
        const scope = new Set(roots)
        const queue = roots.slice()
        while (queue.length > 0) {
          const current = queue.shift()
          for (const child of children.get(current) ?? []) {
            if (scope.has(child)) continue
            scope.add(child)
            queue.push(child)
          }
        }
        return scope
      }, [folderId, groupOnly, model.folders])

      const visibleIdeas = openIdeas.filter(
        idea => folderScope === null || folderScope.has(idea.folderId),
      )


      /**
       * The chip bar groups by `folder.group`: a group is a fold, not a second
       * store — its member titles keep their own notes and ids.
       */
      const groupedFolders = useMemo(() => {
        const byPath = (left, right) => {
          const a = typeof left.path === 'string' && left.path !== '' ? left.path : left.name
          const b = typeof right.path === 'string' && right.path !== '' ? right.path : right.name
          return a.localeCompare(b, 'zh-Hans-CN')
        }
        const groups = new Map()
        const loose = []
        for (const folder of model.folders) {
          const name = typeof folder.group === 'string' ? folder.group.trim() : ''
          if (name === '') loose.push(folder)
          else {
            if (!groups.has(name)) groups.set(name, [])
            groups.get(name).push(folder)
          }
        }
        // 按 path 排序：同一支里的子标题必然紧跟父标题，缩进之后一眼就是一棵树。
        loose.sort(byPath)
        return {
          loose,
          groups: [...groups.entries()].map(([name, folders]) => ({
            name,
            folders: folders.slice().sort(byPath),
            count: folders.reduce((total, folder) => total + (typeof folder.count === 'number' ? folder.count : 0), 0),
          })),
        }
      }, [model.folders])

      /**
       * 「挪到」的目标清单：和标题栏同一份分组视图（未分组的先列，然后每个分组
       * 一段），空分组不列。便签上的入口直接吃这份数据，两边不会走样。
       */
      const moveGroups = useMemo(
        () =>
          [{ name: null, folders: groupedFolders.loose }]
            .concat(groupedFolders.groups)
            .filter(group => group.folders.length > 0),
        [groupedFolders],
      )

      /* ---------------------------------------------------------------- *
       * 左栏：标题树 —— 文件夹就是标题，可多层嵌套、可归组
       * ---------------------------------------------------------------- */

      const folderById = new Map(model.folders.map(folder => [folder.id, folder]))
      const byPath = (left, right) =>
        String(left.path ?? left.name).localeCompare(String(right.path ?? right.name), 'zh-Hans-CN')

      const currentFolder = folderId === null ? null : folderById.get(folderId) ?? null
      const crumbPath =
        groupOnly !== null
          ? `组：${groupOnly}`
          : currentFolder === null
            ? '全部'
            : String(currentFolder.path ?? currentFolder.name)

      const groupNameOf = folder => (typeof folder.group === 'string' ? folder.group.trim() : '')
      const looseFolders = model.folders
        .filter(folder => groupNameOf(folder) === '' && (groupOnly === null || groupOnly === ''))
        .slice()
        .sort(byPath)
      const groupNames =
        groupOnly !== null
          ? [groupOnly]
          : [...new Set(model.folders.map(groupNameOf).filter(name => name !== ''))]
      const groups = groupNames.map(name => {
        const members = model.folders.filter(folder => groupNameOf(folder) === name).slice().sort(byPath)
        return {
          name,
          members,
          count: members.reduce((total, folder) => total + (typeof folder.count === 'number' ? folder.count : 0), 0),
        }
      })

      const isThought = idea => idea.thought === true || (idea.tree !== null && idea.tree !== undefined)
      const statNotes = openIdeas.length
      const statThought = openIdeas.filter(isThought).length
      const statKept = openIdeas.filter(idea => idea.vote?.decision === 'keep').length
      const statUnread = Math.max(0, statNotes - statThought)
      const recentIdeas = openIdeas
        .slice()
        .sort((left, right) => String(right.updatedAt ?? right.createdAt ?? '').localeCompare(String(left.updatedAt ?? left.createdAt ?? '')))
        .slice(0, 3)

      const groupBadge = folder => {
        const group = groupNameOf(folder)
        if (group === '') return ''
        return groupOnly === null ? ` · ${group}` : ''
      }

      /* ---- 一行标题：常态 / 改名 / 删除确认 / 整理勾选 ---- */
      const folderRow = (folder, depth) => {
        const renaming = folderRename !== null && folderRename.id === folder.id
        const confirming = folderConfirm === folder.id
        const picked = picking !== null && picking.has(folder.id)
        const menuOpen = folderMenu === folder.id
        const active = folderId === folder.id && groupOnly === null
        const count = typeof folder.count === 'number' ? folder.count : 0
        const isSource = folderMove === folder.id
        const isTarget = folderMove !== null && folderMove !== folder.id
        const classes = ['iw-tree-row']
        if (depth > 0) classes.push('is-nested')
        if (active) classes.push('is-active')
        if (picked) classes.push('is-picked')
        if (isSource) classes.push('is-source')
        if (isTarget) classes.push('is-target')
        if (confirming) classes.push('is-danger')
        const hint =
          picking !== null
            ? '点一下勾选，等一下一起归组'
            : folderMove !== null
              ? isSource
                ? '这是要搬走的那个标题'
                : '点一下：把它放进这里'
              : `只看「${folder.path ?? folder.name}」里的便签`
        return h(
          'div',
          {
            key: folder.id,
            className: classes.join(' '),
            style: { '--iw-depth': depth },
            role: 'button',
            tabIndex: 0,
            title: `${folder.path ?? folder.name} · ${count} 张便签 · ${hint}`,
            onClick: () => {
              if (picking !== null) {
                togglePick(folder.id)
                return
              }
              if (folderMove !== null) {
                if (folderMove !== folder.id) void moveFolderTo(folderMove, folder.id)
                return
              }
              chooseFolder(folder.id)
            },
            onKeyDown: event => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              if (picking !== null) togglePick(folder.id)
              else chooseFolder(folder.id)
            },
          },
          h(
            'span',
            { className: 'iw-tree-lead', 'aria-hidden': 'true' },
            picking !== null ? (picked ? '✓' : '○') : folderMove !== null ? (isSource ? '↥' : isTarget ? '↳' : '·') : '▤',
          ),
          renaming
            ? h('input', {
                className: 'iw-tree-input',
                autoFocus: true,
                value: folderRename.draft,
                'aria-label': `把「${folder.name}」改名`,
                // 光标一进来就全选：改名是「换一个名字」，不是「在旧名字后面接着写」。
                onFocus: event => event.target.select(),
                onClick: event => event.stopPropagation(),
                onChange: event => setFolderRename({ id: folder.id, draft: event.target.value }),
                onKeyDown: event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void renameFolder(folder.id, folderRename.draft)
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setFolderRename(null)
                  }
                },
              })
            : h('span', { className: 'iw-tree-name' }, folder.name),
          renaming
            ? h(
                'span',
                { className: 'iw-tree-inline' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'iw-mini-btn is-primary',
                    onClick: event => {
                      event.stopPropagation()
                      void renameFolder(folder.id, folderRename.draft)
                    },
                  },
                  '改名',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'iw-mini-btn',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderRename(null)
                    },
                  },
                  '算了',
                ),
              )
            : null,
          confirming
            ? h(
                'span',
                { className: 'iw-tree-inline' },
                h('span', { className: 'iw-tree-confirm' }, count > 0 ? `删「${folder.name}」？${count} 张便签会挪到上层` : `删掉空标题「${folder.name}」？`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'iw-mini-btn is-danger',
                    onClick: event => {
                      event.stopPropagation()
                      void deleteFolder(folder)
                    },
                  },
                  '确定',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'iw-mini-btn',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderConfirm(null)
                    },
                  },
                  '算了',
                ),
              )
            : !renaming
              ? h(
                  'span',
                  { className: 'iw-tree-right' },
                  h('span', { className: 'iw-tree-count', title: `${count} 张便签` }, `${count}`),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: `iw-tree-more${menuOpen ? ' is-open' : ''}`,
                      'aria-haspopup': 'menu',
                      'aria-expanded': menuOpen,
                      'aria-label': `「${folder.name}」的更多操作`,
                      onClick: event => {
                        event.stopPropagation()
                        setFolderMenu(menuOpen ? null : folder.id)
                      },
                    },
                    '⋯',
                  ),
                )
              : null,
          menuOpen
            ? h(
                'div',
                { className: 'iw-menu iw-menu--row', role: 'menu' },
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'menuitem',
                    className: 'iw-menu-item',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderMenu(null)
                      setFolderRename({ id: folder.id, draft: folder.name })
                    },
                  },
                  '改名',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'menuitem',
                    className: 'iw-menu-item',
                    title: '挑一个目标标题，把这个挪进去',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderMenu(null)
                      setFolderMove(folder.id)
                    },
                  },
                  '移到…',
                ),
                depth > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        role: 'menuitem',
                        className: 'iw-menu-item',
                        onClick: event => {
                          event.stopPropagation()
                          setFolderMenu(null)
                          void moveFolderTo(folder.id, null)
                        },
                      },
                      '移到顶层',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'menuitem',
                    className: 'iw-menu-item',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderMenu(null)
                      setFolderParent({ id: folder.id, name: folder.name })
                      beginCreateFolder()
                    },
                  },
                  '新建子标题',
                ),
                h('div', { className: 'iw-menu-sep' }),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'menuitem',
                    className: 'iw-menu-item is-danger',
                    onClick: event => {
                      event.stopPropagation()
                      setFolderMenu(null)
                      setFolderConfirm(folder.id)
                    },
                  },
                  '删除标题',
                ),
              )
            : null,
        )
      }

      const groupRow = group => {
        const folded = foldedGroups[group.name] === true
        return h(
          'div',
          { key: `group:${group.name}`, className: 'iw-group-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'iw-group-caret',
              'aria-expanded': !folded,
              'aria-label': folded ? `展开「${group.name}」` : `收起「${group.name}」`,
              onClick: () => setFoldedGroups(current => ({ ...current, [group.name]: !folded })),
            },
            folded ? '▸' : '▾',
          ),
          h('span', { className: 'iw-group-name', title: `${group.name} · ${group.members.length} 个标题 · ${group.count} 张便签` }, group.name),
          h('span', { className: 'iw-group-count' }, `${group.members.length} 标题 · ${group.count} 便签`),
          h(
            'button',
            {
              type: 'button',
              className: `iw-group-only${groupOnly === group.name ? ' is-on' : ''}`,
              title: groupOnly === group.name ? '取消只看本组' : `只看「${group.name}」这一组`,
              onClick: () => {
                setGroupOnly(groupOnly === group.name ? null : group.name)
                setFolderId(null)
              },
            },
            groupOnly === group.name ? '看全部' : '只看',
          ),
        )
      }

      /* 便签墙空了：给两个主行动 + 最近三张，别让人对着白屏 */
      const emptyNotes = () =>
        h(
          'div',
          { className: 'iw-empty-pane' },
          h('p', { className: 'iw-empty-state' }, `${crumbPath} · 0 张便签`),
          h(
            'div',
            { className: 'iw-empty-actions' },
            h('button', { type: 'button', className: 'iw-btn iw-btn--primary', onClick: () => void createIdea() }, '＋ 写一条新便签'),
            h('button', { type: 'button', className: 'iw-btn', onClick: () => { setFolderParent(null); beginCreateFolder() } }, '新建标题'),
          ),
          recentIdeas.length > 0
            ? h(
                'div',
                { className: 'iw-empty-recent' },
                h('p', { className: 'iw-empty-label' }, '最近更新的便签'),
                recentIdeas.map(idea =>
                  h(
                    'button',
                    { key: idea.id, type: 'button', className: 'iw-empty-card', onClick: () => openNote(idea.id) },
                    h('span', { className: 'iw-empty-card-title' }, idea.title || '未命名灵感'),
                    h('span', { className: 'iw-empty-card-meta' }, `${ago(idea.updatedAt ?? idea.createdAt)} · ${isThought(idea) ? '已思考' : '未读'}`),
                  ),
                ),
              )
            : h('p', { className: 'iw-empty-hint' }, '墙上还空着。点「＋ 写一条新便签」，把第一个念头贴上去。'),
        )

      /* ---- 三层浮层：更多菜单 / 思考设置 / 备份记录 / 还原确认 / 不留确认 ---- */
      const moreMenu = !moreOpen
        ? null
        : h(
            'div',
            { className: 'iw-menu iw-menu--head', role: 'menu' },
            h('button', { type: 'button', role: 'menuitem', className: 'iw-menu-item', onClick: () => { setMoreOpen(false); void exportBackup() } }, '备份'),
            h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: 'iw-menu-item',
                onClick: () => {
                  setMoreOpen(false)
                  setShowBackups(true)
                  void refreshBackups()
                },
              },
              '备份记录',
              backups.length > 0 ? h('span', { className: 'iw-menu-tag' }, `${backups.length}`) : null,
            ),
            h('button', { type: 'button', role: 'menuitem', className: 'iw-menu-item is-danger', onClick: () => { setMoreOpen(false); restoreInput.current?.click() } }, '还原…'),
            h('div', { className: 'iw-menu-sep' }),
            h('button', { type: 'button', role: 'menuitem', className: 'iw-menu-item', onClick: () => { setMoreOpen(false); setSettingsOpen(true) } }, '思考设置…'),
            h('button', { type: 'button', role: 'menuitem', className: 'iw-menu-item', onClick: () => { setMoreOpen(false); setFolderParent(null); beginCreateFolder() } }, '新建标题'),
          )

      const secondsValue = Math.max(1, Math.round(settings.quietMs / 1000))
      const settingsDialog = !settingsOpen
        ? null
        : h(
            'div',
            {
              className: 'iw-layer',
              role: 'presentation',
              onMouseDown: event => {
                if (event.target === event.currentTarget) setSettingsOpen(false)
              },
            },
            h(
              'div',
              { className: 'iw-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '思考设置' },
              h(
                'div',
                { className: 'iw-dialog-head' },
                h('h3', { className: 'iw-dialog-title' }, '思考设置'),
                h('button', { type: 'button', className: 'iw-icon-btn', 'aria-label': '关闭', onClick: () => setSettingsOpen(false) }, '×'),
              ),
              h(
                'div',
                { className: 'iw-dialog-body' },
                h(
                  'div',
                  { className: 'iw-field' },
                  h('span', { className: 'iw-field-label' }, '思考方式'),
                  h(
                    'div',
                    { className: 'iw-seg', role: 'radiogroup', 'aria-label': '思考方式' },
                    [
                      ['auto', '自动'],
                      ['manual', '手动'],
                    ].map(([value, label]) =>
                      h(
                        'button',
                        {
                          key: value,
                          type: 'button',
                          role: 'radio',
                          'aria-checked': settings.mode === value,
                          className: `iw-seg-btn${settings.mode === value ? ' is-active' : ''}`,
                          onClick: () => setMode(value),
                        },
                        label,
                      ),
                    ),
                  ),
                  h(
                    'p',
                    { className: 'iw-field-note' },
                    settings.mode === 'auto' ? '停笔够久，我自己读一遍。' : settings.mode === 'manual' ? '只有你点「思考」，我才读。' : '还没选：选「自动」我停笔就自己读，选「手动」只等你点。',
                  ),
                ),
                h(
                  'div',
                  { className: 'iw-field' },
                  h('label', { className: 'iw-field-label', htmlFor: 'iw-quiet' }, '停笔多久算读完'),
                  h(
                    'div',
                    { className: 'iw-field-row' },
                    h('input', {
                      id: 'iw-quiet',
                      className: 'iw-num',
                      type: 'number',
                      min: 1,
                      max: 300,
                      step: 1,
                      value: secondsValue,
                      onChange: event => {
                        const seconds = Number(event.target.value)
                        if (!Number.isFinite(seconds)) return
                        setQuiet(Math.round(seconds * 1000))
                      },
                    }),
                    h('span', { className: 'iw-field-unit' }, '秒'),
                    h('span', { className: 'iw-field-sub' }, `（${settings.quietMs} 毫秒）`),
                  ),
                  h('p', { className: 'iw-field-note' }, '写完最后一个字之后，安静这么久，我就读一遍。'),
                ),
                h(
                  'div',
                  { className: 'iw-field' },
                  h('label', { className: 'iw-field-label', htmlFor: 'iw-guard' }, '打字闸门'),
                  h(
                    'select',
                    {
                      id: 'iw-guard',
                      className: 'iw-select',
                      value: String(settings.guardMs),
                      onChange: event => setGuard(Number(event.target.value)),
                    },
                    GUARD_STEPS.map(ms => h('option', { key: ms, value: String(ms) }, `${ms} 毫秒 · ${GUARD_HINT[ms] ?? '停顿标准'}`)),
                  ),
                  h('p', { className: 'iw-field-note' }, '比这更近的一次敲键，说明你还在写，我就不读。它必须短于停笔时间。'),
                ),
                h(
                  'div',
                  { className: 'iw-field iw-field--readonly' },
                  h('span', { className: 'iw-field-label' }, '自动保存'),
                  h('span', { className: 'iw-field-sub' }, `每次停手 ${settings.autosaveMs} 毫秒后落盘（固定值）`),
                ),
              ),
              h(
                'div',
                { className: 'iw-dialog-foot' },
                h('span', { className: 'iw-hint' }, '已保存到 settings.json'),
                h('button', { type: 'button', className: 'iw-btn iw-btn--primary', onClick: () => setSettingsOpen(false) }, '好了'),
              ),
            ),
          )

      const backupCounts = (() => {
        if (restoreDraft === null) return { folders: 0, ideas: 0, sealed: 0 }
        try {
          const parsed = JSON.parse(restoreDraft.text)
          const incoming = Array.isArray(parsed.ideas) ? parsed.ideas : []
          return {
            folders: Array.isArray(parsed.folders) ? parsed.folders.length : 0,
            ideas: incoming.filter(idea => (idea?.scope ?? 'drawer') !== 'private').length,
            sealed: incoming.filter(idea => (idea?.scope ?? 'drawer') === 'private').length,
          }
        } catch {
          return { folders: restoreDraft.folders ?? 0, ideas: restoreDraft.ideas ?? 0, sealed: 0 }
        }
      })()

      const restoreDialog =
        restoreDraft === null
          ? null
          : h(
              'div',
              {
                className: 'iw-layer',
                role: 'presentation',
                onMouseDown: event => {
                  if (event.target === event.currentTarget && busy !== 'restore') setRestoreDraft(null)
                },
              },
              h(
                'div',
                { className: 'iw-dialog iw-dialog--restore', role: 'dialog', 'aria-modal': 'true', 'aria-label': '还原备份' },
                h(
                  'div',
                  { className: 'iw-dialog-head' },
                  h('h3', { className: 'iw-dialog-title' }, '还原这个备份'),
                  h(
                    'button',
                    { type: 'button', className: 'iw-icon-btn', 'aria-label': '关闭', onClick: () => setRestoreDraft(null) },
                    '×',
                  ),
                ),
                h(
                  'div',
                  { className: 'iw-dialog-body' },
                  h('p', { className: 'iw-dialog-file' }, restoreDraft.name),
                  h(
                    'div',
                    { className: 'iw-diff' },
                    h('div', { className: 'iw-diff-row' }, h('span', { className: 'iw-diff-label' }, '当前'), h('span', null, `${model.folders.length} 个标题 · ${statNotes} 张便签 · ${sealedIdeas.length} 条封存`)),
                    h('div', { className: 'iw-diff-row' }, h('span', { className: 'iw-diff-label' }, '备份里'), h('span', null, `${backupCounts.folders} 个标题 · ${backupCounts.ideas} 张便签${backupCounts.sealed > 0 ? ` · ${backupCounts.sealed} 条封存` : ''}`)),
                    h('div', { className: 'iw-diff-row is-warn' }, h('span', { className: 'iw-diff-label' }, '整盘还原'), h('span', null, '现有的标题与便签会被替换成备份里的内容')),
                  ),
                  h('p', { className: 'iw-hint' }, '整盘还原之前，我先把当前数据备份到 backups/，文件名会写在结果里。'),
                  h('p', { className: 'iw-hint' }, '只想把备份里的便签加进来、不删现有内容，就选「只合并」。'),
                  error !== null ? h('div', { className: 'iw-error' }, error) : null,
                ),
                h(
                  'div',
                  { className: 'iw-dialog-foot' },
                  h('button', { type: 'button', className: 'iw-btn', disabled: busy === 'restore', onClick: () => setRestoreDraft(null) }, '取消'),
                  h('button', { type: 'button', className: 'iw-btn', disabled: busy === 'restore', onClick: () => void restoreBackup('merge') }, '只合并'),
                  h(
                    'button',
                    { type: 'button', className: 'iw-btn iw-btn--danger', disabled: busy === 'restore', onClick: () => void restoreBackup('replace') },
                    busy === 'restore' ? '正在还原…' : '整盘还原（替换现有）',
                  ),
                ),
              ),
            )

      const discardDialog = !discardConfirm
        ? null
        : h(
            'div',
            {
              className: 'iw-layer',
              role: 'presentation',
              onMouseDown: event => {
                if (event.target === event.currentTarget) setDiscardConfirm(false)
              },
            },
            h(
              'div',
              { className: 'iw-dialog iw-dialog--small', role: 'dialog', 'aria-modal': 'true', 'aria-label': '确认不留' },
              h('div', { className: 'iw-dialog-head' }, h('h3', { className: 'iw-dialog-title' }, '不留这条？')),
              h(
                'div',
                { className: 'iw-dialog-body' },
                h('p', { className: 'iw-hint' }, '正文会被搬进黑盒，墙上只留一个「已经没了」的空位。想看回来，还能掀盖。'),
              ),
              h(
                'div',
                { className: 'iw-dialog-foot' },
                h('button', { type: 'button', className: 'iw-btn', onClick: () => setDiscardConfirm(false) }, '还是留着'),
                h('button', { type: 'button', className: 'iw-btn iw-btn--danger', onClick: () => { setDiscardConfirm(false); void vote('discard') } }, '不留，搬进黑盒'),
              ),
            ),
          )

      const backupsPopover = !showBackups
        ? null
        : h(
            'div',
            { className: 'iw-pop iw-pop--backups', role: 'dialog', 'aria-label': '备份记录' },
            h(
              'div',
              { className: 'iw-pop-head' },
              h('span', { className: 'iw-pop-title' }, `备份记录 · ${backups.length}`),
              h('button', { type: 'button', className: 'iw-icon-btn', 'aria-label': '关闭备份记录', onClick: () => setShowBackups(false) }, '×'),
            ),
            h('p', { className: 'iw-pop-note' }, `都存在 ${model.backupsRoot ?? 'backups/'} 里，导出的文件可以随便拷贝到别处长期保存。`),
            backups.length === 0
              ? h('p', { className: 'iw-hint' }, '还没有备份。点「备份」就会生成一份。')
              : h(
                  'div',
                  { className: 'iw-backup-list' },
                  backups.slice(0, 20).map(item =>
                    h(
                      'div',
                      { key: item.name, className: 'iw-backup-item' },
                      h(
                        'div',
                        { className: 'iw-backup-main' },
                        h('span', { className: 'iw-backup-name', title: item.name }, item.name),
                        h(
                          'span',
                          { className: 'iw-backup-meta' },
                          `${localTime(item.at)} · ${formatSize(item.bytes)} · ${item.folders} 标题 · ${item.ideas} 便签${item.sealed > 0 ? ` · 含 ${item.sealed} 条封存` : ''}`,
                        ),
                      ),
                      h(
                        'div',
                        { className: 'iw-backup-actions' },
                        h('button', { type: 'button', className: 'iw-mini-btn', onClick: () => void pickServerBackup(item.name) }, '还原'),
                        h(
                          'a',
                          { className: 'iw-mini-btn', href: `${BACKUP_PATH}?file=${encodeURIComponent(item.name)}`, download: item.name },
                          '下载',
                        ),
                      ),
                    ),
                  ),
                  backups.length > 20 ? h('p', { className: 'iw-hint' }, '仅显示最近 20 条，更早的请到 backups/ 目录里看。') : null,
                ),
          )

      /* ---------------------------------------------------------------- *
       * 面板
       * ---------------------------------------------------------------- */
      return h(
        'div',
        { className: 'iw-root' },
        h('style', null, CSS),

        /* ---------------- A 标题区 ---------------- */
        h(
          'header',
          { className: 'iw-head' },
          h('div', { className: 'iw-head-title' }, h('span', { className: 'iw-logo' }, h(IdeaWallIcon, { size: 18 })), h('span', null, '灵感墙')),
          h(
            'div',
            { className: 'iw-stats' },
            h('span', { className: 'iw-stat', title: '抽屉里的便签，不含黑盒' }, h('b', null, statNotes), ' 便签'),
            h('span', { className: 'iw-stat', title: '已经长出思考图的便签' }, h('b', null, statThought), ' 已思考'),
            h('span', { className: 'iw-stat', title: '点了「留下」的便签' }, h('b', null, statKept), ' 留下'),
            h('span', { className: 'iw-stat is-weak', title: '还没读过的便签' }, h('b', null, statUnread), ' 未读'),
          ),
          h(
            'div',
            { className: 'iw-head-actions' },
            h('button', { type: 'button', className: 'iw-btn iw-btn--primary', onClick: () => void createIdea(), title: '第 2 步：新建便签，直接开始写' }, '＋ 便签'),
            h(
              'div',
              { className: 'iw-more' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'iw-btn iw-btn--icon',
                  'aria-haspopup': 'menu',
                  'aria-expanded': moreOpen,
                  title: '更多：备份、还原、思考设置、新建标题',
                  onClick: () => setMoreOpen(open => !open),
                },
                '⋯',
              ),
              moreMenu,
            ),
          ),
        ),

        /* ---------------- B 工具条 ---------------- */
        h(
          'div',
          { className: 'iw-toolbar' },
          h(
            'div',
            { className: 'iw-seg iw-seg--bar', role: 'radiogroup', 'aria-label': '思考方式' },
            [
              ['auto', '自动', '停笔够久就自己读一遍'],
              ['manual', '手动', '只有你点「思考」时才读'],
            ].map(([value, label, hint]) =>
              h(
                'button',
                {
                  key: value,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': settings.mode === value,
                  className: `iw-seg-btn${settings.mode === value ? ' is-active' : ''}`,
                  title: hint,
                  onClick: () => setMode(value),
                },
                label,
              ),
            ),
            settings.mode === 'unknown' ? h('span', { className: 'iw-seg-btn is-unset' }, '未设置') : null,
          ),
          h('span', { className: 'iw-crumb', title: '当前筛选' }, crumbPath),
          h(
            'button',
            { type: 'button', className: 'iw-gear', onClick: () => setSettingsOpen(true), title: '思考设置：停笔多久算读完、打字闸门' },
            `⚙ ${secondsValue} 秒 / 闸门 ${settings.guardMs} ms`,
          ),
        ),

        error !== null ? h('div', { className: 'iw-error iw-error--bar' }, error) : null,
        notice !== null ? h('div', { className: 'iw-notice iw-notice--bar' }, notice) : null,
        thinking && selectedIdea !== null ? h('div', { className: 'iw-progress' }, h('span', { className: 'iw-progress-dot' }), `正在读「${selectedIdea.title || '未命名灵感'}」…`) : null,

        /* ---------------- C 工作区：标题树 / 便签墙 / 阅读器 ---------------- */
        h(
          'div',
          {
            className: `iw-body${dragging !== '' ? ' is-dragging' : ''}`,
            ref: bodyRef,
          },
          /* 标题栏收起后的窄条：点一下恢复（宽度 22px，见 .iw-rail） */
          h(
            'div',
            {
              className: 'iw-railbar',
              role: 'button',
              tabIndex: 0,
              title: '展开标题栏',
              'aria-label': '展开标题栏',
              onClick: () => commitLayout({ treeHidden: false }),
              onKeyDown: event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  commitLayout({ treeHidden: false })
                }
              },
            },
            h('span', { className: 'iw-railbar-icon', 'aria-hidden': 'true' }, '▸'),
            h('span', { className: 'iw-railbar-text' }, '标题'),
          ),
          h(
            'section',
            { className: 'iw-tree-col' },
            h(
              'div',
              { className: 'iw-tree-head' },
              h(
                'button',
                {
                  type: 'button',
                  className: `iw-group-only${folderScope === null && groupOnly === null ? ' is-on' : ''}`,
                  title: '全部标题里的便签',
                  onClick: () => {
                    setGroupOnly(null)
                    chooseFolder(null)
                  },
                },
                '全部',
              ),
              h('span', { className: 'iw-tree-spacer' }),
              h(
                'button',
                { type: 'button', className: 'iw-mini-btn', title: '第 1 步：新建一个标题（可以选中某个标题再建，就是它的子标题）', onClick: () => { setFolderParent(null); beginCreateFolder() } },
                '＋ 标题',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `iw-mini-btn${picking !== null ? ' is-primary' : ''}`,
                  title: '整理分组：勾几个标题，归到同一组',
                  onClick: () => {
                    setPicking(picking === null ? new Set() : null)
                    setGroupDraft('')
                  },
                },
                picking !== null ? '取消整理' : '整理分组',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'iw-icon-btn iw-tree-hide',
                  title: '收起标题栏（右边阅读器会占满腾出来的地方）',
                  'aria-label': '收起标题栏',
                  onClick: () => commitLayout({ treeHidden: true }),
                },
                '◂',
              ),
            ),
            folderDraft !== null
              ? h(
                  'form',
                  {
                    className: 'iw-folder-new',
                    onSubmit: event => {
                      event.preventDefault()
                      void createFolder(folderDraft, folderParent?.id ?? null)
                    },
                  },
                  folderParent !== null ? h('span', { className: 'iw-folder-parent' }, `放进「${folderParent.name}」` ) : null,
                  h('input', {
                    className: 'iw-folder-input',
                    autoFocus: true,
                    value: folderDraft,
                    placeholder: folderParent === null ? '标题名，比如「产品」「写作」' : `「${folderParent.name}」下面叫什么`,
                    'aria-label': '新标题的名字',
                    onChange: event => setFolderDraft(event.target.value),
                    onKeyDown: event => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelCreateFolder()
                      }
                    },
                  }),
                  h('button', { type: 'submit', className: 'iw-btn iw-btn--primary iw-btn--mini' }, '建好'),
                  h('button', { type: 'button', className: 'iw-btn iw-btn--mini', onClick: cancelCreateFolder }, '算了'),
                )
              : null,
            picking !== null
              ? h(
                  'div',
                  { className: 'iw-pick' },
                  h('span', { className: 'iw-pick-hint' }, `勾好要归组的标题（已选 ${picking.size} 个）`),
                  h('input', {
                    className: 'iw-folder-input',
                    value: groupDraft,
                    placeholder: '组名，比如「工作」「读书」',
                    'aria-label': '组名',
                    onChange: event => setGroupDraft(event.target.value),
                    onKeyDown: event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void groupFolders([...picking], groupDraft)
                      }
                    },
                  }),
                  h('button', { type: 'button', className: 'iw-btn iw-btn--primary iw-btn--mini', disabled: picking.size === 0, onClick: () => void groupFolders([...picking], groupDraft) }, '归到这组'),
                  h('button', { type: 'button', className: 'iw-btn iw-btn--mini', onClick: () => { setPicking(null); setGroupDraft('') } }, '算了'),
                )
              : null,
            folderMove !== null
              ? h(
                  'div',
                  { className: 'iw-pick' },
                  h('span', { className: 'iw-pick-hint' }, `把「${(folderById.get(folderMove) ?? { name: '这个标题' }).name}」放进哪个标题？点左栏一行，或点「放到顶层」。`),
                  h('button', { type: 'button', className: 'iw-btn iw-btn--mini', onClick: () => void moveFolderTo(folderMove, null) }, '放到顶层'),
                  h('button', { type: 'button', className: 'iw-btn iw-btn--mini', onClick: () => setFolderMove(null) }, '算了'),
                )
              : null,
            h(
              'div',
              { className: 'iw-tree', role: 'tree', 'aria-label': '标题' },
              looseFolders.map(folder => folderRow(folder, typeof folder.depth === 'number' ? folder.depth : 0)),
              groups.map(group => [
                groupRow(group),
                foldedGroups[group.name] === true
                  ? null
                  : group.members.map(folder => folderRow(folder, typeof folder.depth === 'number' ? folder.depth : 0)),
              ]),
              model.folders.length === 0 ? h('p', { className: 'iw-tree-empty' }, '还没有标题。点「＋ 标题」建第一个。') : null,
            ),
            sealedIdeas.length > 0
              ? h(
                  'div',
                  {
                    className: `iw-split iw-split--h${dragging === 'box' ? ' is-dragging' : ''}`,
                    role: 'separator',
                    'aria-orientation': 'horizontal',
                    'aria-label': '拖动调整标题树和黑盒的高度；双击恢复默认',
                    title: '拖动调整标题树 / 黑盒高度；双击恢复默认',
                    onPointerDown: event => beginResize('box', event),
                    onDoubleClick: () => commitLayout({ ...DEFAULT_LAYOUT }),
                  },
                )
              : null,
            sealedIdeas.length > 0
              ? h(
                  'div',
                  { className: 'iw-blackbox' },
                  h(
                    'div',
                    { className: 'iw-blackbox-head' },
                    h('span', { className: 'iw-blackbox-title' }, `黑盒 · ${sealedIdeas.length} 张`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'iw-icon-btn iw-blackbox-hide',
                        title: layout.boxHidden === true ? '展开黑盒' : '收起黑盒（只留一条）',
                        'aria-label': layout.boxHidden === true ? '展开黑盒' : '收起黑盒',
                        onClick: () => commitLayout({ boxHidden: layout.boxHidden !== true }),
                      },
                      layout.boxHidden === true ? '▸' : '▾',
                    ),
                  ),
                  layout.boxHidden === true
                    ? null
                    : sealedIdeas.map(idea =>
                    h(
                      'div',
                      {
                        key: idea.id,
                        className: `iw-sealed${selected === idea.id ? ' is-active' : ''}`,
                        role: 'button',
                        tabIndex: 0,
                        onClick: () => openSealed(idea.id),
                        onKeyDown: event => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            openSealed(idea.id)
                          }
                        },
                      },
                      h(
                        'div',
                        { className: 'iw-sealed-main' },
                        h('span', { className: 'iw-sealed-title', title: idea.exists === false ? '这条已经删了' : idea.title }, idea.exists === false ? '（已经没了）' : idea.title),
                        idea.thought === true ? h('span', { className: 'iw-sealed-dot', title: '封存前思考过' }, '●') : null,
                      ),
                      h(
                        'div',
                        { className: 'iw-sealed-side' },
                        h('span', { className: 'iw-sealed-warn' }, '▓ 不要看 ▓'),
                        idea.exists === false
                          ? h('span', { className: 'iw-sealed-gone' }, '删不掉的是记忆')
                          : h(
                              'button',
                              {
                                type: 'button',
                                className: 'iw-mini-btn is-danger',
                                title: '掀盖：临时看一眼，可以再决定留不留',
                                onClick: event => {
                                  event.stopPropagation()
                                  void reveal(idea.id)
                                },
                              },
                              '掀盖',
                            ),
                      ),
                    ),
                  ),
                )
              : null,
          ),

          /* 标题树 / 便签墙 之间的竖直分隔线 */
          h('div', {
            className: `iw-split iw-split--v iw-split--tree${dragging === 'tree' ? ' is-dragging' : ''}`,
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': '拖动调整标题栏宽度；双击恢复默认',
            title: '拖动调整标题栏宽度；双击恢复默认',
            onPointerDown: event => beginResize('tree', event),
            onDoubleClick: () => commitLayout({ ...DEFAULT_LAYOUT }),
          }),

          /* 便签墙 */
          h(
            'section',
            { className: 'iw-wall' },
            h(
              'div',
              { className: 'iw-wall-head' },
              h('span', { className: 'iw-wall-title' }, crumbPath),
              h('span', { className: 'iw-wall-count' }, `${visibleIdeas.length} 张`),
            ),
            h(
              'div',
              { className: 'iw-notes' },
              visibleIdeas.map(idea =>
                h(StickyNote, {
                  key: idea.id,
                  idea,
                  active: selected === idea.id,
                  thinking: thinking && selected === idea.id,
                  onOpen: openNote,
                  moveGroups,
                  onMove: moveIdeaTo,
                }),
              ),
            ),
            visibleIdeas.length === 0 ? emptyNotes() : null,
          ),

          /* 便签墙 / 阅读器 之间的竖直分隔线 */
          h('div', {
            className: `iw-split iw-split--v iw-split--wall${dragging === 'wall' ? ' is-dragging' : ''}`,
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': '拖动调整便签墙宽度；双击恢复默认',
            title: '拖动调整便签墙宽度；双击恢复默认',
            onPointerDown: event => beginResize('wall', event),
            onDoubleClick: () => commitLayout({ ...DEFAULT_LAYOUT }),
          }),

          /* 阅读器 */
          h(
            'section',
            { className: 'iw-reader' },
            selectedIdea === null
              ? h(
                  'div',
                  { className: 'iw-placeholder' },
                  h('p', { className: 'iw-placeholder-title' }, '点一张便签，我会读一遍，然后把它摊成一张图。'),
                  h(
                    'div',
                    { className: 'iw-placeholder-actions' },
                    h('button', { type: 'button', className: 'iw-btn iw-btn--primary', onClick: () => void createIdea() }, '＋ 写一条新便签'),
                    h('button', { type: 'button', className: 'iw-btn', onClick: () => void exportBackup() }, '备份一下'),
                  ),
                  h('p', { className: 'iw-hint' }, '核心是结论，枝杈是可以继续追问的方向，细节点开才出现。'),
                )
              : h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'iw-reader-head' },
                    sealedView
                      ? h('h2', { className: 'iw-reader-title' }, '▓ 已封存 ▓')
                      : h('input', {
                          className: 'iw-title-input',
                          value: draftTitle,
                          placeholder: '便签标题',
                          onChange: event => onEdit('title', event.target.value),
                        }),
                    h(
                      'div',
                      { className: 'iw-reader-actions' },
                      !sealedView
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'iw-btn iw-btn--primary',
                              disabled: thinking,
                              title:
                                settings.mode === 'unknown'
                                  ? '先决定思考方式：自动或手动'
                                  : settings.mode === 'manual'
                                    ? '第 4 步：手动开始思考——先保存这段文字，再读一遍'
                                    : '现在就读一遍（不必等停笔时间）',
                              onClick: () => {
                                if (settings.mode === 'unknown') {
                                  flash('先选「自动」或「手动」。')
                                  setSettingsOpen(true)
                                  return
                                }
                                void runPass(selectedIdea.id, { automatic: false })
                              },
                            },
                            thinking ? '读着…' : '思考',
                          )
                        : null,
                      !sealedView
                        ? h(
                            'button',
                            { type: 'button', className: 'iw-btn iw-btn--keep', disabled: busy !== '' || thinking, onClick: () => vote('keep') },
                            busy === 'keep' ? '…' : '留下',
                          )
                        : null,
                      sealedView ? h('button', { type: 'button', className: 'iw-btn', onClick: () => reveal(selectedIdea.id) }, '掀盖看看') : null,
                      sealedView ? h('button', { type: 'button', className: 'iw-btn iw-btn--keep', onClick: () => vote('keep') }, '还是留下') : null,
                      h(
                        'div',
                        { className: 'iw-more' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'iw-btn iw-btn--icon',
                            'aria-haspopup': 'menu',
                            'aria-expanded': readerMenu,
                            'aria-label': '这张便签的更多操作',
                            onClick: () => setReaderMenu(open => !open),
                          },
                          '⋯',
                        ),
                        readerMenu
                          ? h(
                              'div',
                              { className: 'iw-menu iw-menu--head', role: 'menu' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  role: 'menuitem',
                                  className: 'iw-menu-item',
                                  disabled: thinking,
                                  onClick: () => {
                                    setReaderMenu(false)
                                    void runPass(selectedIdea.id, { force: true })
                                  },
                                },
                                '重新读一遍',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  role: 'menuitem',
                                  className: 'iw-menu-item',
                                  onClick: () => {
                                    setReaderMenu(false)
                                    void copyText(draftText)
                                  },
                                },
                                '复制正文',
                              ),
                              h('div', { className: 'iw-menu-sep' }),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  role: 'menuitem',
                                  className: 'iw-menu-item is-danger',
                                  onClick: () => {
                                    setReaderMenu(false)
                                    setDiscardConfirm(true)
                                  },
                                },
                                '不留…',
                              ),
                            )
                          : null,
                      ),
                    ),
                  ),
                  !sealedView && selectedIdea.tree !== null && selectedIdea.tree !== undefined
                    ? h(
                        'div',
                        { className: 'iw-digest' },
                        h(
                          'div',
                          { className: 'iw-digest-head' },
                          h('span', null, '定稿：写成一段可以接着聊的文字？'),
                          h(
                            'div',
                            { className: 'iw-reader-actions' },
                            h(
                              'button',
                              { type: 'button', className: 'iw-btn iw-btn--primary iw-btn--mini', disabled: busy !== '', onClick: digest },
                              busy === 'digest' ? '正在写…' : selectedIdea.summary ? '重新生成' : '生成总结',
                            ),
                            digestText !== null || selectedIdea.summary
                              ? h('button', { type: 'button', className: 'iw-btn iw-btn--mini', onClick: copyDigest }, '复制')
                              : null,
                          ),
                        ),
                        selectedIdea.summary !== null && selectedIdea.summary !== undefined
                          ? h(
                              'div',
                              { className: 'iw-digest-body' },
                              selectedIdea.summary.title
                                ? h('h4', { className: 'iw-digest-title' }, selectedIdea.summary.title)
                                : null,
                              selectedIdea.summary.summary
                                ? h('p', { className: 'iw-digest-lead' }, selectedIdea.summary.summary)
                                : null,
                              ...(Array.isArray(selectedIdea.summary.sections) ? selectedIdea.summary.sections : []).map(
                                (section, index) =>
                                  h(
                                    'div',
                                    { className: 'iw-digest-section', key: `digest-${index}` },
                                    section.heading ? h('h5', { className: 'iw-digest-heading' }, section.heading) : null,
                                    section.body ? h('p', null, section.body) : null,
                                  ),
                              ),
                            )
                          : digestText !== null
                            ? h('pre', { className: 'iw-digest-text' }, digestText)
                            : h('p', { className: 'iw-hint' }, '生成的总结会同时写进抽屉里的 note.md。'),
                      )
                    : null,
                  sealedView
                    ? h(
                        'div',
                        { className: 'iw-blackhole' },
                        h('p', null, '这条灵感被收进了黑盒。'),
                        h('p', { className: 'iw-hint' }, '主人不要看。掀盖之后可以重新决定留下还是不留。'),
                        revealedText !== '' ? h('p', { className: 'iw-hint' }, revealedText) : null,
                        // 掀盖之后就把正文摊开：只留一句提示等于没掀开。
                        selectedIdea.revealed === true && typeof selectedIdea.noteText === 'string' && selectedIdea.noteText !== ''
                          ? h('pre', { className: 'iw-revealed-body' }, selectedIdea.noteText)
                          : null,
                      )
                    : h('textarea', {
                        className: 'iw-editor',
                        value: draftText,
                        placeholder:
                          settings.mode === 'auto'
                            ? `把想思考的事情写在这里……停笔 ${secondsValue} 秒，我就读一遍。`
                            : settings.mode === 'manual'
                              ? '把想思考的事情写在这里……写好了点「思考」，我才读。'
                              : '把想思考的事情写在这里……（先选好思考方式）',
                        onChange: event => onEdit('text', event.target.value),
                      }),
                  !sealedView
                    ? h(
                        'div',
                        { className: 'iw-mapwrap' },
                        h(MindMap, {
                          tree: selectedIdea.tree ?? null,
                          thinking,
                          error: selectedIdea.tree ? null : error,
                          hint:
                            settings.mode === 'manual'
                              ? '写好了点上面的「思考」，我就读一遍。'
                              : `停笔 ${Math.round(settings.quietMs / 100) / 10} 秒、而且这 ${settings.guardMs} 毫秒里没再打字，我就读一遍。`,
                          onRetry: () => runPass(selectedIdea.id, { force: true }),
                        }),
                      )
                    : null,
                ),
          ),
        ),

        /* ---------------- D 底部状态条 ---------------- */
        h(
          'footer',
          { className: 'iw-status' },
          h('span', { className: 'iw-status-item' }, selectedIdea === null ? '没选中便签' : `${sealedView ? '▓ 已封存' : isThought(selectedIdea) ? '✓ 已思考' : '◌ 未读'} · 读过 ${selectedIdea.reads ?? 0} 次`),
          h('span', { className: 'iw-status-item' }, saveState === 'saving' ? '保存中…' : saveState === 'saved' ? '已保存' : '正文自动保存'),
          pendingRead !== null && settings.mode === 'auto'
            ? h('span', { className: 'iw-status-item iw-status-count' }, countdownLeft > 0 ? `还要 ${countdownLeft} 秒左右才会读…` : '马上就读…')
            : null,
          h('span', { className: 'iw-status-spacer' }),
          backups.length > 0 ? h('span', { className: 'iw-status-item', title: '最近一次自动备份的时间' }, `最近备份 ${localTime(backups[0].at)}`) : null,
          h('input', {
            ref: restoreInput,
            type: 'file',
            accept: '.json,application/json',
            className: 'iw-file',
            'aria-hidden': 'true',
            tabIndex: -1,
            onChange: event => {
              const file = event.target.files?.[0] ?? null
              event.target.value = ''
              if (file !== null) void pickRestoreFile(file)
            },
          }),
        ),

        settingsDialog,
        restoreDialog,
        discardDialog,
        backupsPopover,
      )
    }

    /* ---------------------------------------------------------------- *
     * Styles — colors follow the DSH theme; the paper palette is deliberate.
     * ---------------------------------------------------------------- */

    const CSS = `
.iw-root{--iw-line:var(--dsw-alias-border-weak,rgba(0,0,0,.08));--iw-line-strong:var(--dsw-alias-border,rgba(0,0,0,.14));
  --iw-accent:var(--dsw-alias-accent,#4f7cff);--iw-success:#1f9d55;--iw-danger:#c0392b;
  --iw-dim:var(--dsw-alias-text-weak,rgba(0,0,0,.55));--iw-faint:var(--dsw-alias-text-weak,rgba(0,0,0,.4));
  position:relative;display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;font-size:13px;color:inherit}
.iw-root *{box-sizing:border-box}

/* ---------- A 标题区 ---------- */
.iw-head{display:flex;align-items:center;gap:10px;height:44px;padding:0 12px;flex:none;border-bottom:1px solid var(--iw-line);background:var(--dsw-alias-bg-base,transparent)}
.iw-head-title{display:flex;align-items:center;gap:7px;font-weight:650;font-size:14px;flex:none}
.iw-logo{display:inline-flex;align-items:center;color:var(--iw-accent)}
.iw-stats{display:flex;align-items:center;gap:12px;flex:1;min-width:0;overflow:hidden;color:var(--iw-dim);font-size:12px;white-space:nowrap}
.iw-stat{display:inline-flex;align-items:baseline;gap:3px}
.iw-stat b{font-size:13px;font-weight:650;color:inherit;font-variant-numeric:tabular-nums}
.iw-stat.is-weak{color:var(--iw-faint)}
.iw-head-actions{display:flex;align-items:center;gap:6px;flex:none}
.iw-more{position:relative;display:inline-flex}

/* ---------- B 工具条 ---------- */
.iw-toolbar{display:flex;align-items:center;gap:10px;height:36px;padding:0 12px;flex:none;border-bottom:1px solid var(--iw-line);font-size:12px;color:var(--iw-dim)}
.iw-crumb{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--iw-dim)}
.iw-gear{height:26px;padding:0 8px;border:1px solid var(--iw-line-strong);border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:11px;cursor:pointer;font-variant-numeric:tabular-nums;flex:none}
.iw-gear:hover{border-color:var(--iw-accent);color:var(--iw-accent)}
.iw-error--bar,.iw-notice--bar{flex:none;padding:6px 12px;font-size:12px;border-bottom:1px solid var(--iw-line)}
.iw-error--bar{color:var(--iw-danger);background:rgba(192,57,43,.06)}
.iw-notice--bar{color:var(--iw-success);background:rgba(31,157,85,.07)}
.iw-progress{display:flex;align-items:center;gap:6px;flex:none;padding:5px 12px;font-size:12px;color:var(--iw-accent);border-bottom:1px solid var(--iw-line);background:rgba(79,124,255,.06)}
.iw-progress-dot{width:7px;height:7px;border-radius:50%;background:var(--iw-accent);animation:iw-blink 1.1s ease-in-out infinite}
@keyframes iw-blink{0%,100%{opacity:.35}50%{opacity:1}}

/* ---------- 分段控件（工具条 / 弹层共用） ---------- */
.iw-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;background:rgba(127,127,127,.1);flex:none}
.iw-seg-btn{height:22px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--iw-dim);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.iw-seg-btn:hover{color:inherit}
.iw-seg-btn.is-active{background:var(--dsw-alias-bg-base,#fff);color:inherit;font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.iw-seg-btn.is-unset{border:1px dashed var(--iw-line-strong);color:var(--iw-faint);cursor:default}

/* ---------- 按钮 ---------- */
.iw-btn{height:28px;padding:0 12px;border:1px solid var(--iw-line-strong);border-radius:7px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:4px}
.iw-btn:hover:not(:disabled){border-color:var(--iw-accent);color:var(--iw-accent)}
.iw-btn:disabled{opacity:.5;cursor:default}
.iw-btn--primary{border-color:transparent;background:var(--iw-accent);color:#fff}
.iw-btn--primary:hover:not(:disabled){color:#fff;filter:brightness(1.06)}
.iw-btn--keep{border-color:var(--iw-success);color:var(--iw-success)}
.iw-btn--danger{border-color:transparent;background:var(--iw-danger);color:#fff}
.iw-btn--danger:hover:not(:disabled){color:#fff;filter:brightness(1.06)}
.iw-btn--icon{width:28px;padding:0;font-size:15px;line-height:1}
.iw-btn--mini{height:22px;padding:0 8px;font-size:11px;border-radius:6px}
.iw-mini-btn{height:22px;padding:0 7px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--iw-dim);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;text-decoration:none;display:inline-flex;align-items:center}
.iw-mini-btn:hover:not(:disabled){color:var(--iw-accent);border-color:var(--iw-line-strong)}
.iw-mini-btn.is-primary{color:var(--iw-accent);border-color:var(--iw-accent)}
.iw-mini-btn.is-danger{color:var(--iw-danger);border-color:rgba(192,57,43,.4)}
.iw-icon-btn{width:24px;height:24px;border:0;border-radius:6px;background:transparent;color:var(--iw-dim);font-size:16px;line-height:1;cursor:pointer}
.iw-icon-btn:hover{background:rgba(127,127,127,.14);color:inherit}

/* ---------- 菜单 ---------- */
.iw-menu{display:flex;flex-direction:column;min-width:168px;padding:5px;border:1px solid var(--iw-line-strong);border-radius:10px;background:var(--dsw-alias-bg-base,#fff);box-shadow:0 10px 26px rgba(0,0,0,.14);z-index:30}
.iw-menu--head{position:absolute;top:32px;right:0}
.iw-menu--row{position:absolute;right:26px;top:24px;z-index:40}
.iw-menu-item{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}
.iw-menu-item:hover:not(:disabled){background:rgba(127,127,127,.12)}
.iw-menu-item:disabled{opacity:.45;cursor:default}
.iw-menu-item.is-danger{color:var(--iw-danger)}
.iw-menu-sep{height:1px;margin:4px 2px;background:var(--iw-line)}
.iw-menu-tag{margin-left:auto;padding:0 5px;border-radius:999px;background:rgba(127,127,127,.16);font-size:10px;font-variant-numeric:tabular-nums}

/* ---------- C 工作区：三栏 ---------- */
.iw-body{display:grid;grid-template-columns:var(--iw-tree-w,236px) var(--iw-splitter,6px) var(--iw-wall-w,420px) var(--iw-splitter,6px) minmax(320px,1fr);grid-template-rows:minmax(0,1fr);flex:1;min-height:0;overflow:hidden}
.iw-tree-col{grid-column:1;grid-row:1;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--iw-line);overflow:hidden}
.iw-wall{grid-column:3;grid-row:1;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--iw-line)}
.iw-reader{grid-column:5;grid-row:1;display:flex;flex-direction:column;min-height:0;overflow:auto;padding:10px 14px 18px;gap:9px}
/* 两条竖分隔线 + 左栏内部一条横分隔线 */
.iw-split{position:relative;background:transparent;touch-action:none}
.iw-split::after{content:'';position:absolute;background:transparent;transition:background .12s}
.iw-split:hover::after,.iw-split.is-dragging::after{background:var(--iw-accent)}
.iw-split--v{grid-row:1;width:6px;cursor:ew-resize}
.iw-split--v::after{inset:0 2px}
.iw-split--tree{grid-column:2}
.iw-split--wall{grid-column:4}
.iw-split--h{flex:none;height:6px;cursor:ns-resize}
.iw-split--h::after{inset:2px 0}
.iw-body.is-resizing,.iw-body.is-resizing *{user-select:none!important}
.iw-body.is-tree-hidden{grid-template-columns:22px var(--iw-splitter,6px) var(--iw-wall-w,420px) var(--iw-splitter,6px) minmax(320px,1fr)}
.iw-body.is-tree-hidden .iw-tree-col{display:none}
.iw-railbar{display:none}
.iw-body.is-tree-hidden .iw-railbar{grid-column:1;grid-row:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;border-right:1px solid var(--iw-line);background:rgba(127,127,127,.05);color:var(--iw-dim);cursor:pointer;font-size:11px;overflow:hidden}
.iw-body.is-tree-hidden .iw-railbar:hover{background:rgba(127,124,255,.10);color:var(--iw-accent)}
.iw-railbar-text{writing-mode:vertical-rl;letter-spacing:.18em}
.iw-railbar-icon{font-size:11px;line-height:1}
.iw-tree-head{display:flex;align-items:center;gap:4px;height:34px;padding:0 8px;flex:none;border-bottom:1px solid var(--iw-line)}
.iw-tree-spacer{flex:1}
.iw-group-only{height:22px;padding:0 8px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--iw-dim);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.iw-group-only:hover{border-color:var(--iw-line-strong);color:inherit}
.iw-group-only.is-on{background:var(--iw-accent);color:#fff;border-color:transparent}
.iw-tree{flex:1;min-height:0;overflow:auto;padding:6px 6px 10px}
.iw-tree-empty,.iw-tree-none{margin:10px 6px;color:var(--iw-faint);font-size:12px;line-height:1.6}

.iw-tree-row{position:relative;display:flex;align-items:center;gap:5px;min-height:28px;padding:2px 4px 2px calc(6px + var(--iw-depth,0) * 16px);border-radius:6px;cursor:pointer;font-size:12.5px;color:inherit;user-select:none}
.iw-tree-row:hover{background:rgba(127,127,127,.1)}
.iw-tree-row.is-active{background:rgba(79,124,255,.12);color:var(--iw-accent);font-weight:600}
.iw-tree-row.is-picked{background:rgba(79,124,255,.08)}
.iw-tree-row.is-source{outline:1px dashed var(--iw-danger);color:var(--iw-danger)}
.iw-tree-row.is-target:hover{background:rgba(79,124,255,.16)}
.iw-tree-row.is-danger{background:rgba(192,57,43,.08)}
.iw-tree-lead{width:12px;flex:none;text-align:center;font-size:10px;color:var(--iw-faint);font-variant-numeric:tabular-nums}
.iw-tree-row.is-active .iw-tree-lead{color:var(--iw-accent)}
.iw-tree-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-tree-input{flex:1;min-width:60px;height:22px;padding:0 5px;border:1px solid var(--iw-accent);border-radius:5px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:12px}
.iw-tree-inline{display:flex;align-items:center;gap:4px;flex:none;max-width:100%}
.iw-tree-confirm{font-size:11px;color:var(--iw-danger);max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-tree-right{display:flex;align-items:center;gap:2px;flex:none}
.iw-tree-count{min-width:16px;text-align:right;font-size:10.5px;color:var(--iw-faint);font-variant-numeric:tabular-nums}
.iw-tree-row.is-active .iw-tree-count{color:var(--iw-accent)}
.iw-tree-more{width:20px;height:20px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--iw-dim);font-size:13px;line-height:1;cursor:pointer;opacity:0;transition:opacity .12s}
.iw-tree-row:hover .iw-tree-more,.iw-tree-more.is-open{opacity:1}
.iw-tree-more:hover{background:rgba(127,127,127,.18)}

.iw-group-row{display:flex;align-items:center;gap:4px;min-height:26px;margin:4px 0 1px;padding:1px 4px;border-radius:6px;font-size:11.5px;color:var(--iw-dim)}
.iw-group-row:hover{background:rgba(127,127,127,.07)}
.iw-group-caret{width:24px;height:24px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--iw-dim);font-size:10px;cursor:pointer}
.iw-group-caret:hover{background:rgba(127,127,127,.16);color:inherit}
.iw-group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:inherit}
.iw-group-count{font-size:10.5px;color:var(--iw-faint);font-variant-numeric:tabular-nums;white-space:nowrap}
.iw-group-only{flex:none}

.iw-folder-new{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 8px;flex:none;border-bottom:1px solid var(--iw-line)}
.iw-folder-parent{font-size:11px;color:var(--iw-dim)}
.iw-folder-input{flex:1;min-width:80px;height:24px;padding:0 7px;border:1px solid var(--iw-accent);border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit;font-size:12px}
.iw-folder-input:focus{outline:2px solid rgba(79,124,255,.3);outline-offset:1px}
.iw-pick{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 8px;flex:none;border-bottom:1px solid var(--iw-line);background:rgba(79,124,255,.06)}
.iw-pick-hint{flex:1;min-width:120px;font-size:11px;color:var(--iw-dim);line-height:1.5}

.iw-blackbox{flex:none;height:var(--iw-box-h,132px);overflow:auto;border-top:1px solid var(--iw-line);padding:6px 8px 8px;background:rgba(0,0,0,.03)}
.iw-body.is-box-hidden .iw-blackbox{height:26px;overflow:hidden;padding-bottom:4px}
.iw-blackbox-head{display:flex;align-items:center;gap:4px;font-size:10.5px;letter-spacing:.06em;color:var(--iw-faint);margin-bottom:4px}
.iw-blackbox-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-blackbox-hide{width:18px;height:18px;font-size:11px;flex:none}
.iw-sealed{display:flex;flex-direction:column;align-items:stretch;gap:2px;padding:4px 5px;border-radius:6px;cursor:pointer;font-size:11.5px;color:var(--iw-dim)}
.iw-sealed-main{display:flex;align-items:center;gap:5px;min-width:0}
.iw-sealed-side{display:flex;align-items:center;justify-content:space-between;gap:6px}
.iw-sealed-dot{font-size:8px;color:var(--iw-accent);flex:none}
.iw-sealed-gone{font-size:9.5px;color:var(--iw-faint)}
.iw-sealed:hover{background:rgba(0,0,0,.06)}
.iw-sealed.is-active{background:rgba(0,0,0,.09);color:inherit}
.iw-sealed-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-sealed-warn{font-size:9.5px;color:var(--iw-faint);white-space:nowrap}

/* ---------- 便签墙 ---------- */
.iw-wall{display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--iw-line)}
.iw-wall-head{display:flex;align-items:center;gap:6px;height:34px;padding:0 10px;flex:none;border-bottom:1px solid var(--iw-line);font-size:12px}
.iw-wall-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.iw-wall-count{font-size:11px;color:var(--iw-faint);font-variant-numeric:tabular-nums}
.iw-notes{flex:1;min-height:0;overflow:auto;padding:10px;display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px;align-content:start}
.iw-note{position:relative;display:flex;flex-direction:column;gap:5px;min-height:96px;padding:9px 10px 8px;border-radius:3px 3px 4px 4px;border:1px solid rgba(0,0,0,.06);
  background:linear-gradient(168deg,#fffdf3 0%,#fdf6dd 100%);color:#3a3324;cursor:pointer;transform:rotate(var(--iw-tilt,0deg));
  box-shadow:0 1px 2px rgba(0,0,0,.07),0 6px 14px -8px rgba(0,0,0,.18);transition:transform .16s,box-shadow .16s}
.iw-note:nth-child(3n+2){background:linear-gradient(168deg,#f7fbfd 0%,#e9f2fb 100%);color:#22303c}
.iw-note:nth-child(3n+3){background:linear-gradient(168deg,#fbf8fd 0%,#f0e9fa 100%);color:#312a3c}
.iw-note:hover{transform:rotate(0deg) translateY(-1px);box-shadow:0 2px 4px rgba(0,0,0,.08),0 10px 20px -10px rgba(0,0,0,.24)}
.iw-note.is-active{outline:2px solid var(--iw-accent);outline-offset:1px;transform:rotate(0deg)}
.iw-note-head{display:flex;align-items:flex-start;gap:5px}
.iw-note-title{flex:1;min-width:0;font-size:12.5px;font-weight:650;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.iw-state{flex:none;font-size:9.5px;line-height:1.7;padding:0 4px;border-radius:999px;white-space:nowrap;border:1px solid currentColor;opacity:.85}
.iw-state--unread{color:#8a7a4a}
.iw-state--thought{color:#1f7a4d}
.iw-state--kept{color:#2c6fbb}
.iw-state--sealed{color:#6b6b6b;border-style:dashed}
.iw-note-body{font-size:11px;line-height:1.55;color:inherit;opacity:.82;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.iw-note-core{font-size:10.5px;line-height:1.45;font-style:italic;opacity:.85;padding:1px 6px;border-left:2px solid rgba(31,157,85,.5);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.iw-note-foot{display:flex;align-items:center;gap:4px;font-size:9.5px;color:inherit;opacity:.55}
.iw-note-blank{font-size:11px;opacity:.55}
.iw-note.is-thinking .iw-note-head::after{content:'';width:10px;height:10px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:iw-spin .8s linear infinite;opacity:.5}
@keyframes iw-spin{to{transform:rotate(360deg)}}
.iw-note-menu{position:absolute;right:6px;bottom:6px}
.iw-note-more{width:20px;height:20px;padding:0;border:0;border-radius:4px;background:rgba(255,255,255,.5);color:inherit;font-size:13px;line-height:1;cursor:pointer;opacity:0;transition:opacity .12s}
.iw-note:hover .iw-note-more,.iw-note-more.is-open{opacity:.75}
.iw-note-more:hover{opacity:1;background:rgba(255,255,255,.9)}
.iw-move-menu{position:absolute;right:0;bottom:24px;z-index:25}

/* ---------- 空态 ---------- */
.iw-empty-pane{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;height:100%;padding:24px 16px;text-align:center}
.iw-empty-state{margin:0;font-size:12px;color:var(--iw-faint)}
.iw-empty-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
.iw-empty-recent{display:flex;flex-direction:column;gap:5px;width:100%;max-width:320px;margin-top:6px}
.iw-empty-label{margin:0;font-size:10.5px;color:var(--iw-faint);text-align:left}
.iw-empty-card{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border:1px solid var(--iw-line);border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.iw-empty-card:hover{border-color:var(--iw-accent)}
.iw-empty-card-title{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-empty-card-meta{font-size:10.5px;color:var(--iw-faint)}
.iw-empty-hint{margin:0;font-size:11.5px;color:var(--iw-faint);line-height:1.6}

/* ---------- 阅读器 ---------- */
.iw-reader{display:flex;flex-direction:column;min-height:0;overflow:auto;padding:10px 14px 18px;gap:9px}
.iw-placeholder{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;height:100%;text-align:center;color:var(--iw-faint)}
.iw-placeholder-title{margin:0;font-size:13px;line-height:1.6;color:var(--iw-dim)}
.iw-placeholder-actions{display:flex;gap:8px}
.iw-reader-head{display:flex;align-items:center;gap:8px;flex:none}
.iw-reader-title{margin:0;font-size:15px}
.iw-title-input{flex:1;min-width:0;height:30px;padding:0 4px;border:0;border-bottom:1px dashed var(--iw-line-strong);background:transparent;color:inherit;font:inherit;font-size:15px;font-weight:650}
.iw-title-input:focus{outline:none;border-bottom-color:var(--iw-accent)}
.iw-reader-actions{display:flex;align-items:center;gap:6px;flex:none}
.iw-editor{flex:none;width:100%;min-width:0;max-width:100%;min-height:150px;resize:vertical;padding:9px 10px;border:1px solid var(--iw-line-strong);border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.7}
.iw-editor:focus{outline:2px solid rgba(79,124,255,.28);outline-offset:1px;border-color:var(--iw-accent)}
.iw-mapwrap{margin-top:2px}
.iw-digest{flex:none;padding:8px 10px;border:1px dashed var(--iw-line-strong);border-radius:8px;display:flex;flex-direction:column;gap:6px}
.iw-digest-head{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--iw-dim)}
.iw-digest-head>span:first-child{flex:1;min-width:0}
.iw-digest-text{margin:0;padding:8px;border-radius:6px;background:rgba(127,127,127,.08);font-size:12px;line-height:1.7;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto}
.iw-digest-body{max-height:260px;overflow:auto;padding:2px 2px 6px;font-size:12.5px;line-height:1.75}
.iw-digest-title{margin:0 0 6px;font-size:13.5px;font-weight:600}
.iw-digest-lead{margin:0 0 8px;color:var(--iw-dim)}
.iw-digest-section{margin-top:8px}
.iw-digest-heading{margin:0 0 3px;font-size:12px;font-weight:600;color:var(--iw-dim);letter-spacing:.02em}
.iw-digest-section>p{margin:0}
.iw-hint{margin:0;font-size:11.5px;color:var(--iw-faint);line-height:1.6}
.iw-error{margin:0;font-size:12px;color:var(--iw-danger)}
.iw-blackhole{padding:14px;border-radius:10px;background:repeating-linear-gradient(135deg,rgba(0,0,0,.06) 0 8px,rgba(0,0,0,.02) 8px 16px);color:var(--iw-dim)}
.iw-blackhole p{margin:0 0 6px}
.iw-revealed-body{margin:8px 0 0;padding:10px;border-radius:8px;background:rgba(127,127,127,.12);color:var(--dsw-alias-label-primary,#1c2530);font:inherit;font-size:13px;line-height:1.7;white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto}

/* ---------- 思维导图 ---------- */
.iw-map{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);gap:10px;align-items:center;position:relative;padding:8px 0}
.iw-rail{display:flex;flex-direction:column;gap:8px;min-width:0}
.iw-rail--left{align-items:flex-end}
.iw-rail--right{align-items:flex-start}
.iw-core{display:flex;flex-direction:column;gap:3px;padding:11px 13px;border-radius:14px;background:radial-gradient(120% 120% at 30% 20%,#5a86ff 0%,#3a63d8 100%);color:#fff;box-shadow:0 6px 18px -8px rgba(58,99,216,.7);max-width:280px}
.iw-core-label{font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;opacity:.72}
.iw-core-text{font-size:13px;font-weight:650;line-height:1.5}
.iw-core-meta{font-size:10px;opacity:.72}
.iw-core--pulse{animation:iw-pulse 1.4s ease-in-out infinite}
@keyframes iw-pulse{0%,100%{box-shadow:0 6px 18px -8px rgba(58,99,216,.7)}50%{box-shadow:0 6px 26px -6px rgba(58,99,216,.95)}}
.iw-core--empty{background:rgba(127,127,127,.14);color:var(--iw-dim);box-shadow:none}
.iw-branch{border:1px solid var(--iw-line-strong);border-radius:10px;background:var(--dsw-alias-bg-base,transparent);max-width:100%;overflow:hidden}
.iw-branch.is-open{border-color:var(--iw-accent)}
.iw-branch-head{display:flex;align-items:center;gap:5px;width:100%;padding:7px 9px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}
.iw-branch-title{flex:1;min-width:0}
.iw-branch-badge{font-size:9.5px;color:var(--iw-faint);white-space:nowrap}
.iw-details{margin:0;padding:0 9px 8px 26px;display:flex;flex-direction:column;gap:4px;font-size:11.5px;line-height:1.6;color:var(--iw-dim)}
.iw-edges{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible}
.iw-edge{fill:none;stroke:rgba(79,124,255,.32);stroke-width:1.4;stroke-dasharray:4 4}
.iw-map--empty,.iw-map--error{display:block;text-align:center;padding:26px 12px;color:var(--iw-faint)}
.iw-map--empty p,.iw-map--error p{margin:0 0 8px;font-size:12px;line-height:1.6}

/* ---------- D 底部状态条 ---------- */
.iw-status{display:flex;align-items:center;gap:10px;height:28px;padding:0 12px;flex:none;border-top:1px solid var(--iw-line);font-size:11px;color:var(--iw-faint);white-space:nowrap;overflow:hidden}
.iw-status-item{display:inline-flex;align-items:center;gap:4px}
.iw-status-count{color:var(--iw-accent)}
.iw-status-spacer{flex:1}
.iw-file{display:none}

/* ---------- 浮层：弹层 / 对话框 / 备份记录 ---------- */
.iw-layer{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(20,24,34,.34);backdrop-filter:blur(1.5px)}
.iw-dialog{display:flex;flex-direction:column;width:min(420px,100%);max-height:min(78vh,560px);border-radius:12px;border:1px solid var(--iw-line-strong);background:var(--dsw-alias-bg-base,#fff);box-shadow:0 24px 60px rgba(0,0,0,.28);overflow:hidden}
.iw-dialog--small{width:min(340px,100%)}
.iw-dialog--restore{width:min(480px,100%)}
.iw-dialog-head{display:flex;align-items:center;gap:8px;padding:11px 12px;border-bottom:1px solid var(--iw-line)}
.iw-dialog-title{margin:0;flex:1;font-size:13.5px;font-weight:650}
.iw-dialog-body{display:flex;flex-direction:column;gap:12px;padding:12px;overflow:auto}
.iw-dialog-foot{display:flex;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid var(--iw-line)}
.iw-dialog-foot .iw-hint{flex:1;min-width:0}
.iw-dialog-file{margin:0;font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--iw-dim);word-break:break-all}
.iw-field{display:flex;flex-direction:column;gap:6px}
.iw-field--readonly{flex-direction:row;align-items:center;justify-content:space-between;gap:10px;padding-top:4px;border-top:1px dashed var(--iw-line)}
.iw-field-label{font-size:12px;font-weight:600}
.iw-field-row{display:flex;align-items:center;gap:6px}
.iw-num{width:74px;height:26px;padding:0 7px;border:1px solid var(--iw-line-strong);border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;font-variant-numeric:tabular-nums}
.iw-num:focus{outline:2px solid rgba(79,124,255,.3);outline-offset:1px;border-color:var(--iw-accent)}
.iw-field-unit{font-size:12px;color:var(--iw-dim)}
.iw-field-sub{font-size:11px;color:var(--iw-faint)}
.iw-field-note{margin:0;font-size:11px;color:var(--iw-faint);line-height:1.55}
.iw-select{height:26px;padding:0 6px;border:1px solid var(--iw-line-strong);border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px}
.iw-diff{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:rgba(127,127,127,.07);font-size:11.5px}
.iw-diff-row{display:flex;gap:8px}
.iw-diff-row.is-warn{color:var(--iw-danger)}
.iw-diff-label{width:64px;flex:none;color:var(--iw-faint)}
.iw-diff-row.is-warn .iw-diff-label{color:inherit}

.iw-pop{position:fixed;z-index:110;display:flex;flex-direction:column;border:1px solid var(--iw-line-strong);border-radius:11px;background:var(--dsw-alias-bg-base,#fff);box-shadow:0 18px 44px rgba(0,0,0,.22);overflow:hidden}
.iw-pop--backups{top:92px;right:18px;width:min(400px,calc(100vw - 36px));max-height:min(62vh,520px)}
.iw-pop-head{display:flex;align-items:center;gap:8px;padding:9px 10px;border-bottom:1px solid var(--iw-line)}
.iw-pop-title{flex:1;font-size:12.5px;font-weight:650}
.iw-pop-note{margin:0;padding:8px 10px;font-size:10.5px;color:var(--iw-faint);line-height:1.55;border-bottom:1px solid var(--iw-line)}
.iw-backup-list{flex:1;min-height:0;overflow:auto;padding:6px}
.iw-backup-item{display:flex;align-items:center;gap:8px;padding:6px 6px;border-radius:7px}
.iw-backup-item:hover{background:rgba(127,127,127,.09)}
.iw-backup-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.iw-backup-name{font-size:11px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-backup-meta{font-size:10.5px;color:var(--iw-faint)}
.iw-backup-actions{display:flex;align-items:center;gap:2px;flex:none}

@media (max-width:1120px){
  .iw-body,.iw-body.is-tree-hidden{grid-template-columns:212px minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto}
  .iw-split{display:none}
  .iw-tree-col{grid-column:1;grid-row:1 / span 2}
  .iw-railbar{grid-column:1;grid-row:1 / span 2}
  .iw-wall{grid-column:2;grid-row:1;border-right:0}
  .iw-reader{grid-column:2;grid-row:2;border-top:1px solid var(--iw-line)}
}
/* ---------- 便签卡：⋯ 与挪动菜单（浮层，不占排版） ---------- */
.iw-note-wrap{position:relative;display:flex;min-width:0}
.iw-note-wrap>.iw-note{flex:1;min-width:0}
.iw-note-menu,.iw-note-move{position:absolute;right:5px;bottom:4px}
.iw-note-move-btn{width:20px;height:20px;padding:0;border:0;border-radius:4px;background:rgba(255,255,255,.55);color:inherit;font-size:13px;line-height:1;cursor:pointer;opacity:0;transition:opacity .12s}
.iw-note-wrap:hover .iw-note-move-btn,.iw-note-move-btn.is-open{opacity:.7}
.iw-note-move-btn:hover{opacity:1;background:rgba(255,255,255,.92)}
.iw-note-move-menu{position:fixed;z-index:60;display:flex;flex-direction:column;overflow:auto;padding:5px;border:1px solid var(--iw-line-strong);border-radius:10px;background:var(--dsw-alias-bg-base,#fff);box-shadow:0 10px 26px rgba(0,0,0,.16);color:var(--dsw-alias-text,#1f2328)}
.iw-note-move-head{font-size:10.5px;color:var(--iw-faint);padding:2px 6px 6px}
.iw-note-move-group{display:flex;flex-direction:column;gap:1px}
.iw-note-move-group-name{font-size:10px;color:var(--iw-faint);padding:4px 6px 2px;letter-spacing:.04em}
.iw-note-move-item{display:flex;align-items:center;gap:6px;height:26px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}
.iw-note-move-item:hover:not(:disabled){background:rgba(127,127,127,.12)}
.iw-note-move-item:disabled{opacity:.55;cursor:default}
.iw-note-move-item.is-current{color:var(--iw-accent);opacity:1}
.iw-note-move-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.iw-note-move-count{font-size:10px;color:var(--iw-faint);font-variant-numeric:tabular-nums}

/* ---------- 便签卡：状态与细节 ---------- */
.iw-state-icon{margin-right:3px;font-size:9px;vertical-align:1px}
.iw-note-time{font-variant-numeric:tabular-nums}
.iw-note-body--sealed{font-style:italic;letter-spacing:.06em;opacity:.62}
.iw-note-scan{position:absolute;left:0;right:0;top:0;height:38%;pointer-events:none;background:linear-gradient(180deg,rgba(79,124,255,0) 0%,rgba(79,124,255,.18) 50%,rgba(79,124,255,0) 100%);animation:iw-scan 1.5s ease-in-out infinite}
@keyframes iw-scan{0%{transform:translateY(-40%)}100%{transform:translateY(260%)}}

/* ---------- 思考图：核心槽位与分支说明 ---------- */
.iw-core-wrap{display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0}
.iw-branch-slot{position:relative;display:flex;min-width:0;max-width:100%}
.iw-branch-summary{font-size:10.5px;line-height:1.5;color:var(--iw-faint);padding:0 9px 6px}
.iw-branch-hint{font-size:10.5px;color:var(--iw-faint)}
.iw-map--thinking{grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);opacity:.9}

/* ---------- 工具条补充 ---------- */
.iw-seg--bar{background:rgba(127,127,127,.09)}
.iw-quiet,.iw-guard{display:inline-flex;align-items:center;gap:4px;color:var(--iw-dim)}
.iw-guard{opacity:.9}

@media (max-width:900px){
  .iw-body,.iw-body.is-tree-hidden{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr) auto}
  .iw-split{display:none}
  .iw-tree-col{grid-column:1;grid-row:1;border-right:0;border-bottom:1px solid var(--iw-line);max-height:220px}
  .iw-railbar{grid-column:1;grid-row:1}
  .iw-wall{grid-column:1;grid-row:2;border-right:0}
  .iw-reader{grid-column:1;grid-row:3}
  .iw-stats .iw-stat.is-weak{display:none}
}
`

    const inject = ['slots', 'layout']

    /**
     * 面板渲染兜底：真抛错时把错误写在面板里，而不是留一块空白。
     * （客户端插件抛在 React 树里会被宿主吞掉，界面只剩一片白。）
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        try {
          document.documentElement.dataset.iwError = String((error && error.stack) || error)
        } catch {
          /* 记录失败也不影响渲染 */
        }
      }
      render() {
        const error = this.state.error
        if (error === null) return h(IdeaWallPanel, {})
        const detail = String((error && error.stack) || error)
        return h(
          'div',
          { style: { padding: '14px', fontSize: '12px', lineHeight: '1.6', color: '#c0392b', fontFamily: 'ui-monospace,Consolas,monospace', whiteSpace: 'pre-wrap', overflow: 'auto', height: '100%' } },
          `灵感墙渲染失败：\n\n${detail}`,
        )
      }
    }

    /**
     * Mount the panel and put its entry in the left sidebar.
     * @param {object} ctx - client plugin context
     */    function apply(ctx) {
      try {
        document.documentElement.dataset.iwApplied = `v2-${Date.now()}`
      } catch {
        /* 标记失败不影响功能 */
      }
      // The page itself: a keyed `main` slot, one key per panel.
      ctx.slots.inject('main', () => {
        try {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(PanelBoundary, {}))
        } catch (error) {
          const detail = String((error && error.stack) || error)
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
            h('pre', { style: { padding: '12px', fontSize: '12px', color: '#c0392b', whiteSpace: 'pre-wrap' } }, `灵感墙注册失败：\n${detail}`),
          )
        }
      })
      // The left sidebar entry: the icon IS the button, and the id both keys the
      // `main` slot above and names the panel in `layout`.
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => '灵感墙' },
          IdeaWallIcon,
        ),
      )
    }

    return { apply, inject, PANEL_ID, IdeaWallPanel, MindMap, StickyNote }
  },
})
