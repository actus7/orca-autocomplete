// A stand-in for GitHub's Copilot language server in the client's tests: it signs in with a device code,
// completes `return ` with the whole line, keeps the documents it is sent and records what it heard.
import { RpcConnection } from '../../lsp/jsonrpc.ts'

let signedIn = process.argv.includes('--signed-in')
const documents = new Map<string, string>()
const heard: { method: string; params: unknown }[] = []

const connection = new RpcConnection((frame) => process.stdout.write(frame), {
  async onRequest(method, params) {
    heard.push({ method, params })
    if (method === 'initialize') {
      return { capabilities: { inlineCompletionProvider: {} } }
    }
    if (method === 'checkStatus') {
      return signedIn ? { status: 'OK', user: 'octocat' } : { status: 'NotSignedIn' }
    }
    if (method === 'signIn') {
      return signedIn
        ? { status: 'AlreadySignedIn', user: 'octocat' }
        : { status: 'PromptUserDeviceFlow', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', command: { command: 'github.copilot.finishDeviceFlow', arguments: [] } }
    }
    if (method === 'workspace/executeCommand') {
      const { command } = params as { command: string }
      if (command === 'github.copilot.finishDeviceFlow') {
        // The real server opens the page through the editor; the client must claim it did.
        const shown = await connection.request('window/showDocument', { uri: 'https://github.com/login/device', external: true })
        heard.push({ method: 'showDocument answered', params: shown })
        signedIn = true
        connection.notify('didChangeStatus/v2', { statuses: [{ category: 'auth', result: { status: 'OK', user: 'octocat' } }] })
      }
      return null
    }
    if (method === 'signOut') {
      signedIn = false
      return { status: 'NotSignedIn' }
    }
    if (method === 'textDocument/inlineCompletion') {
      const p = params as { textDocument: { uri: string }; position: { line: number; character: number } }
      const text = documents.get(p.textDocument.uri) ?? ''
      const line = text.split('\n')[p.position.line] ?? ''
      if (line.includes('slow')) {
        await new Promise((resolve) => setTimeout(resolve, 5000))
      }
      return {
        items: [
          {
            insertText: `${line.slice(0, p.position.character)}a + b`,
            range: { start: { line: p.position.line, character: 0 }, end: p.position },
            command: { title: 'Completion Accepted', command: 'github.copilot.didAcceptCompletionItem', arguments: ['id-1'] }
          }
        ]
      }
    }
    if (method === 'debug/heard') {
      return { heard, documents: Object.fromEntries(documents) }
    }
    return null
  },
  onNotification(method, params) {
    heard.push({ method, params })
    const p = params as { textDocument: { uri: string; text?: string }; contentChanges?: { text: string }[] }
    if (method === 'textDocument/didOpen') {
      documents.set(p.textDocument.uri, p.textDocument.text ?? '')
    } else if (method === 'textDocument/didChange') {
      documents.set(p.textDocument.uri, p.contentChanges?.[0]?.text ?? '')
    } else if (method === 'exit') {
      process.exit(0)
    }
  }
})

process.stdin.on('data', (chunk: Buffer) => connection.feed(chunk))
