import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { UpdateCheckResult } from '../shared/types.js';
import { assertNoSymlinkInSubpathSync, resolveInsideDir } from './path-safety.js';
import { readSafeZip, validateArchiveEntryName } from './zip-safety.js';

let cached: { repo: string; at: number; result: UpdateCheckResult & { zipAssetUrl?: string | null; zipAssetDigest?: string | null } } | null = null;
let updateApplyInProgress = false;
const CACHE_TTL_MS = 15 * 60 * 1000;
const ALLOWED_PREFIXES = ['dist/', 'src/', 'scripts/', 'dictionaries/', 'presets/'];
const ALLOWED_FILES = new Set(['package.json', 'package-lock.json', 'README.md', 'index.html', 'NAI-Studio.cmd', 'Stop-NAI-Studio.cmd', 'Nyoru-Studio.cmd', 'Stop-Nyoru-Studio.cmd', 'tsconfig.json', 'tsconfig.server.json', 'vite.config.ts', 'Dockerfile', 'compose.yaml', '.dockerignore']);

export function normalizeGithubRepo(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i);
  const candidate = urlMatch ? urlMatch[1]! : (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed : '');
  if (!candidate) return '';
  const [owner, repo] = candidate.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return '';
  return candidate;
}

const TRUSTED_GITHUB_CDN_HOSTS = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com'] as const;
const MAX_REDIRECT_HOPS = 5;

function assertTrustedGithubApiUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('신뢰할 수 없는 업데이트 확인 주소입니다.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username ||
    parsed.password ||
    host !== 'api.github.com' ||
    !(parsed.pathname.startsWith('/repos/') || parsed.pathname.startsWith('/repositories/'))
  ) {
    throw new Error('신뢰할 수 없는 업데이트 확인 주소입니다.');
  }
  return parsed;
}

export function assertTrustedGithubReleaseAssetUrl(rawUrl: string, repo: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  const host = parsed.hostname.toLowerCase();
  const expectedPrefix = `/${repo.toLowerCase()}/releases/download/`;
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username ||
    parsed.password ||
    host !== 'github.com' ||
    !parsed.pathname.toLowerCase().startsWith(expectedPrefix)
  ) {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  return parsed;
}

function assertTrustedGithubDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username ||
    parsed.password ||
    !(host === 'github.com' || TRUSTED_GITHUB_CDN_HOSTS.some(h => host === h || host.endsWith(`.${h}`)))
  ) {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  return parsed;
}

async function fetchWithSafeRedirects(
  initialUrl: URL,
  init: { headers: Record<string, string>; signal: AbortSignal },
  validateUrl: (rawUrl: string) => URL,
  messages: { emptyLocation: string; tooManyRedirects: string },
  maxHops = MAX_REDIRECT_HOPS,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hops = 0; hops <= maxHops; hops++) {
    const res = await fetch(currentUrl.href, {
      ...init,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) throw new Error(messages.emptyLocation);
      if (hops === maxHops) throw new Error(messages.tooManyRedirects);
      currentUrl = validateUrl(new URL(location, currentUrl).href);
      continue;
    }
    return res;
  }
  throw new Error(messages.tooManyRedirects);
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerVersion(current: string, latest: string): boolean {
  const c = parseSemver(current), l = parseSemver(latest);
  if (!c || !l) return false;
  for (let i = 0; i < 3; i++) {
    if (l[i]! > c[i]!) return true;
    if (l[i]! < c[i]!) return false;
  }
  return false;
}

export async function checkGithubUpdate(rootDir: string, configuredRepo?: string, force = false): Promise<UpdateCheckResult & { zipAssetUrl?: string | null; zipAssetDigest?: string | null }> {
  let currentVersion = '0.3.0';
  let pkgRepo = '';
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version?: string; repository?: string | { url?: string } };
    if (pkg.version) currentVersion = pkg.version;
    const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    pkgRepo = normalizeGithubRepo(rawRepo);
  } catch { /* fallback */ }

  const repo = normalizeGithubRepo(configuredRepo) || normalizeGithubRepo(process.env.NAI_STUDIO_GITHUB_REPO) || pkgRepo;
  if (!repo) {
    return { configured: false, repo: '', currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: null, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
  }
  if (!force && cached && cached.repo === repo && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetchWithSafeRedirects(
        assertTrustedGithubApiUrl(`https://api.github.com/repos/${repo}/releases/latest`),
        {
          headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': `NAI-Studio/${currentVersion}` },
          signal: controller.signal,
        },
        assertTrustedGithubApiUrl,
        {
          emptyLocation: '업데이트 확인 리다이렉트 주소가 비어 있습니다.',
          tooManyRedirects: '업데이트 확인 리다이렉트 횟수가 너무 많습니다.',
        },
      );
      if (res.status === 404) {
        const empty = { configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
        cached = { repo, at: Date.now(), result: empty };
        return empty;
      }
      if (!res.ok) throw new Error(`GitHub 응답 오류 (${res.status})`);
      const data = await res.json() as { tag_name?: string; html_url?: string; body?: string; published_at?: string; assets?: Array<{ name?: string; browser_download_url?: string; digest?: string }> };
      const latestVersion = (data.tag_name ?? '').replace(/^v/i, '') || null;
      const updateAvailable = latestVersion ? isNewerVersion(currentVersion, latestVersion) : false;
      const zipAsset = (data.assets ?? []).find(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip') && typeof a.browser_download_url === 'string');
      const result = {
        configured: true, repo, currentVersion, latestVersion, updateAvailable,
        releaseUrl: data.html_url ?? `https://github.com/${repo}/releases`,
        releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 4000) : null,
        publishedAt: data.published_at ?? null,
        zipAssetUrl: zipAsset?.browser_download_url ?? null,
        zipAssetDigest: typeof zipAsset?.digest === 'string' ? zipAsset.digest : null,
      };
      cached = { repo, at: Date.now(), result };
      return result;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false,
      releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null,
      error: error instanceof Error ? error.message : '업데이트 확인 실패',
    };
  }
}

async function readLimitedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('업데이트 파일 크기가 허용 범위를 초과했습니다.');
  }
  if (!response.body) throw new Error('업데이트 응답 본문이 비어 있습니다.');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('업데이트 파일 크기가 허용 범위를 초과했습니다.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

/** Validate and apply an update ZIP buffer inside rootDir while blocking Zip Slip, bombs, and symlinks. */
export function applyUpdateZipBuffer(zipBuffer: Buffer, rootDir: string): number {
  const files = readSafeZip(zipBuffer, {
    maxEntries: 5000,
    maxUnpackedBytes: 150 * 1024 * 1024,
    maxEntryBytes: 30 * 1024 * 1024,
    maxCompressionRatio: 100,
  });
  if (!files.size) throw new Error('업데이트 압축 파일이 비어 있습니다.');

  // Strip a shared top-level wrapper folder ONLY when every entry sits inside that single directory.
  const rawNames = [...files.keys()];
  const firstSegs = new Set(rawNames.map(n => (n.includes('/') ? n.slice(0, n.indexOf('/')) : '')));
  const onlyTopDir = firstSegs.size === 1 ? [...firstSegs][0]! : '';
  const stripTopDir = Boolean(onlyTopDir && !ALLOWED_FILES.has(onlyTopDir) && !ALLOWED_PREFIXES.some(p => p === `${onlyTopDir}/`));

  const seenPostStrip = new Set<string>();
  const prepared: Array<{ dest: string; data: Buffer }> = [];
  for (const [rawRel, data] of files) {
    const rel = stripTopDir && rawRel.startsWith(`${onlyTopDir}/`)
      ? validateArchiveEntryName(rawRel.slice(onlyTopDir.length + 1))
      : rawRel;
    if (!rel || rel.startsWith('data/') || rel.startsWith('node_modules/')) continue;
    if (!ALLOWED_FILES.has(rel) && !ALLOWED_PREFIXES.some(prefix => rel.startsWith(prefix))) continue;
    const lower = rel.toLocaleLowerCase('en-US');
    if (seenPostStrip.has(lower)) {
      throw new Error(`업데이트 압축 파일에 중복 경로가 있습니다: ${rel}`);
    }
    seenPostStrip.add(lower);
    const dest = resolveInsideDir(rootDir, rel);
    assertNoSymlinkInSubpathSync(rootDir, dest);
    prepared.push({ dest, data });
  }

  if (!prepared.length) throw new Error('적용 가능한 업데이트 파일을 찾지 못했습니다.');
  const backups: Array<{ dest: string; existed: boolean; data?: Buffer }> = [];
  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  for (const { dest } of prepared) {
    assertNoSymlinkInSubpathSync(rootDir, dest);
    try {
      const info = lstatSync(dest);
      if (!info.isSymbolicLink() && info.isFile()) {
        if (info.nlink > 1) {
          throw new Error('하드링크 경로에는 업데이트 파일을 쓸 수 없습니다.');
        }
        const fd = openSync(dest, readFlags);
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile() || opened.nlink > 1) {
            throw new Error('하드링크 경로에는 업데이트 파일을 쓸 수 없습니다.');
          }
          backups.push({ dest, existed: true, data: readFileSync(fd) });
        } finally {
          closeSync(fd);
        }
      } else {
        backups.push({ dest, existed: false });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') backups.push({ dest, existed: false });
      else throw error;
    }
  }
  const touched: Array<{ dest: string; existed: boolean; data?: Buffer }> = [];
  const writeFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
  try {
    for (let index = 0; index < prepared.length; index++) {
      const { dest, data } = prepared[index]!;
      const backup = backups[index]!;
      assertNoSymlinkInSubpathSync(rootDir, dest);
      mkdirSync(path.dirname(dest), { recursive: true });
      assertNoSymlinkInSubpathSync(rootDir, dest);
      const fd = openSync(dest, writeFlags, 0o666);
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.nlink > 1) {
          throw new Error('하드링크 경로에는 업데이트 파일을 쓸 수 없습니다.');
        }
        touched.push(backup);
        ftruncateSync(fd, 0);
        writeFileSync(fd, data);
      } finally {
        closeSync(fd);
      }
    }
  } catch (err) {
    for (let index = touched.length - 1; index >= 0; index--) {
      const entry = touched[index]!;
      try {
        assertNoSymlinkInSubpathSync(rootDir, entry.dest);
        if (entry.existed && entry.data !== undefined) {
          const fd = openSync(entry.dest, writeFlags, 0o666);
          try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || opened.nlink > 1) continue;
            ftruncateSync(fd, 0);
            writeFileSync(fd, entry.data);
          } finally {
            closeSync(fd);
          }
        } else {
          unlinkSync(entry.dest);
        }
      } catch { /* best-effort rollback */ }
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
      throw new Error('읽기 전용 파일 시스템(Docker 등)에서는 인앱 자동 업데이트를 쓸 수 없습니다. 새 이미지를 받거나 컨테이너를 다시 빌드해 주세요.');
    }
    throw err;
  }
  return prepared.length;
}

export async function applyGithubUpdate(rootDir: string, configuredRepo?: string): Promise<{ updatedTo: string; filesWritten: number }> {
  if (updateApplyInProgress) throw new Error('이미 업데이트가 진행 중입니다.');
  updateApplyInProgress = true;
  try {
    const info = await checkGithubUpdate(rootDir, configuredRepo, true);
    if (!info.updateAvailable || !info.latestVersion) throw new Error('적용할 새 업데이트가 없습니다.');
    if (!info.zipAssetUrl) throw new Error('Release에 배포용 .zip 파일이 첨부되어 있지 않습니다. GitHub 페이지에서 직접 내려받아 주세요.');
    const currentUrl = assertTrustedGithubReleaseAssetUrl(info.zipAssetUrl, info.repo);
    if (!info.zipAssetDigest || !info.zipAssetDigest.trim()) {
      throw new Error('업데이트 파일 무결성(SHA-256 digest) 정보가 없어 자동 업데이트를 진행할 수 없습니다.');
    }
    if (!/^sha256:[a-f0-9]{64}$/i.test(info.zipAssetDigest)) {
      throw new Error('지원하지 않거나 올바르지 않은 업데이트 파일 무결성(digest) 형식입니다.');
    }
    const expected = info.zipAssetDigest.slice(7).toLowerCase();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let zipBuffer: Buffer;
    try {
      const res = await fetchWithSafeRedirects(
        currentUrl,
        {
          headers: { 'User-Agent': 'NAI-Studio-Updater' },
          signal: controller.signal,
        },
        assertTrustedGithubDownloadUrl,
        {
          emptyLocation: '업데이트 다운로드 리다이렉트 주소가 비어 있습니다.',
          tooManyRedirects: '업데이트 다운로드 리다이렉트 횟수가 너무 많습니다.',
        },
      );
      if (!res.ok) throw new Error(`업데이트 파일 다운로드 실패 (${res.status})`);
      zipBuffer = await readLimitedBuffer(res, 30 * 1024 * 1024);
    } finally {
      clearTimeout(timer);
    }

    const actual = createHash('sha256').update(zipBuffer).digest('hex');
    if (actual !== expected) throw new Error('업데이트 파일 무결성(SHA-256) 검증에 실패했습니다.');

    const filesWritten = applyUpdateZipBuffer(zipBuffer, rootDir);
    cached = null;
    return { updatedTo: info.latestVersion, filesWritten };
  } finally {
    updateApplyInProgress = false;
  }
}
