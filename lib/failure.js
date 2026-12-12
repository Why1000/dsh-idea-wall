/**
 * The one failure type the HTTP layer translates.
 *
 * A `ThinkFailure` carries a stable code the client switches on and a Chinese
 * sentence shown next to the note; anything else that escapes is reported as
 * `bad-request` so a stack trace never leaks a disk path into the UI.
 */

export class ThinkFailure extends Error {
  /**
   * @param {string} code - stable code shown to the client
   * @param {string} message - Chinese message shown next to the note
   */
  constructor(code, message) {
    super(message)
    this.name = 'ThinkFailure'
    this.code = code
  }
}
