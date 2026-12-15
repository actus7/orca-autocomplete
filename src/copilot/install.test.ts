import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    for (const version of ['1.9.0', '1.10.0']) {
      mkdirSync(join(root, version))
      writeFileSync(join(root, version, 'copilot-language-server'), '')
    }
    const downloaded = await findServer({ env: { PATH: '/nowhere' }, platform: 'linux', dataDir: root })
    assert.deepEqual(downloaded, { command: join(root, '1.10.0', 'copilot-language-server'), args: ['--stdio'], source: 'downloaded' })
    const onPath = await findServer({ env: { PATH: join(root, '1.9.0') }, platform: 'linux', dataDir: root })
    assert.equal(onPath?.source, 'path')
    assert.equal(await findServer({ env: { PATH: '/nowhere' }, platform: 'linux', dataDir: join(root, 'none') }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function registry(archive: Buffer, integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`) {
  const asked: string[] = []
  const fetch = async (url: string) => {
    asked.push(url)
    const body = url.endsWith('/latest')
      ? { version: '1.2.3', dist: { tarball: 'https://registry.npmjs.org/@github/x/-/x-1.2.3.tgz', integrity } }
      : null
    return {
      ok: true,
      status: 200,
      json: async () => body,
      arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer
    }
  }
  return { fetch, asked }
}

test('a download is checked, unpacked into a folder named for its version, and left executable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const archive = gzipSync(tar([{ path: 'package/copilot-language-server', data: '#!/bin/sh\n', mode: 0o755 }, { path: 'package/package.json', data: '{}' }]))
    const { fetch, asked } = registry(archive)
    const result = await downloadServer({ fetch, platform: 'linux', arch: 'x64', dataDir: root })
    assert.equal(result.version, '1.2.3')
    assert.equal(result.command, join(root, '1.2.3', 'copilot-language-server'))
    assert.equal(readFileSync(result.command, 'utf8'), '#!/bin/sh\n')
    assert.equal(statSync(result.command).mode & 0o111, 0o111)
    assert.equal(asked[0], 'https://registry.npmjs.org/@github%2fcopilot-language-server-linux-x64/latest')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a download that does not match the published checksum writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-copilot-'))
  try {
    const archive = gzipSync(tar([{ path: 'package/copilot-language-server', data: 'x' }]))
    const { fetch } = registry(archive, 'sha512-AAAA')
    await assert.rejects(downloadServer({ fetch, platform: 'linux', arch: 'x64', dataDir: root }), /checksum/)
    assert.equal(await findServer({ env: { PATH: '' }, platform: 'linux', dataDir: root }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
