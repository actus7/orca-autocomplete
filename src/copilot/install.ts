// Finding GitHub's Copilot language server on this computer, or fetching GitHub's own build of it.
//
// The server is GitHub's: the npm package @github/copilot-language-server, whose platform packages
// (@github/copilot-language-server-darwin-arm64 ...) hold one self-contained executable that needs no
// Node.js. When none is installed, the panel offers to download that package from the npm registry; its
// SHA-512 is checked against the registry's before anything is written.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, normalize, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { findExecutable } from '../lsp/servers.ts'

export const SERVER_COMMAND = 'copilot-language-server'
const REGISTRY = 'https://registry.npmjs.org'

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
  const base =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'))
        : (env.XDG_DATA_HOME ?? join(home, '.local', 'share'))
  return join(base, 'orca-autocomplete', 'copilot-language-server')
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
  const versions = await readdir(root).catch(() => [] as string[])
  for (const version of versions.filter((name) => /^\d+\.\d+\.\d+/.test(name)).sort(compareVersions).reverse()) {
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
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      break
    }
    const size = Number.parseInt(text(offset + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(header[156] || 48)
    const prefix = text(offset + 345, 155)
    const name = longName ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100))
    longName = null
    const dataStart = offset + 512
    const data = archive.subarray(dataStart, dataStart + size)
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '')
    } else if (type === '0' || type === '\0' || type === '7') {
      entries.push({ path: name, mode: Number.parseInt(text(offset + 100, 8).trim() || '644', 8), data: Buffer.from(data) })
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

/** The path of an archive entry under `package/` inside `target`, or null for anything that would land elsewhere. */
export function safeTarget(target: string, entryPath: string): string | null {
  if (!entryPath.startsWith('package/')) {
    return null
  }
  const relative = normalize(entryPath.slice('package/'.length))
  if (!relative || relative === '.' || relative.startsWith('..') || relative.startsWith(sep) || /^[a-zA-Z]:/.test(relative)) {
    return null
  }
  return join(target, relative)
}

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>

export type DownloadResult = { version: string; command: string }

/**
 * Downloads GitHub's server for this computer from the npm registry, checks it against the registry's
 * SHA-512, and unpacks it into the data folder. Only registry.npmjs.org is ever contacted.
 */
export async function downloadServer(
  options: { fetch?: Fetch; platform?: string; arch?: string; dataDir?: string; signal?: AbortSignal } = {}
): Promise<DownloadResult> {
  const platform = options.platform ?? process.platform
  const name = platformPackage(platform, options.arch ?? process.arch)
  if (!name) {
    throw new Error(`GitHub publishes no Copilot language server for ${platform}-${options.arch ?? process.arch}`)
  }
  const get: Fetch = options.fetch ?? ((url) => fetch(url, { signal: options.signal }))
  const meta = await get(`${REGISTRY}/${name.replace('/', '%2f')}/latest`)
  if (!meta.ok) {
    throw new Error(`the npm registry answered HTTP ${meta.status}`)
  }
  const info = (await meta.json()) as { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } }
  const version = String(info.version ?? '')
  const tarball = String(info.dist?.tarball ?? '')
  const integrity = String(info.dist?.integrity ?? '')
  if (!/^\d+\.\d+\.\d+/.test(version) || new URL(tarball).origin !== REGISTRY || !integrity.startsWith('sha512-')) {
    throw new Error('the npm registry gave an unexpected answer')
  }
  const response = await get(tarball)
  if (!response.ok) {
    throw new Error(`the download answered HTTP ${response.status}`)
  }
  const archive = Buffer.from(await response.arrayBuffer())
  const digest = `sha512-${createHash('sha512').update(archive).digest('base64')}`
  if (digest !== integrity) {
    throw new Error('the download does not match the checksum the npm registry publishes')
  }
  const root = options.dataDir ?? dataDirectory(platform)
  const target = join(root, version)
  const staging = `${target}.partial-${process.pid}`
  await rm(staging, { recursive: true, force: true })
  try {
    for (const entry of readTar(gunzipSync(archive))) {
      const path = safeTarget(staging, entry.path)
      if (path) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, entry.data)
        await chmod(path, entry.mode & 0o755)
      }
    }
    const command = join(staging, executableName(platform))
    if (!existsSync(command)) {
      throw new Error('the package holds no server executable')
    }
    await rm(target, { recursive: true, force: true })
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return { version, command: join(target, executableName(platform)) }
}
