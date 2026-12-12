/**
 * 自动思考的节奏（读一遍 → 什么时候算「读完」）。
 *
 * 「读完」的判定从「写死的 5 秒」改成用户自己能调的一段节奏：
 *
 *   · 安静阈值 quietMs —— 编辑器多久没有变化，才算读者停下来了；
 *   · 打字闸 guardMs  —— 最后一次输入多久之内不动手（检查时看一次，真正开始时再看一次）；
 *   · 自动保存   —— 先自动保存、再检查这段文字（沿用的行为，不开放关闭，
 *                    否则思考会读到旧正文）。
 *
 * mode 决定谁来触发：
 *   · 'auto'   安静够了就自动读一遍（当前行为），也可以点「思考」立即读；
 *   · 'manual' 只在用户点「思考」时读，安静时不自动触发。
 *
 * 选择「交给用户」：每次读一遍都先把当前节奏与人一起存进时间戳，真正开始时
 * 再用**开始时最新的节奏**连检查两遍——用户在中途改了阈值，下一次计时就按新的来，
 * 不会有一轮计时还拿着旧参数跑完。
 */

/** 优雅上限：再长，用户会以为插件坏了。 */
export const QUIET_LIMIT_MS = 300_000
/** 闸门必须在 0 到安静阈值之内，否则永远（或从不）触发。 */
export const MAX_GUARD_MS = 5_000
/** 自动保存的节拍上限。 */
export const MAX_AUTOSAVE_MS = 2_000
/** 默认节奏：和改造前一致（5 秒安静、0.8 秒闸门、0.7 秒自动保存）。 */
export const DEFAULT_SETTINGS = Object.freeze({
  mode: 'auto',
  quietMs: 5_000,
  guardMs: 800,
  autosaveMs: 700,
})
/** 触发方式：auto = 安静即读；manual = 只有点「思考」才读。 */
export const MODES = Object.freeze(['auto', 'manual'])
/** 宿主在「还没决定」时报给面板的值（配置里没有模式、settings.json 也还没写）。 */
export const UNDECIDED = 'unknown'

/** Clamp any caller-supplied number into a sane integer range. */
function clampInt(value, { min, max, fallback }) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * Merge a partial (possibly hostile) settings object onto the defaults.
 * Unknown fields are dropped; mode falls back to 'auto'; a guard that would sit
 * on or past the quiet threshold is pulled back below it.
 * @param {object} [patch] - anything shaped like the settings, from config or the user
 * @returns {{mode: 'auto'|'manual', quietMs: number, guardMs: number, autosaveMs: number}}
 */
export function normaliseSettings(patch) {
  const source = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  // `unknown` is a reportable state, but never a value you can save: normalising
  // a saved file must land on a real mode (auto, the historical behaviour).
  const mode = source.mode === UNDECIDED ? UNDECIDED : MODES.includes(source.mode) ? source.mode : DEFAULT_SETTINGS.mode
  const quietMs = clampInt(source.quietMs, { min: 1_000, max: QUIET_LIMIT_MS, fallback: DEFAULT_SETTINGS.quietMs })
  const guardCap = Math.max(0, Math.min(MAX_GUARD_MS, quietMs - 1))
  const guardMs = clampInt(source.guardMs, { min: 0, max: guardCap, fallback: Math.min(DEFAULT_SETTINGS.guardMs, guardCap) })
  const autosaveMs = clampInt(source.autosaveMs, {
    min: 100,
    max: MAX_AUTOSAVE_MS,
    fallback: DEFAULT_SETTINGS.autosaveMs,
  })
  return { mode, quietMs, guardMs, autosaveMs }
}

/**
 * Validate a patch that came from the panel. Unlike `normaliseSettings`, silent
 * clamping is not good enough here: a typo ("0.8s") would quietly turn into a
 * different rhythm, so a value the user typed must be a plain number in range.
 * @param {object} patch - the `settings` object from `update-settings`
 * @param {object} [current] - the settings it replaces (an omitted field keeps its value)
 * @returns {object} the normalised settings
 * @throws {Error} with `code: 'bad-settings'` on anything unusable
 */
export function validateSettingsPatch(patch, current = {}) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('思考方式需要是一个对象。'), { code: 'bad-settings' })
  }
  if (patch.mode !== undefined && !MODES.includes(patch.mode)) {
    throw Object.assign(new Error('思考方式只能是「自动」或「手动」。'), { code: 'bad-settings' })
  }
  const check = (field, min, max, label) => {
    const value = patch[field]
    if (value === undefined) return
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw Object.assign(new Error(`${label}需要是数字（毫秒）。`), { code: 'bad-settings' })
    }
    if (value < min || value > max) {
      throw Object.assign(new Error(`${label}要在 ${min / 1000}~${max / 1000} 秒之间。`), { code: 'bad-settings' })
    }
  }
  check('quietMs', 1_000, QUIET_LIMIT_MS, '停笔多久算读完')
  check('guardMs', 0, MAX_GUARD_MS, '打字闸门')
  // Compare BEFORE normalising: normaliseSettings would clamp the guard under the
  // quiet window and quietly accept a rhythm the user never asked for.
  const quietMs = patch.quietMs ?? current.quietMs ?? DEFAULT_SETTINGS.quietMs
  const guardMs = patch.guardMs ?? current.guardMs ?? DEFAULT_SETTINGS.guardMs
  if (guardMs >= quietMs) {
    throw Object.assign(new Error('打字闸门必须短于停笔时间，否则永远读不完。'), { code: 'bad-settings' })
  }
  return normaliseSettings({ ...current, ...patch })
}
