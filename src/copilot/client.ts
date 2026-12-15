// Talks to GitHub's Copilot language server over stdio (LSP): starts it, keeps one document per editor file
// in step with it, asks for inline completions, and relays sign-in, shown and accepted. The server keeps its
// own sign-in (in ~/.config/github-copilot); this plugin never sees or stores a GitHub token.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RpcConnection } from '../lsp/jsonrpc.ts'
import { positionAt, type CopilotItem, type Position } from './convert.ts'
import type { ServerLaunch } from './install.ts'

/** What the panel shows about Copilot. */
export type CopilotAuth =
  | { state: 'missing' }
  | { state: 'starting' }
  | { state: 'signed-out' }
  | { state: 'signed-in'; user: string }
  | { state: 'no-access'; user: string }
  | { state: 'error'; message: string }

/** A device-flow sign-in in progress: the code to type at the address. */
export type SignIn = { userCode: string; verificationUri: string } | { alreadySignedIn: string }

export type ClientOptions = {
  find(): Promise<ServerLaunch | null>
  log(message: string): void
  onChange(auth: CopilotAuth): void
  editorVersion: string
  pluginVersion: string
  /** Test seam. */
  launch?: (server: ServerLaunch) => ChildProcessWithoutNullStreams
  initializeTimeoutMs?: number
}

type Connection = { rpc: RpcConnection; child: ChildProcessWithoutNullStreams }
type OpenDocument = { version: number; text: string }

const INITIALIZE_TIMEOUT_MS = 20_000
const STDERR_LINES_KEPT = 6
// Why a folder of its own that does not exist: the server learns only the text the plugin sends, never a real
// file it could read around, and a name per file type still tells it the language.
const VIRTUAL_ROOT = join(tmpdir(), 'orca-autocomplete-copilot')

/** The address the server knows an editor file by. */
export function uriFor(path: string): string {
  return pathToFileURL(join(VIRTUAL_ROOT, basename(path) || 'untitled')).href
}

/** Tabs or spaces, and how many, from the first indented line; what Copilot indents its answer with. */
export function indentOf(text: string): { tabSize: number; insertSpaces: boolean } {
  const indented = /^([ \t]+)\S/m.exec(text)?.[1]
  if (indented?.startsWith('\t')) {
    return { tabSize: 4, insertSpaces: false }
  }
  const width = indented?.length ?? 4
  return { tabSize: width === 2 || width === 8 ? width : 4, insertSpaces: true }
}

function authFrom(result: unknown): CopilotAuth {
  const { status, user } = (result ?? {}) as { status?: unknown; user?: unknown }
  const name = typeof user === 'string' ? user : ''
  if (status === 'OK' || status === 'AlreadySignedIn' || status === 'MaybeOk') {
    return { state: 'signed-in', user: name }
  }
  if (status === 'NotAuthorized') {
    return { state: 'no-access', user: name }
  }
  return { state: 'signed-out' }
}

function launchDefault(server: ServerLaunch): ChildProcessWithoutNullStreams {
  return spawn(server.command, server.args, { windowsHide: true, env: process.env })
}

export class CopilotClient {
  auth: CopilotAuth = { state: 'starting' }
  private connection: Connection | null = null
  private starting: Promise<Connection | null> | null = null
  private readonly documents = new Map<string, OpenDocument>()
  private focused = ''
  private stopped = false
  private readonly options: ClientOptions

  constructor(options: ClientOptions) {
    this.options = options
  }

  private setAuth(auth: CopilotAuth): void {
    if (JSON.stringify(auth) !== JSON.stringify(this.auth)) {
      this.auth = auth
      this.options.onChange(auth)
    }
  }

  /** The running server, started on first use; null when none is installed or it could not start. */
  start(): Promise<Connection | null> {
    if (this.connection) {
      return Promise.resolve(this.connection)
    }
    this.starting ??= this.launch().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async launch(): Promise<Connection | null> {
    const server = await this.options.find()
    if (!server) {
      this.setAuth({ state: 'missing' })
      return null
    }
    this.setAuth({ state: 'starting' })
    this.stopped = false
    const child = (this.options.launch ?? launchDefault)(server)
    const stderr: string[] = []
    let exited: ((reason: string) => void) | null = null
    const exit = new Promise<string>((resolve) => (exited = resolve))
    const rpc = new RpcConnection((frame) => child.stdin.write(frame), {
      onRequest: (method, params) => this.answer(method, params),
      onNotification: (method, params) => this.notified(method, params)
    })
    child.stdout.on('data', (chunk: Buffer) => rpc.feed(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean))
      stderr.splice(0, Math.max(0, stderr.length - STDERR_LINES_KEPT))
    })
    child.stdin.on('error', () => undefined)
    const finish = (reason: string): void => {
      rpc.close(reason)
      if (this.connection?.child === child) {
        this.connection = null
        this.documents.clear()
        this.focused = ''
      }
      // Why not when stopped on purpose: switching provider or closing the worker is not worth a log line.
      if (!this.stopped) {
        this.options.log(`Copilot language server ${reason}${stderr.length ? `: ${stderr.join(' | ')}` : ''}`)
      }
      exited?.(reason)
    }
    child.on('error', (error) => finish(`could not start: ${error.message}`))
    child.on('exit', (code) => finish(`stopped (code ${code ?? 'unknown'})`))

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('it did not answer in time')), this.options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS).unref()
    )
    try {
      await Promise.race([
        rpc.request('initialize', {
          processId: process.pid,
          workspaceFolders: [],
          capabilities: { workspace: { workspaceFolders: true }, window: { showDocument: { support: true } } },
          initializationOptions: {
            editorInfo: { name: 'Orca', version: this.options.editorVersion },
            editorPluginInfo: { name: 'orca-autocomplete', version: this.options.pluginVersion }
          }
        }),
        exit.then((reason) => Promise.reject(new Error(reason))),
        timeout
      ])
    } catch (error) {
      child.kill()
      const message = error instanceof Error ? error.message : String(error)
      this.setAuth({ state: 'error', message: `The Copilot language server ${message}${stderr.length ? `: ${stderr.at(-1)}` : ''}` })
      return null
    }
    rpc.notify('initialized', {})
    rpc.notify('workspace/didChangeConfiguration', { settings: {} })
    this.connection = { rpc, child }
    void exit.then(() => {
      if (!this.connection && !this.stopped) {
        this.setAuth({ state: 'error', message: 'The Copilot language server stopped. It starts again on the next suggestion.' })
      }
    })
    await this.refresh()
    return this.connection
  }

  /** Requests the server makes of the editor. */
  private answer(method: string, params: unknown): unknown {
    if (method === 'workspace/configuration') {
      const items = (params as { items?: unknown[] } | null)?.items ?? []
      return items.map(() => null)
    }
    if (method === 'window/showDocument') {
      // Why claim it was shown: the panel offers the sign-in page as a link the person presses, so the
      // server must not open a browser on its own.
      return { success: true }
    }
    return null
  }

  private notified(method: string, params: unknown): void {
    if (method === 'didChangeStatus/v2') {
      const statuses = (params as { statuses?: { category?: string; result?: unknown }[] } | null)?.statuses ?? []
      const auth = statuses.find((status) => status.category === 'auth')
      if (auth?.result) {
        this.setAuth(authFrom(auth.result))
      }
    } else if (method === 'didChangeStatus') {
      const { kind } = (params ?? {}) as { kind?: string }
      // Why ask: an `Error` kind is how the server says the sign-in went away; a recovery reads as `Normal`.
      if ((kind === 'Error' && this.auth.state === 'signed-in') || (kind === 'Normal' && this.auth.state !== 'signed-in')) {
        void this.refresh()
      }
    }
  }

  /** Asks the server who is signed in. */
  async refresh(): Promise<CopilotAuth> {
    const connection = this.connection ?? (await this.start())
    if (!connection) {
      return this.auth
    }
    try {
      this.setAuth(authFrom(await connection.rpc.request('checkStatus', {})))
    } catch (error) {
      this.setAuth({ state: 'error', message: error instanceof Error ? error.message : String(error) })
    }
    return this.auth
  }

  /**
   * Starts GitHub's device flow: the person types the code at the address. The server waits for them in the
   * background (up to the code's expiry) and the new state arrives through `onChange`.
   */
  async signIn(): Promise<SignIn> {
    const connection = await this.start()
    if (!connection) {
      throw new Error(this.auth.state === 'error' ? this.auth.message : 'The Copilot language server is not installed.')
    }
    const answer = (await connection.rpc.request('signIn', {})) as {
      status?: string
      user?: string
      userCode?: string
      verificationUri?: string
      command?: { command: string; arguments?: unknown[] }
    }
    if (answer.status === 'AlreadySignedIn' || !answer.userCode) {
      await this.refresh()
      return { alreadySignedIn: answer.user ?? (this.auth.state === 'signed-in' ? this.auth.user : '') }
    }
    if (answer.command) {
      const { command, arguments: args = [] } = answer.command
      void connection.rpc
        .request('workspace/executeCommand', { command, arguments: args })
        .catch((error: unknown) => this.options.log(`Copilot sign-in did not finish: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => void this.refresh())
    }
    return { userCode: answer.userCode, verificationUri: answer.verificationUri ?? 'https://github.com/login/device' }
  }

  async signOut(): Promise<void> {
    const connection = await this.start()
    if (connection) {
      await connection.rpc.request('signOut', {}).catch(() => undefined)
      await this.refresh()
    }
  }

  /** Opens the document, or brings the server's copy up to date, as one edit over its whole old text. */
  private sync(rpc: RpcConnection, uri: string, languageId: string, text: string): number {
    const open = this.documents.get(uri)
    if (!open) {
      this.documents.set(uri, { version: 1, text })
      rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } })
    } else if (open.text !== text) {
      const end = positionAt(open.text, open.text.length)
      open.version += 1
      rpc.notify('textDocument/didChange', {
        textDocument: { uri, version: open.version },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end }, text }]
      })
      open.text = text
    }
    if (this.focused !== uri) {
      this.focused = uri
      rpc.notify('textDocument/didFocus', { textDocument: { uri } })
    }
    return this.documents.get(uri)?.version ?? 1
  }

  /** The first inline completion for a position in a document, or null. */
  async complete(
    request: { path: string; languageId: string; text: string; position: Position },
    signal: AbortSignal
  ): Promise<CopilotItem | null> {
    const connection = await this.start()
    if (!connection || this.auth.state !== 'signed-in') {
      return null
    }
    signal.throwIfAborted()
    const uri = uriFor(request.path)
    const version = this.sync(connection.rpc, uri, request.languageId, request.text)
    const answer = (await connection.rpc.request(
      'textDocument/inlineCompletion',
      {
        textDocument: { uri, version },
        position: request.position,
        context: { triggerKind: 2 },
        formattingOptions: indentOf(request.text)
      },
      signal
    )) as { items?: CopilotItem[] } | CopilotItem[] | null
    const items = Array.isArray(answer) ? answer : (answer?.items ?? [])
    return items[0] ?? null
  }

  /** The item was drawn as gray text. */
  shown(item: CopilotItem): void {
    this.connection?.rpc.notify('textDocument/didShowCompletion', { item })
  }

  /** The whole item was accepted: run the command it came with, which is how Copilot counts it. */
  accepted(item: CopilotItem): void {
    const command = item.command
    if (command && this.connection) {
      void this.connection.rpc
        .request('workspace/executeCommand', { command: command.command, arguments: command.arguments ?? [] })
        .catch(() => undefined)
    }
  }

  /** Part of the item was accepted; `length` counts from the start of its text, as Copilot wants. */
  partiallyAccepted(item: CopilotItem, length: number): void {
    this.connection?.rpc.notify('textDocument/didPartiallyAcceptCompletion', { item, acceptedLength: length })
  }

  dispose(): void {
    const connection = this.connection
    this.connection = null
    this.stopped = true
    // Why without telling: nothing runs now, and the next start reports what it finds as a change.
    this.auth = { state: 'starting' }
    this.documents.clear()
    this.focused = ''
    if (connection) {
      void connection.rpc.request('shutdown', null).catch(() => undefined)
      connection.rpc.notify('exit', null)
      connection.rpc.close('stopped')
      connection.child.kill()
    }
  }
}
