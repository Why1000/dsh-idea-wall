// Route admission self-test: every /api/idea-wall/* route must be registered as
// `auth: 'required'` and must refuse to run when the Host does not hand it an
// admitted Peer (the shape of a pre-0.2.3 WebServer that ignores `auth`).
//
// Run: node --test scripts/admission.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { registerRoutes, STATE_PATH, CALL_PATH, BACKUP_PATH, RESTORE_PATH } from '../lib/http.js'

const EXPECTED = [STATE_PATH, CALL_PATH, BACKUP_PATH, RESTORE_PATH]

function mount() {
  const routes = []
  const ctx = {
    effect(fn) {
      fn()
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  return { ctx, routes }
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status
      Object.assign(this.headers, headers)
    },
    end(text = '') {
      this.body = text
      this.writableEnded = true
    },
  }
}

function json(res) {
  return JSON.parse(res.body)
}

test('all four HTTP routes declare required admission explicitly', () => {
  const { ctx, routes } = mount()
  registerRoutes(ctx, {}, {})
  assert.deepEqual(routes.map(route => route.path).sort(), [...EXPECTED].sort())
  for (const route of routes) {
    assert.equal(route.kind, 'exact', route.path)
    assert.equal(route.auth, 'required', `${route.path} must declare auth: 'required'`)
    assert.equal(typeof route.handler, 'function', route.path)
  }
})

test('handlers fail closed with 503 when the Host passes no Peer (old WebServer)', async () => {
  const { ctx, routes } = mount()
  let touched = false
  const store = {
    async load() {
      touched = true
    },
    snapshot() {
      touched = true
      return { ideas: [{ secret: 'should never be served' }] }
    },
  }
  registerRoutes(ctx, store, {})
  for (const route of routes) {
    const res = makeRes()
    // An old Host calls `handler(req, res)` — no third argument. It also ignores
    // `auth`, so the handler itself has to be the gate. Deliberately hand it a
    // method each route would otherwise reject, to prove admission runs first.
    await route.handler({ method: 'DELETE', headers: {}, url: route.path }, res)
    assert.equal(res.status, 503, route.path)
    assert.equal(res.writableEnded, true, route.path)
    const body = json(res)
    assert.equal(body.ok, false, route.path)
    assert.equal(body.error, 'admission-unavailable', route.path)
    assert.equal(JSON.stringify(body).includes('should never be served'), false, route.path)
    assert.equal(res.headers['cache-control'], 'no-store', route.path)
  }
  assert.equal(touched, false, 'store must not be touched before admission')
})

test('read routes serve data once the Host hands over an admitted Peer', async () => {
  const { ctx, routes } = mount()
  const store = {
    async load() {},
    snapshot() {
      return { folders: [], ideas: [{ id: 'i1', title: '一张便签' }], ghosts: [] }
    },
  }
  registerRoutes(ctx, store, {})
  const state = routes.find(route => route.path === STATE_PATH)
  const res = makeRes()
  await state.handler({ method: 'GET', headers: {}, url: STATE_PATH }, res, { principal: { kind: 'browser' }, signal: new AbortController().signal })
  assert.equal(res.status, 200)
  assert.equal(json(res).ok, true)
  assert.equal(json(res).ideas.length, 1)
})

test('routes reach their own method check only after admission succeeded', async () => {
  const { ctx, routes } = mount()
  registerRoutes(ctx, {}, {})
  const peer = { signal: new AbortController().signal }
  for (const route of routes) {
    // Methods each route rejects on its own; KEEP GET is valid on state/backup
    // and POST on call/restore, so those two routes are probed with PUT/GET.
    const readRoute = route.path === STATE_PATH || route.path === BACKUP_PATH
    for (const method of readRoute ? ['POST', 'DELETE'] : ['GET', 'DELETE']) {
      const res = makeRes()
      await route.handler({ method, headers: {}, url: route.path }, res, peer)
      assert.equal(res.status, 405, `${method} ${route.path}`)
      assert.notEqual(json(res).error, 'admission-unavailable', `${method} ${route.path}`)
    }
  }
})

test('malformed JSON on /call is answered 400 and never escapes as an uncaught exception', async () => {
  const { ctx, routes } = mount()
  let dispatched = false
  const store = {
    async load() {
      dispatched = true
    },
    snapshot() {
      dispatched = true
      return {}
    },
  }
  registerRoutes(ctx, store, {})
  const call = routes.find(route => route.path === CALL_PATH)
  const req = Readable.from([Buffer.from('{', 'utf8')])
  req.method = 'POST'
  req.url = CALL_PATH
  req.headers = { 'content-type': 'application/json' }
  const res = makeRes()
  await call.handler(req, res, { signal: new AbortController().signal })
  assert.equal(res.status, 400)
  assert.equal(res.writableEnded, true)
  const body = json(res)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'bad-request')
  assert.match(body.message, /JSON/u)
  assert.equal(dispatched, false, 'a bad body must not reach dispatch')
})

test('package declares the minimum DSH that enforces route admission', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.2.3')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.version, '0.1.2')
})
