/**
 * Host-half service declaration, kept in its own module on purpose.
 *
 * Two separate traps live here, and both look like "the plugin never activates":
 *
 * 1. Key name. cordis `Inject.resolve()` does
 *    `for (const name of Object.keys(inject)) result[name] = …`, so the object
 *    form `{ required: […], optional: […] }` asks for services *named*
 *    `required` and `optional` — the Loader then parks the fiber at
 *    `pending (waiting for services: required, optional)` forever. Only the
 *    array form is read as a list of service names.
 *
 * 2. File name. NTFS and pnpm availability stores compare names
 *    case-insensitively: an earlier `lib/Inject.js` next to this `lib/inject.js`
 *    silently overwrote it, and the entry resolved `inject` from the stale copy.
 *    Keep this filename unique in case, and keep `index.js` re-exporting it so
 *    there is exactly one declaration.
 *
 * Every name below must be provided by the running profile; drop one and the
 * plugin waits on it silently instead of failing loudly.
 */
export const inject = [
  'webServer', // POST/GET /api/idea-wall/* — the sidebar panel's only channel
  'llm', // the thinking pass and the digest pass
  'tools', // idea_wall_capture / idea_wall_read
  'sessions', // resolve the model from the session that asked
  'sessionProjections', // per-session model route fallback
  'agentDefaultModel', // global fallback route
]
