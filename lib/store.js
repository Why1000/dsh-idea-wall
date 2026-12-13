/**
 * Idea store for the 灵感墙 host half.
 *
 * Layout under `dataDir` (default `<session workspace>/ideas`, configurable):
 *
 *   drawer/                          灵感抽屉 — 用户决定「留下」的灵感
 *     folders.json                   文件夹清单（`parentId` 构成任意层级的树，`dir` 是磁盘目录名）
 *     ideas.json                     便签位置索引（id → folder/slug）
 *     <dir>/<slug>/note.md           便签正文，思考过后会带上核心与分支
 *     <dir>/<slug>/meta.json         一条灵感的全部元数据（含思考树、投票、总结）
 *   backups/                         备份与还原 — 一个 JSON 就是整面墙
 *     idea-wall-<stamp>.json         导出（只读快照，不碰抽屉与黑盒）
 *     before-restore-<stamp>.json    还原前自动留底，还原可回退
 *   settings.json                    思考节奏（读一遍的安静阈值 / 闸门 / 自动或手动）
 *   blackbox/                        黑盒 — 用户决定「不留」的灵感
 *     ideas.json                     只有 id
 *     <id>.json                      整条内容；界面只显示「封存」占位，除非用户主动掀盖
 *
 * 文件夹的层级只活在 `folders.json` 里（`parentId`）：磁盘上每个文件夹仍然占用
 * 一个平级的 `<dir>`，`dir` 由名字派生并在重名时补 id 后缀，所以「产品/灵感」
 * 和「写作/灵感」可以同名而互不串数据。
 *
 * The folder/file tree is the source of truth so the user can open the drawer
 * in any editor; `meta.json` next to `note.md` keeps the JSON view of the same
 * note. Every write is atomic (temp file + rename) and metadata carries an
 * integer `rev` that the client echoes back, so two tabs cannot silently
 * overwrite each other's thinking pass.
 *
 * Model Experience: nothing here is model-visible; it is user data on disk.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { deriveTitle, fingerprint, safeFileName } from './text.js'
import { renderNoteMarkdown } from './prompts.js'
import { UNDECIDED, normaliseSettings, validateSettingsPatch } from './prefs.js'

/** Normalise a group label: a trimmed string, or undefined for "no group". */
function groupLabel(value) {
  const trimmed = String(value ?? '').trim()
  return trimmed === '' ? undefined : trimmed
}

/** Directory name a folder owns on disk (legacy records only carried `name`). */
function folderDir(folder) {
  const dir = typeof folder?.dir === 'string' ? folder.dir.trim() : ''
  return dir === '' ? safeFileName(folder?.name ?? '未分类') : dir
}

/** How deep a folder sits; a folder whose parent vanished counts as a root. */
function folderDepth(folder, byId) {
  let depth = 0
  let cursor = folder
  const seen = new Set()
  while (cursor !== undefined && cursor.parentId !== undefined && cursor.parentId !== null) {
    if (seen.has(cursor.id)) break
    seen.add(cursor.id)
    const parent = byId.get(cursor.parentId)
    if (parent === undefined) break
    depth += 1
    cursor = parent
  }
  return depth
}

/** Full breadcrumb, e.g. `产品 / 灵感 / 夜里想起`. */
function folderPath(folder, byId) {
  const names = [folder.name]
  const seen = new Set([folder.id])
  let cursor = folder
  while (cursor.parentId !== undefined && cursor.parentId !== null) {
    const parent = byId.get(cursor.parentId)
    if (parent === undefined || seen.has(parent.id)) break
    seen.add(parent.id)
    names.unshift(parent.name)
    cursor = parent
  }
  return names.join(' / ')
}

/** Write one JSON-safe value atomically. */
async function writeJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, undefined, 2)}\n`, 'utf8')
  await rename(temporary, path)
}

/** Read JSON, or a fallback when the file is absent or corrupt. */
async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** `2026-12-11T19:20:03.000Z` → `20261211-192003`, used inside folder names. */
function stamp(iso) {
  return String(iso ?? '').replace(/\D/gu, '').slice(0, 14) || String(Date.now())
}

/** Deterministic folder name for one idea inside its drawer folder. */
function ideaSlug(idea) {
  return `${stamp(idea.createdAt)}-${safeFileName(idea.title).replace(/\s+/gu, '-').slice(0, 40)}`
}

/** A coded error the HTTP layer turns into `{ ok:false, error:<code> }`. */
function codedError(code, detail) {
  const error = new Error(detail === undefined ? code : `${code}: ${detail}`)
  error.code = code
  return error
}

/** Shape a stored record for the wire: never leak the black-box text. */
export function publicIdea(idea) {
  if (idea.scope === 'private') {
    const open = idea.revealed === true
    return {
      id: idea.id,
      scope: 'private',
      title: idea.title,
      folder: 'blackbox',
      folderId: 'blackbox',
      createdAt: idea.createdAt,
      updatedAt: idea.updatedAt,
      rev: idea.rev,
      reads: idea.reads,
      vote: idea.vote,
      revealed: open,
      locked: !open,
      // 封存的内容只有用户主动掀盖才回传；否则一个字都不下发。
      noteText: open ? idea.noteText : '',
      tree: open ? idea.tree : null,
      treeHistory: open ? idea.treeHistory ?? [] : [],
      summary: open ? idea.summary : null,
      lastReadAt: open ? idea.lastReadAt ?? null : null,
      thought: Array.isArray(idea.treeHistory) ? idea.treeHistory.length > 0 : false,
      slug: idea.slug,
    }
  }
  return { ...idea, locked: false }
}

/** Fields the client may patch on an idea. */
const EDITABLE = new Set(['title', 'noteText'])

/** Nesting limit for folders: deep enough to organise, shallow enough to read. */
const MAX_FOLDER_DEPTH = 8

/** Backup file format marker; restore refuses anything else. */
const BACKUP_FORMAT = 'dsh-idea-wall.backup'
const BACKUP_VERSION = 1

export class IdeaStore {
  /**
   * @param {string} dataDir - absolute directory (default: `<workspace>/ideas`)
   * @param {object} [options]
   * @param {object} [options.producer] - pinned model route for thinking passes
   * @param {object} [options.settings] - fallback 思考节奏 (already normalised); the
   *   panel's saved choice in `settings.json` wins over it once loaded.
   */
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir
    this.producer = options.producer ?? {}
    /** @type {{mode: string, quietMs: number, guardMs: number, autosaveMs: number}} */
    this.settings = normaliseSettings(options.settings)
    /** User-facing labels for the wire: where the panel's own choice came from. */
    this.settingsSource = 'config'
    /** True when the resolved settings still carry an undecided mode. */
    this.settingsUndecided = this.settings.mode === UNDECIDED
    /** @type {Array<object>} */
    this.ideas = []
    this.ghosts = []
    /** @type {Array<{id: string, name: string, createdAt: string}>} */
    this.folders = []
    /** Serialises every mutating write so two requests cannot interleave. */
    this.queue = Promise.resolve()
    this.loaded = false
  }

  /** @returns {string} absolute drawer directory */
  get drawerDir() {
    return join(this.dataDir, 'drawer')
  }

  /** @returns {string} absolute black-box directory */
  get blackboxDir() {
    return join(this.dataDir, 'blackbox')
  }

  /** @returns {string} absolute backup directory (one JSON file per export) */
  get backupsDir() {
    return join(this.dataDir, 'backups')
  }

  /**
   * 备份清单的缓存文件。列一次清单不该把每个备份都读进内存（数据量大时很贵），
   * 所以第一次见到某个文件时才解析它，之后按 size 命中缓存。
   */
  get backupIndexPath() {
    return join(this.backupsDir, 'index.json')
  }

  /** Run a mutating operation strictly after the previous one finished. */
  run(operation) {
    const next = this.queue.then(operation, operation)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Load every idea and folder from disk once per Host start. */
  async load() {
    if (this.loaded) return
    this.loaded = true
    await mkdir(this.drawerDir, { recursive: true })
    await mkdir(this.blackboxDir, { recursive: true })

    // 面板上选过的节奏优先；没有就沿用 config 的底稿（source 让面板能说清出处）。
    const saved = await readJson(join(this.dataDir, 'settings.json'), undefined)
    if (saved !== null && typeof saved === 'object') {
      this.settings = normaliseSettings({ ...this.settings, ...(saved.settings ?? saved) })
      this.settingsSource = 'panel'
      this.settingsUndecided = false
    }

    const folders = await readJson(join(this.drawerDir, 'folders.json'), { folders: [] })
    this.folders = Array.isArray(folders.folders) ? folders.folders.filter(folder => folder?.id !== undefined) : []
    // Legacy records only carried `name`; give each a stable `dir` and drop
    // `parentId`s whose parent no longer exists (a stale id would hide a folder).
    const known = new Set(this.folders.map(folder => folder.id))
    for (const folder of this.folders) {
      if (typeof folder.dir !== 'string' || folder.dir.trim() === '') folder.dir = safeFileName(folder.name ?? '未分类')
      if (folder.parentId !== undefined && folder.parentId !== null && !known.has(folder.parentId)) folder.parentId = null
      if (folder.parentId === undefined) folder.parentId = null
    }

    const drawerIndex = await readJson(join(this.drawerDir, 'ideas.json'), { ideas: [] })
    const recovered = []
    for (const entry of Array.isArray(drawerIndex.ideas) ? drawerIndex.ideas : []) {
      const meta = await readJson(join(this.drawerDir, entry.folder, entry.slug, 'meta.json'), undefined)
      if (meta !== undefined && typeof meta === 'object') recovered.push(meta)
    }

    const blackboxIndex = await readJson(join(this.blackboxDir, 'ideas.json'), { ids: [] })
    const blackbox = []
    for (const id of Array.isArray(blackboxIndex.ids) ? blackboxIndex.ids : []) {
      const idea = await readJson(join(this.blackboxDir, `${id}.json`), undefined)
      if (idea !== undefined && typeof idea === 'object') blackbox.push(idea)
    }

    this.ideas = [...recovered, ...blackbox]
    // Deleted black-box notes leave a ghost: id + folder only, never text, so a
    // 掀盖 on a ghost can say "早没了" instead of failing silently.
    const gone = await readJson(join(this.blackboxDir, 'tombstones.json'), { ghosts: [] })
    this.ghosts = Array.isArray(gone.ghosts) ? gone.ghosts : []
  }

  /** Persist the drawer index (folders + idea locations). */
  async saveDrawerIndex() {
    await mkdir(this.drawerDir, { recursive: true })
    const ideas = this.ideas
      .filter(idea => idea.scope === 'drawer')
      .map(idea => ({ id: idea.id, folder: idea.folder, slug: idea.slug }))
    await writeJson(join(this.drawerDir, 'ideas.json'), { version: 1, ideas })
    await writeJson(join(this.drawerDir, 'folders.json'), { version: 1, folders: this.folders })
  }

  /** Persist the black-box index (ids only; bodies stay in `<id>.json`). */
  async saveBlackboxIndex() {
    await mkdir(this.blackboxDir, { recursive: true })
    const ids = this.ideas.filter(idea => idea.scope === 'private').map(idea => idea.id)
    await writeJson(join(this.blackboxDir, 'ideas.json'), { version: 1, ids })
  }

  /** Write one idea's note.md + meta.json (drawer) or `<id>.json` (black box). */
  async persist(idea) {
    if (idea.scope === 'private') {
      await writeJson(join(this.blackboxDir, `${idea.id}.json`), idea)
      await this.saveBlackboxIndex()
      return
    }
    const directory = join(this.drawerDir, idea.folder, idea.slug)
    await mkdir(directory, { recursive: true })
    // note.md 是这条灵感的档案：正文 + 思考树（已有的话）+ 用户留下的总结。
    // 总结必须落在这里，否则它只活在前端内存里，刷新就没了。
    await writeFile(join(directory, 'note.md'), renderNoteMarkdown(idea, idea.summary), 'utf8')
    await writeJson(join(directory, 'meta.json'), idea)
    await this.saveDrawerIndex()
  }

  /** Find an idea by id or throw the one error code the client understands. */
  get(ideaId) {
    const idea = this.ideas.find(candidate => candidate.id === ideaId)
    if (idea === undefined) throw codedError('idea-not-found', String(ideaId))
    return idea
  }

  /** Snapshot for the wire (no `ok` here: the HTTP envelope owns it). */
  snapshot() {
    // Wire-only ghosts: the tree chip needs to know which black-box entries were
    // deleted, without ever loading their content back into memory.
    const out = this.ideas.map(publicIdea)
    for (const ghost of this.ghosts) {
      if (!out.some(idea => idea.id === ghost.id)) out.push({ ...ghost, exists: false })
    }
    const byId = new Map(this.folders.map(folder => [folder.id, folder]))
    // A child title inherits its ancestor's group: 「工作随心」下面新建的子标题
    // 不该掉到分组外面去。只在快照里算，folders.json 保持"组只写在根上"的写法。
    const groupOf = folder => {
      const seen = new Set()
      let cursor = folder
      while (cursor !== undefined && cursor !== null) {
        const own = typeof cursor.group === 'string' ? cursor.group.trim() : ''
        if (own !== '') return own
        if (seen.has(cursor.id)) break
        seen.add(cursor.id)
        cursor = cursor.parentId === undefined || cursor.parentId === null ? undefined : byId.get(cursor.parentId)
      }
      return ''
    }
    return {
      // `count` lets the folder chip say "产品 3" without a second request; the
      // panel has rendered `folder.count` since v1, the host just never sent it.
      // `depth` / `path` let the chip bar indent a nesting level without
      // rebuilding the tree in the browser.
      folders: this.folders.map(folder => ({
        ...folder,
        parentId: folder.parentId ?? null,
        dir: folderDir(folder),
        depth: folderDepth(folder, byId),
        path: folderPath(folder, byId),
        group: groupOf(folder),
        count: this.ideas.filter(idea => idea.scope === 'drawer' && idea.folderId === folder.id).length,
      })),
      ideas: out,
      drawerRoot: this.drawerDir,
      blackboxRoot: this.blackboxDir,
      backupsRoot: this.backupsDir,
      settings: this.settingsUndecided ? { ...this.settings, mode: UNDECIDED } : { ...this.settings },
      settingsSource: this.settingsSource,
    }
  }

  /**
   * Replace the 思考节奏 (partial; unknown fields ignored, ranges clamped) and
   * write it to `settings.json` so the panel's choice survives a Host restart.
   * @param {object} patch - e.g. `{ mode: 'manual' }` or `{ quietMs: 8000 }`
   * @returns {{settings: object, settingsSource: string}}
   */
  async updateSettings(patch) {
    const next = validateSettingsPatch(patch !== null && typeof patch === 'object' ? patch : {}, this.settings)
    this.settings = next
    this.settingsSource = 'panel'
    this.settingsUndecided = false
    await mkdir(this.dataDir, { recursive: true })
    await writeJson(join(this.dataDir, 'settings.json'), { version: 1, settings: next })
    return { settings: { ...next }, settingsSource: this.settingsSource }
  }

  /**
   * Create a drawer folder (idempotent by name *and* parent).
   *
   * One folder is one directory, so two display names that sanitise to the same
   * directory (`探针A/B` and `探针A:B` → `探针A-B`) would silently share notes
   * (and deleting one would take the other's notes with it). When that happens
   * the new folder gets an id-suffixed directory instead of an error, so nested
   * folders can legitimately reuse a name.
   *
   * @param {string} name - folder display name
   * @param {string|null} [group] - legacy one-level grouping label
   * @param {string|null} [parentId] - parent folder id (`null` = top level)
   */
  async createFolder(name, group, parentId) {
    const trimmed = String(name ?? '').trim()
    if (trimmed === '') throw codedError('folder-name-required', '文件夹需要一个名字。')
    const parent = parentId === undefined || parentId === null || parentId === '' ? null : String(parentId)
    if (parent !== null && !this.folders.some(folder => folder.id === parent)) {
      throw codedError('folder-not-found', `parent ${parent}`)
    }
    if (parent !== null) {
      const byId = new Map(this.folders.map(folder => [folder.id, folder]))
      const parentDepth = folderDepth(byId.get(parent), byId)
      if (parentDepth + 1 > MAX_FOLDER_DEPTH) {
        throw codedError('folder-too-deep', `最多 ${MAX_FOLDER_DEPTH} 层，这一层再往里就翻不动了。`)
      }
    }
    const existing = this.folders.find(
      folder => folder.name === trimmed && (folder.parentId ?? null) === parent,
    )
    if (existing !== undefined) return existing
    const id = randomUUID()
    const base = safeFileName(trimmed)
    const used = new Set(this.folders.map(folder => folderDir(folder)))
    const directory = used.has(base) ? `${base}-${id.slice(0, 6)}` : base
    const folder = { id, name: trimmed, dir: directory, parentId: parent, createdAt: new Date().toISOString() }
    const label = groupLabel(group)
    if (label !== undefined) folder.group = label
    this.folders.push(folder)
    await mkdir(join(this.drawerDir, directory), { recursive: true })
    await this.saveDrawerIndex()
    return folder
  }

  /**
   * Find a folder by name, creating it when it does not exist yet.
   * The conversation tool ("记一下，放进『产品』") needs this: a capture may name a
   * folder the user has never created, and refusing it would lose the idea.
   * @param {string} name - folder display name (or `a/b/c` path for nesting)
   * @returns {Promise<object>} the folder record
   */
  async ensureFolder(name) {
    const raw = String(name ?? '').trim()
    if (raw === '') throw codedError('folder-name-required', '文件夹需要一个名字。')
    // `产品/灵感` creates (or reuses) the chain; slashes are the only way a
    // conversation tool can address a nested folder.
    const segments = raw.split('/').map(part => part.trim()).filter(part => part !== '')
    let parentId = null
    let folder = null
    for (const segment of segments) {
      folder = this.folders.find(
        candidate => candidate.name === segment && (candidate.parentId ?? null) === parentId,
      )
      if (folder === undefined) folder = await this.createFolder(segment, undefined, parentId)
      parentId = folder.id
    }
    return folder
  }

  /**
   * Delete a folder (a "title" on the wall's chip bar).
   *
   * Deleting a title must never delete notes: when the folder still holds some,
   * they are moved to `moveTo` (or to the nearest sibling — same group first,
   * otherwise the first remaining folder) before the folder goes away. Only the
   * last remaining folder cannot be deleted, because the wall always needs a
   * place to put a new note.
   *
   * @param {string} folderId - folder id
   * @param {{moveTo?: string}} [options] - target folder for the notes it holds
   * @returns {Promise<object>} snapshot plus `movedTo`
   */
  async deleteFolder(folderId, options = {}) {
    const folder = this.folders.find(candidate => candidate.id === folderId)
    if (folder === undefined) throw codedError('folder-not-found', String(folderId))
    if (this.folders.length <= 1) throw codedError('folder-last-one', '这是最后一个文件夹了，至少留一个给新便签。')
    const held = this.ideas.filter(idea => idea.scope === 'drawer' && idea.folderId === folderId)
    let movedTo = null
    if (held.length > 0) {
      const siblings = this.folders.filter(candidate => candidate.id !== folderId)
      const wanted = options.moveTo === undefined || options.moveTo === null ? '' : String(options.moveTo)
      const target =
        (wanted === '' ? undefined : siblings.find(candidate => candidate.id === wanted)) ??
        siblings.find(candidate => (candidate.parentId ?? null) === (folder.parentId ?? null) && candidate.id !== folderId) ??
        siblings.find(candidate => candidate.group !== undefined && candidate.group === folder.group) ??
        siblings[0]
      if (target === undefined) throw codedError('folder-target-missing', '找不到可以接收这些便签的文件夹。')
      const directory = folderDir(target)
      for (const idea of held) {
        idea.folder = directory
        idea.folderId = target.id
        idea.updatedAt = new Date().toISOString()
        await this.persist(idea)
      }
      movedTo = { id: target.id, name: target.name, count: held.length }
    }
    // Sub-folders are never deleted with their parent: they move up one level so
    // the tree stays connected and nothing silently disappears.
    for (const child of this.folders) {
      if (child.parentId === folderId) child.parentId = folder.parentId ?? null
    }
    this.folders = this.folders.filter(candidate => candidate.id !== folderId)
    await rm(join(this.drawerDir, folderDir(folder)), { recursive: true, force: true })
    await this.saveDrawerIndex()
    return { ...this.snapshot(), movedTo }
  }

  /**
   * Re-parent a folder (drag-free nesting: 产品 → 灵感 → 夜里想起).
   * Cycles are refused, and so is nesting deeper than `MAX_FOLDER_DEPTH`.
   * @param {string} folderId - folder to move
   * @param {string|null} parentId - new parent, or null for the top level
   * @returns {Promise<object>} snapshot
   */
  async setFolderParent(folderId, parentId) {
    const folder = this.folders.find(candidate => candidate.id === folderId)
    if (folder === undefined) throw codedError('folder-not-found', String(folderId))
    const parent = parentId === undefined || parentId === null || parentId === '' ? null : String(parentId)
    if (parent !== null) {
      if (parent === folderId) throw codedError('folder-cycle', '不能把一个文件夹放进它自己里面。')
      if (!this.folders.some(candidate => candidate.id === parent)) throw codedError('folder-not-found', `parent ${parent}`)
      const byId = new Map(this.folders.map(candidate => [candidate.id, candidate]))
      // Walk up from the wanted parent: meeting `folder` means this move would
      // detach that whole subtree from the root.
      let cursor = byId.get(parent)
      const seen = new Set()
      let depth = 1
      while (cursor !== undefined) {
        if (cursor.id === folderId) throw codedError('folder-cycle', '不能把一个文件夹放进它自己的子文件夹里。')
        if (seen.has(cursor.id)) break
        seen.add(cursor.id)
        depth += 1
        cursor = cursor.parentId === null || cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
      }
      if (depth > MAX_FOLDER_DEPTH) throw codedError('folder-too-deep', `最多 ${MAX_FOLDER_DEPTH} 层。`)
    }
    folder.parentId = parent
    await this.saveDrawerIndex()
    return this.snapshot()
  }

  /**
   * Rename a folder and/or move it into (or out of) a group in one call.
   * @param {string} folderId - folder id
   * @param {{name?: string, group?: string|null}} patch - `group: null` ungroups
   * @returns {Promise<object>} snapshot
   */
  async updateFolder(folderId, patch = {}) {
    const folder = this.folders.find(candidate => candidate.id === folderId)
    if (folder === undefined) throw codedError('folder-not-found', String(folderId))
    const nextName = typeof patch.name === 'string' ? patch.name.trim() : ''
    if (nextName !== '' && nextName !== folder.name) await this.renameFolder(folderId, nextName)
    if (Object.prototype.hasOwnProperty.call(patch, 'group')) {
      const label = groupLabel(patch.group)
      if (label === undefined) delete folder.group
      else folder.group = label
      await this.saveDrawerIndex()
    }
    return this.snapshot()
  }

  /**
   * Put several folders under one group label (`group: ''` pulls them out).
   * Groups are a display fold, not a second kind of storage: notes stay where
   * they were, only `folders.json` gains a `group` string.
   * @param {string[]} folderIds - folders to relabel
   * @param {string|null} group - group name, or null/'' to ungroup
   * @returns {Promise<object>} snapshot
   */
  async setFolderGroup(folderIds, group) {
    const ids = new Set((Array.isArray(folderIds) ? folderIds : []).map(String))
    const label = groupLabel(group)
    for (const folder of this.folders) {
      if (!ids.has(folder.id)) continue
      if (label === undefined) delete folder.group
      else folder.group = label
    }
    await this.saveDrawerIndex()
    return this.snapshot()
  }

  /** Rename a folder in place (the on-disk directory follows on the next save). */
  async renameFolder(folderId, name) {
    const folder = this.folders.find(candidate => candidate.id === folderId)
    if (folder === undefined) throw codedError('folder-not-found', String(folderId))
    const trimmed = String(name ?? '').trim()
    if (trimmed === '') throw codedError('folder-name-required')
    const previousName = folder.name
    const previousDir = folderDir(folder)
    if (trimmed === previousName) return this.snapshot()
    const base = safeFileName(trimmed)
    const used = new Set(
      this.folders.filter(candidate => candidate.id !== folderId).map(candidate => folderDir(candidate)),
    )
    const targetDir = used.has(base) ? `${base}-${folderId.slice(0, 6)}` : base
    folder.name = trimmed
    folder.dir = targetDir
    // Ideas remember the directory name; match by folderId so two folders that
    // sanitise alike can no longer steal each other's notes.
    for (const idea of this.ideas) {
      if (idea.scope === 'drawer' && idea.folderId === folderId) {
        idea.folder = targetDir
        idea.updatedAt = new Date().toISOString()
        await this.persist(idea)
      }
    }
    // Only drop the old directory when the rename actually moves it: names that
    // sanitise to the same directory (探针A/B → 探针A:B) would otherwise delete
    // the notes just written.
    if (previousDir !== targetDir) {
      await rm(join(this.drawerDir, previousDir), { recursive: true, force: true })
    }
    await mkdir(join(this.drawerDir, targetDir), { recursive: true })
    await this.saveDrawerIndex()
    return this.snapshot()
  }

  /**
   * Create a sticky note. `title` may be empty — it is derived from the first
   * line, and re-derived on the next edit that still leaves it empty.
   */
  async createIdea({ folderId, title, noteText }) {
    const folder = this.folders.find(candidate => candidate.id === folderId) ?? this.folders[0]
    const now = new Date().toISOString()
    const text = String(noteText ?? '')
    const idea = {
      id: randomUUID(),
      folder: folderDir(folder),
      folderId: folder?.id ?? 'inbox',
      title: String(title ?? '').trim() || deriveTitle(text) || '未命名灵感',
      titleAuto: String(title ?? '').trim() === '',
      noteText: text,
      createdAt: now,
      updatedAt: now,
      rev: 1,
      reads: 0,
      lastReadAt: null,
      lastReadFingerprint: null,
      tree: null,
      treeHistory: [],
      vote: null,
      edits: 0,
      revealed: false,
      scope: 'drawer',
      summary: null,
      summaryFingerprint: null,
    }
    idea.slug = ideaSlug(idea)
    this.ideas.push(idea)
    await this.persist(idea)
    return idea
  }

  /** Edit a note's title/body. Editing always invalidates the summary. */
  async updateIdea(ideaId, patch) {
    const idea = this.get(ideaId)
    const rev = patch?.rev
    if (Number.isInteger(rev) && Number.isInteger(idea.rev) && rev !== idea.rev) {
      throw codedError('stale-rev', `${rev} != ${idea.rev}`)
    }
    for (const key of Object.keys(patch ?? {})) {
      if (key !== 'rev' && !EDITABLE.has(key)) throw codedError('bad-patch', key)
    }
    if (typeof patch.title === 'string') {
      const trimmed = patch.title.trim()
      idea.titleAuto = trimmed === ''
      idea.title = trimmed || deriveTitle(typeof patch.noteText === 'string' ? patch.noteText : idea.noteText) || '未命名灵感'
    }
    if (typeof patch.noteText === 'string') {
      const changed = fingerprint(patch.noteText).fingerprint !== fingerprint(idea.noteText).fingerprint
      idea.noteText = patch.noteText
      if (changed) {
        idea.edits += 1
        if (idea.titleAuto === true) idea.title = deriveTitle(patch.noteText) || '未命名灵感'
      }
      if (changed && idea.summary !== null) {
        idea.summary = null
        idea.summaryFingerprint = null
      }
    }
    idea.updatedAt = new Date().toISOString()
    idea.rev += 1
    await this.persist(idea)
    return idea
  }

  /** Point a different folder onto an idea (folder move). */
  async moveIdea(ideaId, folderId) {
    const idea = this.get(ideaId)
    const folder = this.folders.find(candidate => candidate.id === folderId)
    if (folder === undefined) throw codedError('folder-not-found', String(folderId))
    if (idea.scope !== 'drawer') throw codedError('idea-sealed')
    if (idea.folderId === folder.id) return idea
    const previous = join(this.drawerDir, idea.folder, idea.slug)
    idea.folder = folderDir(folder)
    idea.folderId = folder.id
    idea.updatedAt = new Date().toISOString()
    idea.rev += 1
    await rm(previous, { recursive: true, force: true })
    await this.persist(idea)
    return idea
  }

  /** Delete a sticky note for good. */
  async deleteIdea(ideaId) {
    const idea = this.get(ideaId)
    this.ideas = this.ideas.filter(candidate => candidate.id !== ideaId)
    if (idea.scope === 'drawer') {
      await rm(join(this.drawerDir, idea.folder, idea.slug), { recursive: true, force: true })
      await this.saveDrawerIndex()
    } else {
      const seed = idea.blackboxSeeds ?? { id: idea.id, title: '已封存', createdAt: idea.createdAt, folder: 'blackbox' }
      const { id: _id, title: _title, createdAt: _createdAt, folder: _folder, thought: _thought, folderId: _folderId, slug: _slug, reads: _reads, scope: _scope, sealed: _sealed, revealed: _revealed, ...rest } = seed
      const ghost = { id: seed.id, title: '已经没了', createdAt: seed.createdAt, folder: seed.folder, folderId: seed.folderId ?? 'blackbox', slug: seed.slug, reads: seed.reads ?? 0, rev: 0, scope: 'private', sealed: true, revealed: false, ...rest }
      this.ghosts = [...this.ghosts.filter(candidate => candidate.id !== ideaId), ghost]
      await writeJson(join(this.blackboxDir, 'tombstones.json'), { version: 1, ghosts: this.ghosts })
      await rm(join(this.blackboxDir, `${idea.id}.json`), { force: true })
      await this.saveBlackboxIndex()
    }
  }

  /**
   * The read-once gate: what a reading pass would do right now, without paying
   * for one. This is the single place the "读一遍自动触发思考" rule lives.
   *
   * `shouldThink` is true exactly when the note is (a) long enough to mean
   * something, and (b) not byte-identical to the text the last pass already
   * read. Identical text is answered from the saved tree; new text is read.
   * @param {string} ideaId - idea id
   * @returns {{ideaId: string, fingerprint: string, length: number, unchanged: boolean, reads: number, shouldThink: boolean, reason: string}}
   */
  gate(ideaId) {
    const idea = this.get(ideaId)
    const current = fingerprint(idea.noteText)
    const unchanged = idea.lastReadFingerprint === current.fingerprint
    const tooShort = current.length < 8
    return {
      ideaId,
      fingerprint: current.fingerprint,
      length: current.length,
      unchanged,
      reads: idea.reads,
      shouldThink: !tooShort && !unchanged,
      reason: tooShort ? 'too-short' : unchanged ? 'unchanged' : 'changed',
    }
  }

  /** Record one committed thinking pass: bump the read counter, remember the text. */
  async commitRead(idea, pass) {
    const current = fingerprint(idea.noteText)
    idea.reads += 1
    idea.lastReadAt = new Date().toISOString()
    idea.lastReadFingerprint = current.fingerprint
    idea.tree = pass.tree
    idea.treeHistory = [
      ...(Array.isArray(idea.treeHistory) ? idea.treeHistory : []).slice(-19),
      { at: idea.lastReadAt, passId: pass.passId, summary: pass.tree?.summary ?? '' },
    ]
    // A new tree answers the note again, so an older summary no longer applies.
    idea.summary = null
    idea.summaryFingerprint = null
    idea.updatedAt = idea.lastReadAt
    idea.rev += 1
    await this.persist(idea)
    return idea
  }

  /**
   * Vote outcome: «留下» moves the note into the drawer, «不留» folds it into
   * the black box. Both decisions are reversible (掀盖 → 留下).
   * @param {string} ideaId - idea id
   * @param {'keep'|'discard'} decision - the user's choice
   */
  async vote(ideaId, decision) {
    if (decision !== 'keep' && decision !== 'discard') throw codedError('bad-decision', String(decision))
    const idea = this.get(ideaId)
    const now = new Date().toISOString()
    idea.vote = { decision, at: now }
    idea.updatedAt = now
    idea.rev += 1

    if (decision === 'keep') {
      if (idea.scope === 'private') {
        await rm(join(this.blackboxDir, `${idea.id}.json`), { force: true })
        const folder = this.folders.find(candidate => candidate.id === idea.folderId) ?? this.folders[0]
        idea.scope = 'drawer'
        idea.revealed = true
        idea.folder = folderDir(folder)
        idea.folderId = folder?.id ?? 'inbox'
        idea.slug = ideaSlug(idea)
        await this.persist(idea)
        await this.saveBlackboxIndex()
        return idea
      }
      await this.persist(idea)
      return idea
    }

    // 不留：正文搬进黑盒，界面从此只显示「封存」占位。
    if (idea.scope === 'drawer') {
      // Ghost seeds make the note findable from the fish bones (id + folder
      // only, never the text) before the user opens the box.
      idea.blackboxSeeds = {
        id: idea.id,
        title: '已封存',
        createdAt: idea.createdAt,
        folder: idea.folder,
        folderId: idea.folderId,
        slug: idea.slug,
        thought: idea.treeHistory.length > 0,
        reads: idea.reads,
        rev: idea.rev,
        scope: 'private',
        sealed: true,
        revealed: false,
      }
      // The drawer copy must be removed by its *old* path — remember it before
      // `idea.folder` is repointed at 'blackbox', otherwise the rm is a no-op
      // and the "don't look at this" text stays on disk in the drawer.
      const previousDir = join(this.drawerDir, idea.folder, idea.slug)
      idea.folder = 'blackbox'
      idea.folderId = 'blackbox'
      await rm(previousDir, { recursive: true, force: true })
      idea.scope = 'private'
      idea.revealed = false
      await this.persist(idea)
      await this.saveDrawerIndex()
      return idea
    }
    await this.persist(idea)
    return idea
  }

  /** Let the user intentionally peek into the black box (and hide it again). */
  async reveal(ideaId, revealed) {
    const idea = this.get(ideaId)
    if (idea.scope !== 'private') throw codedError('not-sealed', String(ideaId))
    idea.revealed = revealed === true
    idea.updatedAt = new Date().toISOString()
    await this.persist(idea)
    return idea
  }

  /** Persist the final summary the user chose to keep. */
  async saveSummary(ideaId, summary) {
    const idea = this.get(ideaId)
    if (idea.scope !== 'drawer') throw codedError('idea-sealed')
    if (idea.tree === null || idea.tree === undefined) throw codedError('not-thought')
    idea.summary = summary
    idea.summaryFingerprint = fingerprint(idea.noteText).fingerprint
    idea.updatedAt = new Date().toISOString()
    idea.rev += 1
    await this.persist(idea)
    return idea
  }

  // --------------------------------------------------------------- 备份 / 还原

  /**
   * Build the backup payload in memory. Pure read: nothing on disk changes.
   *
   * One JSON carries the whole wall: the folder tree (`parentId`/`dir`), every
   * note (drawer and black-box, including trees, summaries and votes), the
   * ghosts of deleted black-box notes, and the 思考节奏 settings.
   */
  exportBackup() {
    const byId = new Map(this.folders.map(folder => [folder.id, folder]))
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      app: 'dsh-idea-wall',
      exportedAt: new Date().toISOString(),
      counts: {
        folders: this.folders.length,
        ideas: this.ideas.length,
        drawer: this.ideas.filter(idea => idea.scope === 'drawer').length,
        blackbox: this.ideas.filter(idea => idea.scope === 'private').length,
        ghosts: this.ghosts.length,
      },
      settings: { ...this.settings },
      settingsSource: this.settingsSource,
      folders: this.folders.map(folder => ({
        ...folder,
        parentId: folder.parentId ?? null,
        dir: folderDir(folder),
        path: folderPath(folder, byId),
      })),
      // 正文与思考树都写进备份：备一份就要能还原成原样，黑盒也不例外。
      ideas: this.ideas.map(idea => ({ ...idea })),
      ghosts: this.ghosts.map(ghost => ({ ...ghost })),
    }
  }

  /** Timestamp used in backup file names: `20261212-153012`. */
  static backupStamp(date = new Date()) {
    const pad = value => String(value).padStart(2, '0')
    return (
      `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
      `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    )
  }

  /**
   * Write one backup file under `backups/` and return where it landed.
   * @param {string} [prefix] - file name prefix (`idea-wall` / `before-restore`)
   */
  async writeBackup(prefix = 'idea-wall') {
    const payload = this.exportBackup()
    const name = `${prefix}-${IdeaStore.backupStamp()}-${randomUUID().slice(0, 6)}.json`
    await mkdir(this.backupsDir, { recursive: true })
    const file = join(this.backupsDir, name)
    const temporary = `${file}.${randomUUID()}.tmp`
    const text = JSON.stringify(payload, undefined, 2)
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, file)
    const bytes = Buffer.byteLength(text)
    // 顺手把清单缓存写好，列备份时就不必再解析这个文件。
    try {
      const index = await this.readBackupIndex()
      index[name] = { bytes, at: payload.exportedAt, folders: payload.counts.folders, ideas: payload.counts.ideas, sealed: payload.counts.blackbox }
      await this.writeBackupIndex(index)
    } catch {
      // 缓存写不进去不影响备份本身。
    }
    return { file, name, bytes, counts: payload.counts, exportedAt: payload.exportedAt }
  }

  /** @returns {Promise<Record<string, {bytes:number, at:string, folders:number, ideas:number, sealed:number}>>} */
  async readBackupIndex() {
    const saved = await readJson(this.backupIndexPath, undefined)
    if (saved !== undefined && saved !== null && typeof saved === 'object' && saved.files !== null && typeof saved.files === 'object') {
      return { ...saved.files }
    }
    return {}
  }

  async writeBackupIndex(files) {
    await writeJson(this.backupIndexPath, { version: 1, files })
  }

  /** Read one backup by file name (no paths: never escapes `backups/`). */
  async readBackup(name) {
    const safe = safeFileName(String(name ?? '')).replace(/\.json$/u, '')
    const missing = codedError('backup-not-found', `没找到这个备份：「${String(name ?? '')}」。`)
    if (safe === '') throw missing
    const payload = await readJson(join(this.backupsDir, `${safe}.json`), undefined)
    if (payload === undefined || typeof payload !== 'object') throw missing
    return payload
  }

  /** List the backup files on disk, newest first (long-term shelf view). */
  async listBackups() {
    let names = []
    try {
      names = await readdir(this.backupsDir)
    } catch {
      return []
    }
    const index = await this.readBackupIndex()
    const files = []
    let dirty = false
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'index.json') continue
      try {
        const info = await stat(join(this.backupsDir, name))
        let entry = index[name]
        if (entry === undefined || entry === null || entry.bytes !== info.size) {
          // 没缓存或文件变了：这一刻才读它，把摘要记下来。
          const payload = await readJson(join(this.backupsDir, name), undefined)
          const counts = payload !== null && payload !== undefined && typeof payload.counts === 'object' ? payload.counts : null
          entry = {
            bytes: info.size,
            at: (payload !== null && payload !== undefined && typeof payload.exportedAt === 'string' ? payload.exportedAt : '') || info.mtime.toISOString(),
            folders: counts?.folders ?? 0,
            ideas: counts?.ideas ?? 0,
            sealed: counts?.blackbox ?? 0,
          }
          index[name] = entry
          dirty = true
        }
        files.push({ name, ...entry })
      } catch {
        // Vanished between readdir and stat: skip it rather than fail the list.
      }
    }
    // 磁盘上已经没有的备份，缓存里也清掉，免得清单越积越脏。
    for (const name of Object.keys(index)) {
      if (!names.includes(name)) {
        delete index[name]
        dirty = true
      }
    }
    if (dirty === true) {
      try {
        await this.writeBackupIndex(index)
      } catch {
        // 缓存只是加速，写不了也照常返回。
      }
    }
    return files.sort((left, right) => (left.at < right.at ? 1 : -1))
  }

  /**
   * Restore a backup payload.
   *
   * `replace` (default) throws the current wall away and rebuilds it from the
   * file; `merge` keeps what is here and adds the file's notes, renaming ids
   * that collide. Both first write `before-restore-<stamp>.json`, so a restore
   * is itself undoable.
   *
   * @param {object} payload - parsed backup JSON
   * @param {{mode?: 'replace'|'merge', settings?: boolean}} [options]
   */
  async restoreBackup(payload, options = {}) {
    const mode = options.mode === 'merge' ? 'merge' : 'replace'
    const check = normaliseBackup(payload)
    const before =
      this.folders.length > 0 || this.ideas.length > 0 ? await this.writeBackup('before-restore') : null

    if (mode === 'replace') {
      await this.replaceWith(check, options.settings === true)
    } else {
      await this.mergeWith(check)
    }
    // Force a cold read so memory matches exactly what is on disk now.
    this.loaded = false
    this.ideas = []
    this.folders = []
    this.ghosts = []
    await this.load()
    return {
      mode,
      imported: check.counts,
      before,
      ...this.snapshot(),
    }
  }

  /** Rebuild drawer + black box from scratch (used by `restoreBackup`). */
  async replaceWith(backup, restoreSettings) {
    await rm(this.drawerDir, { recursive: true, force: true })
    await rm(this.blackboxDir, { recursive: true, force: true })
    await mkdir(this.drawerDir, { recursive: true })
    await mkdir(this.blackboxDir, { recursive: true })
    this.folders = backup.folders
    this.ideas = backup.ideas
    this.ghosts = backup.ghosts
    for (const folder of this.folders) await mkdir(join(this.drawerDir, folderDir(folder)), { recursive: true })
    for (const idea of this.ideas) await this.persistQuiet(idea)
    await this.saveDrawerIndex()
    await this.saveBlackboxIndex()
    await writeJson(join(this.blackboxDir, 'tombstones.json'), { version: 1, ghosts: this.ghosts })
    if (restoreSettings) await this.updateSettings(backup.settings)
  }

  /** Add a backup's notes to the current wall, renaming colliding ids. */
  async mergeWith(backup) {
    const usedFolderIds = new Map(this.folders.map(folder => [folder.id, folder]))
    const idMap = new Map()
    for (const folder of backup.folders) {
      const existing = this.folders.find(
        candidate => candidate.name === folder.name && (candidate.parentId ?? null) === (folder.parentId ?? null),
      )
      if (existing !== undefined) {
        idMap.set(folder.id, existing.id)
        continue
      }
      const parentId = folder.parentId === null ? null : idMap.get(folder.parentId) ?? null
      const created = { ...folder, id: usedFolderIds.has(folder.id) ? randomUUID() : folder.id, parentId }
      const base = safeFileName(created.name)
      const used = new Set(this.folders.map(candidate => folderDir(candidate)))
      created.dir = used.has(base) ? `${base}-${created.id.slice(0, 6)}` : base
      this.folders.push(created)
      usedFolderIds.set(created.id, created)
      idMap.set(folder.id, created.id)
      await mkdir(join(this.drawerDir, created.dir), { recursive: true })
    }
    const byId = new Map(this.folders.map(folder => [folder.id, folder]))
    const knownIds = new Set(this.ideas.map(candidate => candidate.id))
    for (const incoming of backup.ideas) {
      // Merging the same backup twice must be a no-op: an id we already hold is
      // the same note, so leave the copy on the wall alone instead of cloning it.
      if (knownIds.has(incoming.id)) continue
      const idea = { ...incoming }
      if (this.ideas.some(candidate => candidate.id === idea.id)) idea.id = randomUUID()
      knownIds.add(idea.id)

      const mappedFolderId = idMap.get(idea.folderId) ?? idea.folderId
      const folder = byId.get(mappedFolderId) ?? this.folders[0]
      if (idea.scope !== 'private') {
        idea.scope = 'drawer'
        idea.folderId = folder?.id ?? 'inbox'
        idea.folder = folderDir(folder)
      }
      idea.slug = idea.slug ?? ideaSlug(idea)
      if (this.ideas.some(candidate => candidate.folder === idea.folder && candidate.slug === idea.slug)) {
        idea.slug = `${idea.slug}-${idea.id.slice(0, 6)}`
      }
      this.ideas.push(idea)
      await this.persistQuiet(idea)
    }
    const ghostIds = new Set(this.ghosts.map(ghost => ghost.id))
    for (const ghost of backup.ghosts) if (!ghostIds.has(ghost.id)) this.ghosts.push(ghost)
    await this.saveDrawerIndex()
    await this.saveBlackboxIndex()
    await writeJson(join(this.blackboxDir, 'tombstones.json'), { version: 1, ghosts: this.ghosts })
  }

  /** Write one idea's files without touching the indexes (bulk import path). */
  async persistQuiet(idea) {
    if (idea.scope === 'private') {
      await mkdir(this.blackboxDir, { recursive: true })
      await writeJson(join(this.blackboxDir, `${idea.id}.json`), idea)
      return
    }
    const directory = join(this.drawerDir, idea.folder, idea.slug)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'note.md'), String(idea.noteText ?? ''), 'utf8')
    await writeJson(join(directory, 'meta.json'), idea)
  }
}

/**
 * Validate a parsed backup and return a cleaned copy of it.
 *
 * A backup file is user data from disk: ids, names and directories are all
 * recomputed or clamped here, so a hand-edited file cannot write outside
 * `drawer/` (no `..`, no absolute paths) and cannot reference a missing folder.
 */
function normaliseBackup(payload) {
  if (payload === null || typeof payload !== 'object') throw codedError('bad-backup', '这不是一个备份文件。')
  if (payload.format !== BACKUP_FORMAT) throw codedError('bad-backup', '文件格式不对：不是灵感墙的备份。')
  if (Number(payload.version) > BACKUP_VERSION) {
    throw codedError('bad-backup', `这个备份来自更新的版本（v${payload.version}），先升级插件再还原。`)
  }
  const rawFolders = Array.isArray(payload.folders) ? payload.folders : []
  const folders = []
  const seenIds = new Set()
  for (const raw of rawFolders) {
    if (raw === null || typeof raw !== 'object') continue
    const id = String(raw.id ?? '') === '' ? randomUUID() : String(raw.id)
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const name = String(raw.name ?? '').trim() || '导入的文件夹'
    folders.push({
      ...raw,
      id,
      name,
      dir: safeFileName(name),
      parentId: raw.parentId === undefined || raw.parentId === null || String(raw.parentId) === '' ? null : String(raw.parentId),
    })
  }
  // Parents only within this file; anything dangling becomes a root.
  const known = new Set(folders.map(folder => folder.id))
  const usedDirs = new Set()
  for (const folder of folders) {
    if (folder.parentId !== null && !known.has(String(folder.parentId))) folder.parentId = null
    else if (folder.parentId !== null) folder.parentId = String(folder.parentId)
    const base = safeFileName(folder.name)
    folder.dir = usedDirs.has(base) ? `${base}-${folder.id.slice(0, 6)}` : base
    usedDirs.add(folder.dir)
  }
  const byId = new Map(folders.map(folder => [folder.id, folder]))
  const ideas = []
  const seenIdeaIds = new Set()
  for (const raw of Array.isArray(payload.ideas) ? payload.ideas : []) {
    if (raw === null || typeof raw !== 'object') continue
    const id = String(raw.id ?? '') === '' ? randomUUID() : String(raw.id)
    if (seenIdeaIds.has(id)) continue
    seenIdeaIds.add(id)
    const scope = raw.scope === 'private' ? 'private' : 'drawer'
    const folder = byId.get(String(raw.folderId ?? '')) ?? folders[0]
    const idea = {
      ...raw,
      id,
      scope,
      rev: Number.isInteger(raw.rev) ? raw.rev : 1,
      reads: Number.isInteger(raw.reads) ? raw.reads : 0,
      edits: Number.isInteger(raw.edits) ? raw.edits : 0,
      noteText: typeof raw.noteText === 'string' ? raw.noteText : '',
      title: String(raw.title ?? '').trim() || '未命名灵感',
      createdAt: String(raw.createdAt ?? new Date().toISOString()),
      updatedAt: String(raw.updatedAt ?? raw.createdAt ?? new Date().toISOString()),
      tree: raw.tree ?? null,
      treeHistory: Array.isArray(raw.treeHistory) ? raw.treeHistory : [],
      vote: raw.vote ?? null,
      summary: raw.summary ?? null,
      revealed: raw.revealed === true,
    }
    if (scope === 'private') {
      idea.folder = 'blackbox'
      idea.folderId = 'blackbox'
    } else {
      idea.folderId = folder?.id ?? 'inbox'
      idea.folder = folder?.dir ?? safeFileName(folder?.name ?? '未分类')
    }
    idea.slug = ideaSlug(idea)
    ideas.push(idea)
  }
  const ghosts = (Array.isArray(payload.ghosts) ? payload.ghosts : [])
    .filter(ghost => ghost !== null && typeof ghost === 'object')
    .map(ghost => ({ ...ghost, id: String(ghost.id ?? randomUUID()), scope: 'private' }))
  const settings = normaliseSettings(payload.settings !== null && typeof payload.settings === 'object' ? payload.settings : {})
  return {
    folders,
    ideas,
    ghosts,
    settings,
    counts: {
      folders: folders.length,
      ideas: ideas.length,
      drawer: ideas.filter(idea => idea.scope === 'drawer').length,
      blackbox: ideas.filter(idea => idea.scope === 'private').length,
      ghosts: ghosts.length,
    },
  }
}
