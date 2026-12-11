/**
 * Bundled tailscaled runtime: download, verify, and unpack the official
 * Tailscale tarball into the plugin's own directory under `$DSH_HOME`.
 *
 * Why download instead of committing binaries: the tarball is ~40 MB per
 * architecture and version-pinned upstream; committing it to the repo
 * (and to every clone) is worse than fetching it once from
 * `pkgs.tailscale.com`. The daemon then runs unprivileged in
 * userspace-networking mode with its state and socket inside the same
 * directory — no system install, no systemd, no root, and no operator
 * grant needed for *this* node (the CLI talks to a socket this plugin
 * owns).
 *
 * Hardening: for the default pinned version the expected
 * sha256 is pinned in this file — the same-origin `.sha256` file could
 * only detect corruption, not a compromised/MITM'd tarball, and the
 * extracted `tailscaled` gets executed. Only an owner-chosen custom
 * version falls back to the same-origin checksum. Downloads stream to a
 * random 0700 work dir with a timeout, a size cap, and bounded manual
 * redirects (never whole-package in memory). Extraction first lists and
 * validates every tar entry (no absolute/`..` paths, no links/devices),
 * extracts into staging, re-verifies the staged tree with lstat (no
 * symlinks), and only then renames the verified tree into place. `tar`
 * is resolved from absolute paths, never the inherited PATH.
 *
 * This module only fetches files. Process lifecycle lives in
 * `controller.ts`; command construction in `tailscale.ts`.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { bundledDirName, DEFAULT_BUNDLED_VERSION, tarballChecksumUrl, tarballUrl } from './tailscale.ts';
import type { BundledArch } from './tailscale.ts';

const execFileAsync = promisify(execFile);

export interface BundledLayout {
  /** Plugin-owned base dir, e.g. `$DSH_HOME/tailscale-access`. */
  baseDir: string;
  binDir: string;
  cliPath: string;
  daemonPath: string;
  socketPath: string;
  statePath: string;
}

export function bundledLayout(baseDir: string, version: string, arch: BundledArch): BundledLayout {
  const binDir = path.join(baseDir, 'bin', bundledDirName(version, arch));
  return {
    baseDir,
    binDir,
    cliPath: path.join(binDir, 'tailscale'),
    daemonPath: path.join(binDir, 'tailscaled'),
    socketPath: path.join(baseDir, 'ts.sock'),
    statePath: path.join(baseDir, 'state', 'tailscaled.state'),
  };
}

/**
 * Both binaries exist **and are executable**. Existence alone once made
 * a deleted/non-executable/corrupt replacement look "ready" forever;
 * X_OK makes the download path re-run instead.
 */
export async function bundledBinariesPresent(layout: BundledLayout): Promise<boolean> {
  try {
    await access(layout.cliPath, constants.X_OK);
    await access(layout.daemonPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Download hardening constants                                        *
 * ------------------------------------------------------------------ */

export const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 300_000;
export const TAR_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;

/**
 * sha256 pins for `DEFAULT_BUNDLED_VERSION` (keyed by arch only, so the
 * version string lives in exactly one place — `tailscale.ts`), verified
 * against the official `.sha256` file when pinned. Bump together with
 * any `DEFAULT_BUNDLED_VERSION` change.
 */
const PINNED_SHA256_FOR_DEFAULT: Readonly<Record<BundledArch, string>> = {
  amd64: 'b2ed0c7b6109669d690ceef57e9112a0fc24f45c5cafacdc2ae999a91d1050f1',
  arm64: '60f9338104b1fef6cb1a9bfc2343ada46af245f31ec725851df267b8fa4d987d',
};

export function pinnedSha256(version: string, arch: BundledArch): string | null {
  return version === DEFAULT_BUNDLED_VERSION ? (PINNED_SHA256_FOR_DEFAULT[arch] ?? null) : null;
}

export const TAR_CANDIDATES = ['/bin/tar', '/usr/bin/tar', '/usr/local/bin/tar', '/opt/homebrew/bin/tar'] as const;

/** Resolve `tar` from absolute locations only — never the inherited PATH. */
export async function resolveTarPath(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  for (const candidate of TAR_CANDIDATES) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  throw new Error(`tar executable not found in known locations (${TAR_CANDIDATES.join(', ')})`);
}

/**
 * Validate a tar listing before anything is extracted: every entry must
 * be a regular file or directory with a relative, `..`-free path. Link,
 * device, fifo, and any other entry types are rejected outright — a
 * symlink planted in staging could otherwise redirect a later entry's
 * write outside the staging tree.
 */
export function validateTarListing(names: readonly string[], verboseLines: readonly string[]): void {
  if (names.length !== verboseLines.length) {
    throw new Error(`tar listing mismatch (${names.length} names vs ${verboseLines.length} entries)`);
  }
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index]!;
    if (!name || name.includes('\0')) throw new Error('tar entry with empty/nul name rejected');
    if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
      throw new Error(`tar entry with absolute path rejected: ${name}`);
    }
    if (name.split('/').includes('..')) {
      throw new Error(`tar entry escaping destination rejected: ${name}`);
    }
    const type = verboseLines[index]![0];
    if (type !== '-' && type !== 'd') {
      throw new Error(`tar entry of non-regular type '${type ?? '?'}' rejected: ${name}`);
    }
  }
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?:
    | AsyncIterable<Uint8Array>
    | { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } }
    | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: 'manual' },
) => Promise<FetchResponseLike>;

export interface DownloadDeps {
  fetchImpl?: FetchLike;
  logger?: { warn(message: string, ...rest: unknown[]): void };
  /** Test seam: explicit tar path (still absolute in production). */
  tarPath?: string;
  /** Test seam: shorten the download deadline. */
  downloadTimeoutMs?: number;
  /** Test seam: shorten tar listing/extraction deadlines. */
  tarTimeoutMs?: number;
}

function timeoutSignal(timeoutMs: number): AbortSignal | undefined {
  const timeout = (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout;
  return typeof timeout === 'function' ? timeout(timeoutMs) : undefined;
}

/**
 * Download targets are official Tailscale hosts only: https, and
 * `pkgs.tailscale.com` or another `*.tailscale.com` host (a CDN hop
 * stays inside Tailscale's own domain). This matters most for a
 * custom `tailscaleVersion`, whose checksum comes from the same
 * origin as the tarball — a redirect to an arbitrary host (or an
 * https→http downgrade) would make the tarball *and* its checksum
 * attacker-controlled. The pinned sha256 already covers the default
 * version; this keeps the custom-version fallback honest.
 */
function assertAllowedDownloadUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname;
  if (parsed.protocol !== 'https:' || (host !== 'pkgs.tailscale.com' && !host.endsWith('.tailscale.com'))) {
    throw new Error(`拒绝重定向到非官方下载地址：${rawUrl}`);
  }
  return parsed;
}

async function fetchFollowingRedirects(
  fetchImpl: FetchLike,
  url: string,
  timeoutMs: number,
): Promise<FetchResponseLike> {
  let current = assertAllowedDownloadUrl(url).href;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const signal = timeoutSignal(timeoutMs);
    const response = await fetchImpl(current, { redirect: 'manual', ...(signal ? { signal } : {}) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get('location');
      if (!location) throw new Error(`下载重定向缺少 Location（HTTP ${response.status}）：${current}`);
      if (hop === MAX_REDIRECTS) throw new Error(`下载重定向过多：${url}`);
      current = assertAllowedDownloadUrl(new URL(location, current).href).href;
      continue;
    }
    if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}：${current}`);
    return response;
  }
  throw new Error(`下载重定向过多：${url}`);
}

async function downloadToFile(
  response: FetchResponseLike,
  destPath: string,
): Promise<{ sha256: string; size: number }> {
  const declared = Number(response.headers?.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_TARBALL_BYTES) {
    throw new Error(`tarball exceeds size cap (${declared} > ${MAX_TARBALL_BYTES} bytes)`);
  }
  const hash = createHash('sha256');
  let size = 0;
  const stream = createWriteStream(destPath, { flags: 'wx', mode: 0o600 });
  const consume = (chunk: Uint8Array): boolean => {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_TARBALL_BYTES) throw new Error(`tarball exceeds size cap (${MAX_TARBALL_BYTES} bytes)`);
    hash.update(buffer);
    return stream.write(buffer);
  };
  try {
    if (response.body) {
      const writeChunk = async (chunk: Uint8Array): Promise<void> => {
        if (!consume(chunk)) {
          await new Promise<void>((resolve, reject) => {
            stream.once('drain', resolve);
            stream.once('error', reject);
          });
        }
      };
      const body = response.body as {
        getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }> };
        [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
      };
      if (typeof body.getReader === 'function') {
        // Real fetch(): web ReadableStream.
        const reader = body.getReader();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (part.value) await writeChunk(part.value);
        }
      } else {
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          await writeChunk(chunk);
        }
      }
    } else {
      consume(new Uint8Array(await response.arrayBuffer()));
    }
    stream.end();
    await finished(stream);
  } catch (error) {
    stream.destroy();
    throw error;
  }
  return { sha256: hash.digest('hex'), size };
}

async function execTar(tarPath: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const result = await execFileAsync(tarPath, [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return String(result.stdout);
}

/** Walk the staged tree: no symlinks/special files anywhere; expected binaries present. */
async function verifyStagedTree(stagingDir: string, topDirName: string): Promise<string> {
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) throw new Error(`extracted symlink rejected: ${entry.name}`);
      if (info.isDirectory()) await walk(full);
      else if (!info.isFile()) throw new Error(`extracted non-regular entry rejected: ${entry.name}`);
    }
  };
  await walk(stagingDir);
  const topDir = path.join(stagingDir, topDirName);
  let topInfo;
  try {
    topInfo = await lstat(topDir);
  } catch {
    throw new Error(`extracted tree missing top directory ${topDirName}`);
  }
  if (!topInfo.isDirectory()) throw new Error(`extracted top entry is not a directory: ${topDirName}`);
  for (const binary of ['tailscale', 'tailscaled']) {
    const info = await lstat(path.join(topDir, binary)).catch(() => null);
    if (!info?.isFile()) throw new Error(`extracted tree missing regular file ${binary}`);
  }
  return topDir;
}

/**
 * Download the pinned tarball for this architecture, verify its sha256
 * (pinned in code for the default version; same-origin checksum file
 * only for an owner-chosen custom version), validate every tar entry,
 * and only then move the verified tree under `binDir`. Idempotent: a
 * no-op when executable binaries are already present.
 */
export async function ensureBundledBinaries(
  layout: BundledLayout,
  version: string,
  arch: BundledArch,
  deps: DownloadDeps = {},
): Promise<void> {
  if (await bundledBinariesPresent(layout)) return;

  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init) as Promise<FetchResponseLike>);
  const downloadTimeoutMs = deps.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const tarTimeoutMs = deps.tarTimeoutMs ?? TAR_TIMEOUT_MS;

  await mkdir(layout.baseDir, { recursive: true, mode: 0o700 });
  try {
    await chmod(layout.baseDir, 0o700);
  } catch {
    // Best effort tightening of a pre-existing world-readable base dir.
  }
  await mkdir(path.join(layout.baseDir, 'bin'), { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(layout.statePath), { recursive: true, mode: 0o700 });

  // Random work dir: no predictable `.tgz.tmp` collisions or symlink races.
  const workDir = await mkdtemp(path.join(layout.baseDir, '.download-'));
  try {
    const tarballPath = path.join(workDir, 'tarball.tgz');
    const tarballResponse = await fetchFollowingRedirects(fetchImpl, tarballUrl(version, arch), downloadTimeoutMs);
    const { sha256 } = await downloadToFile(tarballResponse, tarballPath);

    let expected: string | null = version === DEFAULT_BUNDLED_VERSION ? pinnedSha256(version, arch) : null;
    if (!expected) {
      const checksumResponse = await fetchFollowingRedirects(
        fetchImpl,
        tarballChecksumUrl(version, arch),
        downloadTimeoutMs,
      );
      const text = await checksumResponse.text();
      const token = text.trim().split(/\s+/)[0]?.toLowerCase();
      expected = token && /^[0-9a-f]{64}$/.test(token) ? token : null;
    }
    if (!expected || sha256 !== expected) {
      throw new Error(`sha256 校验失败（期望 ${expected ?? '?'}, 实际 ${sha256}），已拒绝解压：拒绝执行不受信文件`);
    }

    const tarPath = await resolveTarPath(deps.tarPath);
    const namesText = await execTar(tarPath, ['-tzf', tarballPath], tarTimeoutMs);
    const verboseText = await execTar(tarPath, ['-tvzf', tarballPath], tarTimeoutMs);
    const names = namesText.split('\n').filter((line) => line.length > 0);
    const verboseLines = verboseText.split('\n').filter((line) => line.length > 0);
    validateTarListing(names, verboseLines);

    const staging = path.join(workDir, 'staging');
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await execTar(tarPath, ['-xzf', tarballPath, '-C', staging], tarTimeoutMs);
    const stagedTop = await verifyStagedTree(staging, bundledDirName(version, arch));

    await rm(layout.binDir, { recursive: true, force: true });
    await rename(stagedTop, layout.binDir);
    await chmod(layout.cliPath, 0o755);
    await chmod(layout.daemonPath, 0o755);
    if (!(await bundledBinariesPresent(layout))) {
      throw new Error('解压后未找到 tailscale/tailscaled 可执行文件');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.logger?.warn(`dsh-tailscale-access: bundled download failed: ${message}`);
    throw error instanceof Error ? error : new Error(message);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
