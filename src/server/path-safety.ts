import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

/** Reject NUL bytes in filesystem paths or filenames. */
export function assertNoNullByte(value: string, message = '잘못된 파일 경로입니다.'): void {
  if (value.includes('\0')) {
    throw new Error(message);
  }
}

/** Reject UNC or Windows device namespace paths (e.g. \\server\share, \\.\, \\?\), including mixed slashes. */
export function isUncOrDevicePath(value: string): boolean {
  const normalized = value.replace(/\//g, '\\');
  return normalized.startsWith('\\\\') || /^\\\?\?\\/.test(normalized);
}

/** Verify lexicographical path containment inside baseDir (excluding baseDir itself). */
export function isPathInsideDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Resolve path segments and guarantee the result stays strictly inside baseDir. */
export function resolveInsideDir(baseDir: string, ...segments: string[]): string {
  assertNoNullByte(baseDir);
  for (const segment of segments) {
    assertNoNullByte(segment);
  }
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, ...segments);
  if (!isPathInsideDir(resolvedBase, target)) {
    throw new Error('허용된 디렉터리 범위를 벗어난 경로입니다.');
  }
  return target;
}

/** Verify a target exists as a regular non-symlink file and resolves via realpath inside realpath(baseDir). */
export async function assertRealFileInsideDir(baseDir: string, targetPath: string): Promise<string> {
  assertNoNullByte(baseDir);
  assertNoNullByte(targetPath);
  if (!isPathInsideDir(baseDir, targetPath)) {
    throw new Error('허용된 디렉터리 범위를 벗어난 경로입니다.');
  }
  const info = await lstat(targetPath);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
    throw new Error('허용되지 않은 파일 형식입니다.');
  }
  const realBase = await realpath(baseDir);
  const realTarget = await realpath(targetPath);
  if (!isPathInsideDir(realBase, realTarget)) {
    throw new Error('허용된 디렉터리 범위를 벗어난 경로입니다.');
  }
  return realTarget;
}

/** Reject any symlink component (including dangling symlinks) inside the relative subpath under baseDir before writing. */
export function assertNoSymlinkInSubpathSync(baseDir: string, targetPath: string): void {
  assertNoNullByte(baseDir);
  assertNoNullByte(targetPath);
  if (!isPathInsideDir(baseDir, targetPath)) {
    throw new Error('허용된 디렉터리 범위를 벗어난 경로입니다.');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  let cur = resolvedBase;
  let deepestExisting = resolvedBase;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    cur = path.join(cur, segment);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error('심볼릭 링크 경로에는 쓸 수 없습니다.');
    }
    deepestExisting = cur;
  }
  if (deepestExisting !== resolvedBase) {
    const realBase = realpathSync(resolvedBase);
    const realDeepest = realpathSync(deepestExisting);
    if (!isPathInsideDir(realBase, realDeepest)) {
      throw new Error('허용된 디렉터리 범위를 벗어난 경로입니다.');
    }
  }
}
