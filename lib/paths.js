/**
 * Where the wall lives on disk.
 *
 * An explicit `dataDir` config wins, verbatim. Otherwise the wall sits beside the
 * user's memories under the DSH data directory, so it survives profile changes
 * and never lands inside a project checkout:
 *
 *     <dsh data dir>/idea-wall/
 *        ├─ ideas.json        index: folders + one record per note
 *        ├─ files/<id>.md     the note itself (user-editable, plain markdown)
 *        └─ outbox/<id>.md    the final summary of an accepted idea
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** Expand `~` and make a configured directory absolute. */
function expand(dir) {
  if (dir.startsWith('~/') || dir === '~') return join(homedir(), dir.slice(1))
  return dir
}

/**
 * Resolve the DSH data directory the same way the rest of the harness does:
 * env override first, then the platform location.
 * @returns {string} absolute path with no trailing separator
 */
function defaultDataRoot() {
  const env = process.env.DSH_DATA_DIR
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA
    if (typeof appData === 'string' && appData !== '') return join(appData, 'DeepSeek Harness')
    return join(homedir(), 'AppData', 'Roaming', 'DeepSeek Harness')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'DeepSeek Harness')
  }
  const stateHome = process.env.XDG_STATE_HOME
  return join(stateHome !== undefined && stateHome !== '' ? stateHome : join(homedir(), '.local', 'state'), 'deepseek-harness')
}

/**
 * Resolve the wall's directory. Data sits under the DSH data root so it survives
 * profile changes and never lands inside a project checkout.
 *
 * The store is built synchronously at plugin-apply time, before any request, so
 * this cannot wait on a service: the directory is a plain function of config.
 * @param {object} ctx - plugin context (reserved for a future workspace fallback)
 * @param {string} configured - `config.dataDir`
 * @returns {string} absolute data directory for the wall
 */
export function resolveDataDir(ctx, configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return expand(configured.trim())
  return join(defaultDataRoot(), 'idea-wall')
}

/**
 * The seed folder names: the hierarchy the flow already implies.
 * 收集 = new note, 抽屉 = accepted, 黑盒 = hidden.
 */
export const SEED_FOLDERS = ['收集', '抽屉', '黑盒']
