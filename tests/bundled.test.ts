/**
 * Real download-path tests for bundled.ts: fake
 * fetch + hand-built tar.gz fixtures exercise checksum verification,
 * redirect/size/timeout handling, tar entry validation, and the
 * already-present fast path. Skipped only when no tar is available.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  bundledLayout,
  ensureBundledBinaries,
  MAX_TARBALL_BYTES,
  resolveTarPath,
  validateTarListing,
} from '../src/host/bundled.ts';
import type { BundledLayout } from '../src/host/bundled.ts';
import { DEFAULT_BUNDLED_VERSION } from '../src/host/tailscale.ts';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface TarEntrySpec {
  name: string;
  type?: '0' | '5' | '2';
  body?: Buffer;
  linkname?: string;
  mode?: number;
}

function tarHeader(entry: TarEntrySpec): Buffer {
  const buf = Buffer.alloc(512);
  const body = entry.body ?? Buffer.alloc(0);
  buf.write(entry.name, 0, 100, 'utf8');
  const octal = (value: number, offset: number, length: number) => {
    buf.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
    buf[offset + length - 1] = 0;
  };
  octal(entry.mode ?? 0o755, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(entry.type === '5' || entry.type === '2' ? 0 : body.length, 124, 12);
  octal(0, 136, 12);
  buf.fill(0x20, 148, 156);
  buf.write(entry.type ?? '0', 156, 1, 'ascii');
  if (entry.linkname) buf.write(entry.linkname, 157, 100, 'utf8');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return buf;
}

function buildTgz(entries: TarEntrySpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(tarHeader(entry));
    if (entry.type !== '5' && entry.type !== '2') {
      const body = entry.body ?? Buffer.alloc(0);
      parts.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

function happyTgz(top = 'tailscale_9.9.9_amd64'): Buffer {
  return buildTgz([
    { name: `${top}/`, type: '5' },
    { name: `${top}/tailscale`, body: Buffer.from('fake-cli') },
    { name: `${top}/tailscaled`, body: Buffer.from('fake-daemon') },
  ]);
}

async function* bytesInChunks(bytes: Buffer, size = 3): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += size) {
    yield bytes.subarray(offset, offset + size);
  }
}

function streamResponse(bytes: Buffer, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: bytesInChunks(bytes),
    text: async () => bytes.toString('utf8'),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
}

function textResponse(text: string) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: bytesInChunks(Buffer.from(text)),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
}

async function makeLayout(version = '9.9.9'): Promise<{ layout: BundledLayout; base: string }> {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-tsa-bundled-'));
  return { layout: bundledLayout(base, version, 'amd64'), base };
}

async function tarAvailable(t: { skip(message: string): void }): Promise<boolean> {
  try {
    await resolveTarPath();
    return true;
  } catch {
    t.skip('tar not available on this host');
    return false;
  }
}

describe('bundled version pin', () => {
  it('READMEs name the same default version as the code pin', async () => {
    // The version lives in tailscale.ts (DEFAULT_BUNDLED_VERSION) and the
    // sha256 map is keyed by arch for that version only; the READMEs
    // state it in prose + config table, so guard against drift here.
    for (const name of ['README.md', 'README.zh.md']) {
      const text = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
      assert.ok(text.includes(DEFAULT_BUNDLED_VERSION), `${name} must mention ${DEFAULT_BUNDLED_VERSION}`);
      assert.ok(!/1\.\d+\.\d+/.test(text.replaceAll(DEFAULT_BUNDLED_VERSION, '')), `${name} mentions a stale version`);
    }
  });
});

describe('validateTarListing', () => {
  it('rejects absolute, traversal, and link entries', () => {
    assert.throws(() => validateTarListing(['/etc/passwd'], ['-rw-r--r-- x']), /absolute/);
    assert.throws(() => validateTarListing(['../evil'], ['-rw-r--r-- x']), /escaping|rejected/);
    assert.throws(() => validateTarListing(['a/b'], ['lrwxrwxrwx x']), /non-regular/);
    assert.throws(() => validateTarListing(['a'], []), /mismatch/);
    validateTarListing(['pkg/', 'pkg/f'], ['drwxr-xr-x x', '-rw-r--r-- x']);
  });
});

describe('ensureBundledBinaries (real download path, fake fetch)', () => {
  it('custom version: streams, verifies same-origin checksum, extracts executables', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout, base } = await makeLayout();
    const tgz = happyTgz();
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (url.endsWith('.sha256')) return textResponse(`${sha256Hex(tgz)}  tailscale_9.9.9_amd64.tgz\n`);
      return streamResponse(tgz);
    };
    await ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never });
    assert.equal(await readFile(layout.cliPath, 'utf8'), 'fake-cli');
    assert.equal(await readFile(layout.daemonPath, 'utf8'), 'fake-daemon');
    await access(layout.cliPath);
    const info = await lstat(layout.cliPath);
    assert.ok((info.mode & 0o111) !== 0, 'cli must be executable');
    assert.ok(urls.some((url) => url.endsWith('.tgz')));
    assert.ok(urls.some((url) => url.endsWith('.tgz.sha256')), 'custom versions use same-origin checksum');
    const leftovers = (await readdir(base)).filter((name) => name.startsWith('.download-'));
    assert.deepEqual(leftovers, [], 'work dir must be cleaned up');
    execFileSync('true', []); // keep execFileSync import used on all paths
  });

  it('default version: pin mismatch rejects without fetching the checksum file', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout('1.106.4');
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      return streamResponse(Buffer.from('junk-not-the-real-tarball'));
    };
    await assert.rejects(
      ensureBundledBinaries(layout, '1.106.4', 'amd64', { fetchImpl: fetchImpl as never }),
      /sha256/,
    );
    assert.ok(!urls.some((url) => url.endsWith('.sha256')), 'pinned version must not consult same-origin checksum');
  });

  it('checksum mismatch (custom version) rejects and extracts nothing', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    const tgz = happyTgz();
    const fetchImpl = async (url: string) =>
      url.endsWith('.sha256') ? textResponse(`${'0'.repeat(64)}  x.tgz`) : streamResponse(tgz);
    await assert.rejects(ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }), /sha256/);
    await assert.rejects(access(layout.cliPath));
  });

  it('HTTP error surfaces and extracts nothing', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    const fetchImpl = async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
      text: async () => 'nope',
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await assert.rejects(ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }), /HTTP 404/);
  });

  it('follows a bounded redirect to the tarball', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    const tgz = happyTgz();
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (url.endsWith('.sha256')) return textResponse(`${sha256Hex(tgz)}  x.tgz`);
      if (url.includes('/moved.tgz')) return streamResponse(tgz);
      return {
        ok: false,
        status: 302,
        headers: { get: (name: string) => (name.toLowerCase() === 'location' ? '/moved.tgz' : null) },
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    await ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never });
    assert.equal(await readFile(layout.cliPath, 'utf8'), 'fake-cli');
    assert.ok(urls.some((url) => url.includes('/moved.tgz')));
  });

  it('rejects redirects off the official Tailscale hosts (incl. https downgrade)', async (t) => {
    if (!(await tarAvailable(t))) return;
    for (const location of ['http://pkgs.tailscale.com/moved.tgz', 'https://evil.example.com/moved.tgz']) {
      const { layout } = await makeLayout();
      const fetchImpl = async (url: string) => {
        if (url.includes('/moved.tgz')) throw new Error(`must not fetch redirected URL: ${url}`);
        return {
          ok: false,
          status: 302,
          headers: { get: (name: string) => (name.toLowerCase() === 'location' ? location : null) },
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      };
      await assert.rejects(
        ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }),
        /非官方下载地址/,
      );
    }
  });

  it('declared oversize content-length is rejected before reading the body', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    let bodyConsumed = false;
    const fetchImpl = async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? String(MAX_TARBALL_BYTES + 1) : null) },
      body: (async function* () {
        bodyConsumed = true;
        yield new Uint8Array([1]);
      })(),
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await assert.rejects(
      ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }),
      /size cap/,
    );
    assert.equal(bodyConsumed, false);
  });

  it('a hanging fetch is bounded by the download timeout', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    const fetchImpl = (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')), { once: true });
      });
    const started = Date.now();
    await assert.rejects(
      ensureBundledBinaries(layout, '9.9.9', 'amd64', {
        fetchImpl: fetchImpl as never,
        downloadTimeoutMs: 50,
      }),
      /abort/i,
    );
    assert.ok(Date.now() - started < 5_000, 'timeout must settle promptly');
  });

  it('tar traversal entry is rejected before extraction', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout, base } = await makeLayout();
    const tgz = buildTgz([
      { name: 'tailscale_9.9.9_amd64/', type: '5' },
      { name: '../evil.txt', body: Buffer.from('evil') },
    ]);
    const fetchImpl = async (url: string) =>
      url.endsWith('.sha256') ? textResponse(`${sha256Hex(tgz)}  x.tgz`) : streamResponse(tgz);
    await assert.rejects(ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }), /rejected/);
    await assert.rejects(access(path.join(path.dirname(base), 'evil.txt')));
    await assert.rejects(access(layout.cliPath));
  });

  it('absolute-path and symlink entries are rejected', async (t) => {
    if (!(await tarAvailable(t))) return;
    for (const entries of [
      [
        { name: 'tailscale_9.9.9_amd64/', type: '5' as const },
        { name: '/tmp/evil-abs.txt', body: Buffer.from('evil') },
      ],
      [
        { name: 'tailscale_9.9.9_amd64/', type: '5' as const },
        { name: 'tailscale_9.9.9_amd64/link', type: '2' as const, linkname: '/etc/passwd' },
      ],
    ]) {
      const { layout } = await makeLayout();
      const tgz = buildTgz(entries);
      const fetchImpl = async (url: string) =>
        url.endsWith('.sha256') ? textResponse(`${sha256Hex(tgz)}  x.tgz`) : streamResponse(tgz);
      await assert.rejects(ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never }), /rejected/);
      await assert.rejects(access(layout.cliPath));
    }
  });

  it('already-present executable binaries short-circuit the download', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    await mkdir(layout.binDir, { recursive: true });
    await writeFile(layout.cliPath, 'here', { mode: 0o755 });
    await writeFile(layout.daemonPath, 'here', { mode: 0o755 });
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error('must not be called');
    };
    await ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never });
    assert.equal(calls, 0);
  });

  it('present-but-non-executable binaries are re-downloaded', async (t) => {
    if (!(await tarAvailable(t))) return;
    const { layout } = await makeLayout();
    await mkdir(layout.binDir, { recursive: true });
    await writeFile(layout.cliPath, 'stale');
    await writeFile(layout.daemonPath, 'stale');
    await chmod(layout.cliPath, 0o644);
    await chmod(layout.daemonPath, 0o644);
    const tgz = happyTgz();
    const fetchImpl = async (url: string) =>
      url.endsWith('.sha256') ? textResponse(`${sha256Hex(tgz)}  x.tgz`) : streamResponse(tgz);
    await ensureBundledBinaries(layout, '9.9.9', 'amd64', { fetchImpl: fetchImpl as never });
    assert.equal(await readFile(layout.cliPath, 'utf8'), 'fake-cli');
  });
});
