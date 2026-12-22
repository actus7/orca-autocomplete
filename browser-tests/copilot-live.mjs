// A live check of the GitHub Copilot provider, by hand, on a computer signed in to Copilot:
//
//   node browser-tests/copilot-live.mjs [--out copilot.png]
//
// Runs the worker (src/main.ts) in Node with Copilot as the provider, so it starts GitHub's real Copilot
// language server (on PATH, or the one the panel downloaded), and the editor's ghost-text code in a headless
// Chrome whose requests go to that worker. Types a Python function, waits for Copilot's gray suggestion, saves
// a screenshot, then accepts a word and the rest. It sends the demo text to GitHub Copilot; nothing else.
// Not part of `npm run test:browser`, which must not need an account.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import activate, { deactivate } from '../src/main.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const out = resolve(process.argv[process.argv.indexOf('--out') + 1] && process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'copilot-live.png')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const chrome = process.env.CHROME_PATH ?? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
if (!chrome) {
  console.log('needs Chrome: set CHROME_PATH')
  process.exit(1)
}

// The worker, with an in-memory Orca: Copilot is the provider, and every log line is printed.
const handlers = new Map()
const settings = { enabled: true, format: 'copilot', baseUrl: '', model: '', maxTokens: 96 }
const store = new Map()
const nothing = { dispose() {} }
await activate({
  api: { major: 0, minor: 0 },
  events: { on: () => nothing },
  panels: { handle: (name, fn) => (handlers.set(name, fn), nothing), post: () => undefined },
  commands: { register: () => nothing },
  host: { call: async (method) => (method === 'workspace.list' ? { workspaces: [] } : method === 'editor.readTypography' ? Promise.reject(new Error('none')) : undefined) },
  settings: { get: async (key) => (key === undefined ? settings : settings[key]), set: async (k, v) => void (settings[k] = v), onDidChange: () => nothing },
  storage: { get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v), delete: async (k) => void store.delete(k), onDidChange: () => nothing },
  secrets: { get: async () => null, set: async () => undefined, delete: async () => undefined },
  log: (message) => console.log(`  worker: ${message}`)
})
const status = await handlers.get('copilot.status')({})
console.log('copilot:', JSON.stringify(status))
if (status.auth.state !== 'signed-in') {
  console.log('Sign in first: pick GitHub Copilot in the Autocomplete panel.')
  deactivate()
  process.exit(1)
}

// The page's `orca.plugin.request` lands here.
const bridge = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', async () => {
    res.setHeader('access-control-allow-origin', '*')
    if (req.method !== 'POST') return res.end()
    const { name, input } = JSON.parse(body)
    const handler = handlers.get(name)
    res.end(JSON.stringify(handler ? await handler(input ?? {}) : {}))
  })
}).listen(0, '127.0.0.1')
await new Promise((r) => bridge.once('listening', r))
const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`

const work = mkdtempSync(join(tmpdir(), 'orca-autocomplete-copilot-'))
await build({ entryPoints: [join(here, 'copilot-page.ts')], bundle: true, format: 'iife', outfile: join(work, 'page.js'), loader: { '.ttf': 'dataurl' }, logLevel: 'warning', absWorkingDir: join(here, '..') })
writeFileSync(join(work, 'page.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="page.css"></head><body style="margin:0;background:#1e1e1e"><div id="root" style="width:900px;height:260px"></div><script src="page.js"></script></body></html>')
const port = 9300 + Math.floor(Math.random() * 500)
const browser = spawn(chrome, [`--remote-debugging-port=${port}`, '--headless=new', '--disable-gpu', '--no-first-run', '--window-size=900,260', `--user-data-dir=${join(work, 'profile')}`, 'about:blank'], { stdio: 'ignore' })

try {
  let target
  for (let i = 0; i < 40 && !target; i += 1) {
    await sleep(250)
    target = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURI(`${pathToFileURL(join(work, 'page.html')).href}?bridge=${bridgeUrl}`)}`, { method: 'PUT' }).then((r) => r.json()).catch(() => null)
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => (socket.onopen = r))
  let next = 0
  const waiting = new Map()
  socket.onmessage = (m) => {
    const data = JSON.parse(m.data)
    waiting.get(data.id)?.(data)
  }
  const send = (method, params = {}) => new Promise((r) => { const id = (next += 1); waiting.set(id, r); socket.send(JSON.stringify({ id, method, params })) })
  const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.result?.value
  for (let i = 0; i < 40 && !(await ev('typeof __editor !== "undefined"')); i += 1) await sleep(250)

  await ev(`__editor.setValue("import math\\n\\n\\ndef circle_area(radius: float) -> float:\\n    \\"\\"\\"Area of a circle with the given radius.\\"\\"\\"\\n    "); __editor.setPosition({ lineNumber: 6, column: 5 }); __editor.focus(); 1`)
  await sleep(300)
  for (const letter of 'return ') {
    await ev(`__editor.trigger("live", "type", { text: ${JSON.stringify(letter)} }); 1`)
    await sleep(60)
  }
  // Why ask explicitly: a headless page has no real keystrokes, which is what makes Monaco ask by itself.
  await ev('__editor.trigger("live", "editor.action.inlineSuggest.trigger", {}); 1')
  let ghost = ''
  for (let i = 0; i < 40 && !ghost; i += 1) {
    await sleep(250)
    ghost = await ev('document.querySelector(".ghost-text, .ghost-text-decoration")?.textContent ?? ""')
  }
  const asked = JSON.parse(await ev('JSON.stringify(__log.filter(([n]) => n === "completion.ask").map(([, , a]) => a))'))
  console.log('editor shows gray text:', JSON.stringify(ghost))
  console.log('completion.ask answers:', JSON.stringify(asked))
  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 900, height: 260, scale: 1 } })
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'))
  console.log('screenshot:', out)
  await ev('__editor.trigger("live", "editor.action.inlineSuggest.acceptNextWord", {}); 1')
  await sleep(500)
  await ev('__editor.trigger("live", "editor.action.inlineSuggest.commit", {}); 1')
  await sleep(500)
  console.log('after a word, then the rest:', JSON.stringify((await ev('__editor.getValue()')).split('\n').at(-1)))
  console.log('reported:', JSON.stringify(JSON.parse(await ev('JSON.stringify(__log.filter(([n]) => n === "metrics.event").map(([, i]) => i))'))))
  console.log('status:', JSON.stringify(await handlers.get('status.get')({})))
  socket.close()
} finally {
  browser.kill()
  bridge.close()
  deactivate()
  await sleep(300)
  rmSync(work, { recursive: true, force: true })
}
process.exit(0)
