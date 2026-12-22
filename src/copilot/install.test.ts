import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { compareVersions, dataDirectory, downloadServer, findServer, platformPackage, readTar, safeTarget } from './install.ts'

/** A ustar archive of the given files, enough for the reader under test. */
function tar(files: { path: string; data: string; mode?: number }[]): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const header = Buffer.alloc(512)
    header.write(file.path, 0, 100, 'utf8')
    header.write(((file.mode ?? 0o644).toString(8).padStart(7, '0')) + '\0', 100, 8, 'ascii')
    header.write(Buffer.byteLength(file.data).toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    const body = Buffer.from(file.data)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

test('the platform package names GitHub publishes', () => {
  assert.equal(platformPackage('darwin', 'arm64'), '@github/copilot-language-server-darwin-arm64')
  assert.equal(platformPackage('win32', 'x64'), '@github/copilot-language-server-win32-x64')
  assert.equal(platformPackage('freebsd', 'x64'), null)
  assert.equal(platformPackage('linux', 'ia32'), null)
})

test('the data folder is the per-user application data folder', () => {
  assert.equal(dataDirectory('darwin', {}, '/Users/a'), '/Users/a/Library/Application Support/orca-autocomplete/copilot-language-server')
  assert.equal(dataDirectory('linux', { XDG_DATA_HOME: '/x' }, '/home/a'), '/x/orca-autocomplete/copilot-language-server')
  assert.equal(dataDirectory('linux', {}, '/home/a'), '/home/a/.local/share/orca-autocomplete/copilot-language-server')
  assert.equal(
    dataDirectory('win32', { LOCALAPPDATA: 'C:\\Local' }, 'C:\\Users\\a'),
    'C:\\Local\\orca-autocomplete\\copilot-language-server'
  )
})

test('versions compare by number, not by text', () => {
  assert.ok(compareVersions('1.580.3', '1.58.10') > 0)
  assert.equal(['1.9.0', '1.10.0', '1.2.0'].sort(compareVersions).at(-1), '1.10.0')
})

test('a tar archive gives its regular files with their modes', () => {
  const entries = readTar(tar([{ path: 'package/a', data: 'hello', mode: 0o755 }, { path: 'package/b.json', data: '{}' }]))
  assert.deepEqual(
    entries.map((e) => [e.path, e.mode, e.data.toString()]),
    [['package/a', 0o755, 'hello'], ['package/b.json', 0o644, '{}']]
  )
})

test('archive entries outside package/ or climbing out of the target are refused', () => {
  assert.equal(safeTarget('/t', 'package/bin/x'), join('/t', 'bin', 'x'))
  assert.equal(safeTarget('/t', 'other/x'), null)
  assert.equal(safeTarget('/t', 'package/../../etc/passwd'), null)
  assert.equal(safeTarget('/t', 'package/'), null)
})

test('an installed server on PATH comes before a downloaded one, and the newest download wins', async () => {
  const platform = process.platform
  const name = platform === 'win32' ? 'copilot-language-server.exe' : 'copilot-language-server'
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    for (const version of ['1.9.0', '1.10.0']) {
      mkdirSync(join(root, version))
      writeFileSync(join(root, version, name), '')
    }
    const downloaded = await findServer({ env: { PATH: join(root, 'absent') }, platform, dataDir: root })
    assert.deepEqual(downloaded, { command: join(root, '1.10.0', name), args: ['--stdio'], source: 'downloaded' })
    const onPath = await findServer({ env: { PATH: join(root, '1.9.0') }, platform, dataDir: root })
    assert.equal(onPath?.source, 'path')
    assert.equal(await findServer({ env: { PATH: join(root, 'absent') }, platform, dataDir: join(root, 'none') }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function registry(
  archive: Buffer,
  integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`,
  version = '1.2.3',
  platform = 'linux'
) {
  const asked: string[] = []
  const modes: RequestRedirect[] = []
  const fetch = async (url: string, init: RequestInit) => {
    asked.push(url)
    modes.push(init.redirect ?? 'follow')
    if (url.endsWith('/latest')) {
      const name = `copilot-language-server-${platform}-x64`
      return Response.json({ version, dist: { tarball: `https://registry.npmjs.org/@github/${name}/-/${name}-${version}.tgz`, integrity } })
    }
    return new Response(new Uint8Array(archive))
  }
  return { fetch, asked, modes }
}

test('a download is checked, unpacked into a folder named for its version, and left executable', async () => {
  const platform = process.platform
  const name = platform === 'win32' ? 'copilot-language-server.exe' : 'copilot-language-server'
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const archive = gzipSync(tar([{ path: `package/${name}`, data: '#!/bin/sh\n', mode: 0o755 }, { path: 'package/package.json', data: '{}' }]))
    const { fetch, asked, modes } = registry(archive, undefined, '1.2.3', platform)
    const result = await downloadServer({ fetch, platform, arch: 'x64', dataDir: root })
    assert.equal(result.version, '1.2.3')
    assert.equal(result.command, join(root, '1.2.3', name))
    assert.equal(readFileSync(result.command, 'utf8'), '#!/bin/sh\n')
    if (platform !== 'win32') assert.equal(statSync(result.command).mode & 0o111, 0o111)
    assert.equal(asked[0], `https://registry.npmjs.org/@github%2fcopilot-language-server-${platform}-x64/latest`)
    assert.deepEqual(modes, ['error', 'error'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a download that does not match the published checksum writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const archive = gzipSync(tar([{ path: 'package/copilot-language-server', data: 'x' }]))
    const { fetch } = registry(archive, `sha512-${createHash('sha512').update('different input').digest('base64')}`)
    await assert.rejects(downloadServer({ fetch, platform: 'linux', arch: 'x64', dataDir: root }), /checksum/)
    assert.equal(await findServer({ env: { PATH: '' }, platform: 'linux', dataDir: root }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('noncanonical version metadata does not start a download', async () => {
  const { fetch, asked } = registry(Buffer.alloc(0), undefined, '1.2')
  await assert.rejects(downloadServer({ fetch, platform: 'linux', arch: 'x64' }), /unexpected answer/)
  assert.equal(asked.length, 1)
})

test('a redirect response is rejected without following it', async () => {
  const fetch = async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    return new Response(null, { status: 302 })
  }
  await assert.rejects(downloadServer({ fetch, platform: 'linux', arch: 'x64' }), /redirected/)
})

test('metadata and streamed archives respect size limits without trusting headers', async () => {
  const { fetch } = registry(gzipSync(tar([{ path: 'package/example', data: 'small fixture' }])))
  const options = { fetch, platform: 'linux', arch: 'x64' }
  await assert.rejects(downloadServer({ ...options, limits: { metadata: 8 } }), /size limit/)
  await assert.rejects(downloadServer({ ...options, limits: { archive: 8 } }), /size limit/)
  await assert.rejects(downloadServer({ ...options, limits: { unpacked: 256 } }), { code: 'ERR_BUFFER_TOO_LARGE' })
})

test('the default archive limit accommodates the current official Linux package size and still has a ceiling', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const { fetch } = registry(gzipSync(tar([{ path: 'package/copilot-language-server', data: 'small fixture' }])))
    const withLength = (length: number) => async (url: string, init: RequestInit) => {
      const response = await fetch(url, init)
      if (!url.endsWith('/latest')) response.headers.set('content-length', String(length))
      return response
    }
    const options = { platform: 'linux', arch: 'x64', dataDir: root }
    assert.equal((await downloadServer({ ...options, fetch: withLength(144_303_552) })).version, '1.2.3')
    await assert.rejects(downloadServer({ ...options, fetch: withLength(161 * 1024 * 1024) }), /size limit/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an existing version is preserved and staging is cleaned up after a refused replacement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const installed = join(root, '1.2.3', 'copilot-language-server')
    mkdirSync(join(root, '1.2.3'))
    writeFileSync(installed, 'original')
    const { fetch } = registry(gzipSync(tar([{ path: 'package/copilot-language-server', data: 'replacement' }])))
    await assert.rejects(downloadServer({ fetch, platform: 'linux', arch: 'x64', dataDir: root }))
    assert.equal(readFileSync(installed, 'utf8'), 'original')
    assert.deepEqual(readdirSync(root), ['1.2.3'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
