/**
 * Text utilities shared by the host half.
 *
 * `fingerprint` is the read-once gate's memory: the client auto-triggers a
 * thinking pass only when the note text differs from the one recorded after
 * its last committed pass. Keeping the rule on the host means a second tab,
 * a reload, or a stale page can never talk the plugin into paying twice for
 * the same text.
 *
 * Zero-width characters, CRLF, full-width spaces and BOMs are normalised away
 * so that a stray copy-paste artifact does not count as a new read.
 */

/** Strip characters that never carry meaning for a text comparison. */
const INVISIBLE = /[\u200b-\u200f\u2028\u2029\ufeff]/gu

/**
 * Normalise note text before hashing.
 * @param {string} text - raw note text
 * @returns {string} normalised text
 */
export function normaliseText(text) {
  return String(text ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(INVISIBLE, '')
    .replace(/[ \t\u3000]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** FNV-1a, 32 bit — small, stable across machines, enough for an equality gate. */
function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Fingerprint of a note's current text.
 * @param {string} text - note text
 * @returns {{ fingerprint: string, length: number }} stable identity of the text
 */
export function fingerprint(text) {
  const normalised = normaliseText(text)
  return { fingerprint: `${normalised.length}:${fnv1a(normalised)}`, length: normalised.length }
}

/**
 * Short human title derived from the note when the user left the title empty.
 * @param {string} text - note text
 * @returns {string} first line, trimmed
 */
export function deriveTitle(text) {
  const first = normaliseText(text).split('\n').find(line => line.trim() !== '') ?? ''
  return first.length > 24 ? `${first.slice(0, 24)}…` : first
}

/**
 * Cut a string down to a budget, marking the cut.
 * @param {string} text - source text
 * @param {number} max - character budget
 * @returns {string} text within budget
 */
export function clip(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * File-system safe file name. Windows forbids `<>:"/\|?*`, forbids names that
 * end in a dot or a space, and reserves CON/PRN/AUX/NUL/COM1… — a folder named
 * `CON` would break the drawer, so reserved stems get a trailing underscore.
 * @param {string} name - proposed name
 * @returns {string} sanitised name without extension
 */
export function safeFileName(name) {
  const cleaned = String(name ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/[. ]+$/gu, '')
    .trim()
  const stem = (cleaned === '' ? 'idea' : cleaned).slice(0, 60)
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(stem) ? `${stem}_` : stem
}
