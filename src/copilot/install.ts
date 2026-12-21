// Finding GitHub's Copilot language server on this computer, or fetching GitHub's own build of it.
//
// The server is GitHub's: the npm package @github/copilot-language-server, whose platform packages
// (@github/copilot-language-server-darwin-arm64 ...) hold one self-contained executable that needs no
// Node.js. When none is installed, the panel offers to download that package from the npm registry; its
// SHA-512 is checked against the registry's before anything is written.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { findExecutable } from '../lsp/servers.ts'

export const SERVER_COMMAND = 'copilot-language-server'
const REGISTRY = 'https://registry.npmjs.org'
// Copilot 1.582.0 for Linux x64 is about 138 MiB compressed and 183 MiB unpacked.
// Allow the official binary with some headroom while still bounding download and decompression.
const LIMITS = { metadata: 256 * 1024, archive: 160 * 1024 * 1024, unpacked: 224 * 1024 * 1024 }
const MAX_ENTRIES = 4096

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/.test(value)
}

export type ServerLaunch = { command: string; args: string[]; source: 'path' | 'downloaded' }

/** The npm package that holds the server's executable for this computer, or null when GitHub builds none. */
export function platformPackage(platform: string = process.platform, arch: string = process.arch): string | null {
  const known = ['darwin', 'linux', 'win32'].includes(platform) && ['x64', 'arm64'].includes(arch)
  return known ? `@github/copilot-language-server-${platform}-${arch}` : null
}

/** Where a downloaded server is kept: the per-user application data folder, outside the plugin's own files. */
export function dataDirectory(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  const joinForPlatform = platform === 'win32' ? win32.join : posix.join
  const base =
    platform === 'darwin'
      ? joinForPlatform(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (env.LOCALAPPDATA ?? joinForPlatform(home, 'AppData', 'Local'))
        : (env.XDG_DATA_HOME ?? joinForPlatform(home, '.local', 'share'))
  return joinForPlatform(base, 'orca-autocomplete', 'copilot-language-server')
}

const executableName = (platform: string): string => (platform === 'win32' ? `${SERVER_COMMAND}.exe` : SERVER_COMMAND)

/**
 * How to start the server: one the person installed (on PATH, as `npm install -g` or Homebrew put it)
 * comes first, then one this plugin downloaded before. Null when there is neither.
 */
export async function findServer(
  options: { env?: NodeJS.ProcessEnv; platform?: string; dataDir?: string; exists?: (path: string) => boolean } = {}
): Promise<ServerLaunch | null> {
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const installed = findExecutable(SERVER_COMMAND, options.env ?? process.env, platform, exists)
  if (installed) {
    return { command: installed, args: ['--stdio'], source: 'path' }
  }
  const root = options.dataDir ?? dataDirectory(platform)
  // Why the newest folder: a download lands in a folder named for its version, and an older one may remain.
  const versions = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const version of versions.filter((entry) => entry.isDirectory() && isVersion(entry.name)).map((entry) => entry.name).sort(compareVersions).reverse()) {
    const candidate = join(root, version, executableName(platform))
    if (exists(candidate)) {
      return { command: candidate, args: ['--stdio'], source: 'downloaded' }
    }
  }
  return null
}

export function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) {
      return (x[i] ?? 0) - (y[i] ?? 0)
    }
  }
  return 0
}

type TarEntry = { path: string; mode: number; data: Buffer }

/** The regular files of a tar archive (ustar, as npm writes it). Links and special files are skipped. */
export function readTar(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  const text = (start: number, length: number): string => {
    const raw = archive.subarray(start, start + length)
    const end = raw.indexOf(0)
    return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
  }
  let offset = 0
  let longName: string | null = null
  let count = 0
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      break
    }
    if (++count > MAX_ENTRIES) throw new Error('the archive has too many entries')
    const sizeField = text(offset + 124, 12).trim()
    if (!/^[0-7]+$/.test(sizeField)) throw new Error('the archive has an invalid entry size')
    const size = Number.parseInt(sizeField, 8)
    const type = String.fromCharCode(header[156] || 48)
    const prefix = text(offset + 345, 155)
    const name = longName ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100))
    longName = null
    const dataStart = offset + 512
    const next = dataStart + Math.ceil(size / 512) * 512
    if (next > archive.length) throw new Error('the archive has a truncated entry')
    const data = archive.subarray(dataStart, dataStart + size)
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '')
    } else if (type === '0' || type === '\0' || type === '7') {
      entries.push({ path: name, mode: Number.parseInt(text(offset + 100, 8).trim() || '644', 8), data })
    }
    offset = next
  }
  return entries
}

/** The path of an archive entry under `package/` inside `target`, or null for anything that would land elsewhere. */
export function safeTarget(target: string, entryPath: string): string | null {
  if (!entryPath.startsWith('package/')) return null
  const parts = entryPath.slice('package/'.length).split('/')
  // Reject ambiguous path components on all platforms, not only on the host running the test.
  if (parts.length > 32 || parts.some((part) => !part || /[\\:\x00-\x1f<>?"|*]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return null
  return join(target, ...parts)
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** Bound the streamed response even when the server omits or misstates Content-Length. */
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const length = response.headers.get('content-length')
  if (length !== null && Number(length) > limit) {
    await response.body?.cancel().catch(() => {})
    throw new Error('the registry response exceeds its size limit')
  }
  if (!response.body) throw new Error('the registry response is empty')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        throw new Error('the registry response exceeds its size limit')
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
    return Buffer.concat(chunks, total)
  } finally {
    reader.releaseLock()
  }
}

export type DownloadResult = { version: string; command: string }

/** Downloads and verifies the platform package using only npm's registry. */
export async function downloadServer(
  options: {
    fetch?: Fetch
    platform?: string
    arch?: string
    dataDir?: string
    signal?: AbortSignal
    limits?: Partial<typeof LIMITS>
  } = {}
): Promise<DownloadResult> {
  const platform = options.platform ?? process.platform
  const name = platformPackage(platform, options.arch ?? process.arch)
  if (!name) {
    throw new Error(`GitHub publishes no Copilot language server for ${platform}-${options.arch ?? process.arch}`)
  }
  const deadline = AbortSignal.timeout(120_000)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  const fetcher = options.fetch ?? fetch
  const get = async (url: string) => {
    const response = await fetcher(url, { signal, redirect: 'error' })
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {})
      throw new Error('the npm registry unexpectedly redirected the request')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`the npm registry answered HTTP ${response.status}`)
    }
    return response
  }
  const cap = (key: keyof typeof LIMITS) => Math.min(LIMITS[key], options.limits?.[key] ?? LIMITS[key])
  const meta = await get(`${REGISTRY}/${name.replace('/', '%2f')}/latest`)
  const info = JSON.parse((await readBounded(meta, cap('metadata'))).toString('utf8')) as {
    version?: unknown
    dist?: { tarball?: unknown; integrity?: unknown }
  } | null
  const version = info?.version
  const tarball = info?.dist?.tarball
  const integrity = info?.dist?.integrity
  let url: URL | null = null
  if (typeof tarball === 'string') {
    try { url = new URL(tarball) } catch { /* reported with the other invalid metadata */ }
  }
  const packageName = name.slice(name.indexOf('/') + 1)
  if (!isVersion(version) || !url || url.origin !== REGISTRY || url.username || url.password || url.hash || url.search ||
      url.pathname !== `/${name}/-/${packageName}-${version}.tgz` ||
      typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error('the npm registry gave an unexpected answer')
  }
  const archive = await readBounded(await get(url.href), cap('archive'))
  const digest = `sha512-${createHash('sha512').update(archive).digest('base64')}`
  if (digest !== integrity) {
    throw new Error('the download does not match the checksum the npm registry publishes')
  }

  const entries = readTar(gunzipSync(archive, { maxOutputLength: cap('unpacked') }))
  const root = options.dataDir ?? dataDirectory(platform)
  const target = join(root, version)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(root, '.partial-'))
  try {
    for (const entry of entries) {
      const path = safeTarget(staging, entry.path)
      if (!path) continue
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, entry.data, { flag: 'wx', mode: entry.mode & 0o755 })
    }
    const executable = await lstat(join(staging, executableName(platform))).catch(() => null)
    if (!executable?.isFile()) {
      throw new Error('the package holds no server executable')
    }
    // A failed update or competing installer cannot erase an installed executable.
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return { version, command: join(target, executableName(platform)) }
}
