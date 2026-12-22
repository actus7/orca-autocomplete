import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { CopilotClient, indentOf, uriFor, type CopilotAuth } from './client.ts'
import { documentFor } from './convert.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-copilot.ts', import.meta.url))

function setup(options: { signedIn?: boolean; missing?: boolean } = {}) {
  const changes: CopilotAuth[] = []
  const client = new CopilotClient({
    find: async () => (options.missing ? null : { command: process.execPath, args: [FAKE], source: 'path' }),
    launch: () => spawn(process.execPath, [FAKE, ...(options.signedIn ? ['--signed-in'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] }),
    log: () => undefined,
    onChange: (auth) => void changes.push(auth),
    editorVersion: 'test',
    pluginVersion: 'test',
    initializeTimeoutMs: 8000
  })
  const heard = async () => {
    const rpc = (client as unknown as { connection: { rpc: { request(m: string, p: unknown): Promise<unknown> } } }).connection.rpc
    return (await rpc.request('debug/heard', {})) as { heard: { method: string; params: unknown }[]; documents: Record<string, string> }
  }
  return { client, changes, heard }
}

const until = async (condition: () => boolean, ms = 4000): Promise<void> => {
  const end = Date.now() + ms
  while (!condition() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(condition(), 'timed out waiting')
}

const ask = (prefix: string, suffix = '\n') => {
  const doc = documentFor(prefix, suffix)
  return { path: 'untitled.py', languageId: 'python', text: doc.text, position: doc.position }
}

test('with no server installed, the state says so and nothing is asked', async () => {
  const { client } = setup({ missing: true })
  assert.equal(await client.complete(ask('x = '), AbortSignal.timeout(1000)), null)
  assert.deepEqual(client.auth, { state: 'missing' })
})

test('a signed-in server completes the document it was sent, and hears shown and accepted', async () => {
  const { client, heard } = setup({ signedIn: true })
  try {
    const item = await client.complete(ask('def add(a, b):\n    return '), AbortSignal.timeout(4000))
    assert.deepEqual(client.auth, { state: 'signed-in', user: 'octocat' })
    assert.equal(item?.insertText, '    return a + b')
    // A second ask on changed text is one edit over the old text, not a second open.
    await client.complete(ask('def add(a, b):\n    """Sum."""\n    return '), AbortSignal.timeout(4000))
    client.shown(item!)
    client.partiallyAccepted(item!, 13)
    client.accepted(item!)
    const { heard: log, documents } = await heard()
    const methods = log.map((entry) => entry.method)
    assert.equal(methods.filter((m) => m === 'textDocument/didOpen').length, 1)
    assert.ok(methods.includes('textDocument/didChange'))
    assert.ok(methods.includes('textDocument/didFocus'))
    assert.ok(methods.includes('textDocument/didShowCompletion'))
    assert.deepEqual(log.find((e) => e.method === 'textDocument/didPartiallyAcceptCompletion')?.params, { item, acceptedLength: 13 })
    assert.deepEqual(log.find((e) => e.method === 'workspace/executeCommand')?.params, {
      command: 'github.copilot.didAcceptCompletionItem',
      arguments: ['id-1']
    })
    assert.equal(documents[uriFor('untitled.py')], 'def add(a, b):\n    """Sum."""\n    return \n')
  } finally {
    client.dispose()
  }
})

test('a slow answer is cancelled when the signal fires, and reads as a timeout', async () => {
  const { client, heard } = setup({ signedIn: true })
  try {
    await client.refresh()
    await assert.rejects(client.complete(ask('slow = '), AbortSignal.timeout(300)), (error: Error) => error.name === 'TimeoutError')
    const { heard: log } = await heard()
    assert.ok(log.some((entry) => entry.method === '$/cancelRequest'))
  } finally {
    client.dispose()
  }
})

test('signing in gives the device code, and the server finishes the flow without opening a browser itself', async () => {
  const { client, changes, heard } = setup()
  try {
    assert.deepEqual(await client.refresh(), { state: 'signed-out' })
    assert.equal(await client.complete(ask('x = '), AbortSignal.timeout(1000)), null)
    const started = await client.signIn()
    assert.deepEqual(started, { userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' })
    await until(() => client.auth.state === 'signed-in')
    assert.deepEqual(changes.at(-1), { state: 'signed-in', user: 'octocat' })
    const { heard: log } = await heard()
    assert.deepEqual(log.find((e) => e.method === 'showDocument answered')?.params, { success: true })
    assert.deepEqual(await client.signIn(), { alreadySignedIn: 'octocat' })
    await client.signOut()
    assert.deepEqual(client.auth, { state: 'signed-out' })
  } finally {
    client.dispose()
  }
})

test('the indentation sent is the one the text uses', () => {
  assert.deepEqual(indentOf('def a():\n    pass'), { tabSize: 4, insertSpaces: true })
  assert.deepEqual(indentOf('if x {\n  y\n}'), { tabSize: 2, insertSpaces: true })
  assert.deepEqual(indentOf('func a() {\n\treturn\n}'), { tabSize: 4, insertSpaces: false })
  assert.deepEqual(indentOf('x = 1'), { tabSize: 4, insertSpaces: true })
})
