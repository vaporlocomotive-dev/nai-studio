import { randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import sharp from 'sharp';
import { z } from 'zod';
import {
  DEFAULT_SETTINGS,
  type Asset,
  type GuideModule,
  type LlmProfile,
  type Project,
  type ProjectFolder,
  type ProjectSnapshot,
  type RisuPromptPreset,
  type Settings,
  type StylePreset,
} from '../shared/types.js';
import { DEFAULT_GUIDE_MODULES } from './design-workflow.js';
import { validateLlmBaseUrlError, type LlmAgentManager } from './llm-agent.js';
import { ALLOWED_IMAGE_EXTENSIONS, UUID_PATTERN, assertNoSymlinkInSubpathSync, assertRealFileInsideDir, resolveInsideDir } from './path-safety.js';
import { BUILTIN_RISU_PRESET_ID, loadBuiltinRisuPreset } from './risup.js';
import { now } from './store.js';
import { Studio, StudioError } from './studio.js';
import { modelSchema, referenceSchema, settingsSchema, styleGenerationSchema } from './validation.js';
import { validateArchiveEntryName } from './zip-safety.js';

export const BACKUP_FORMAT = 'nyoru-studio-backup';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_ZIP_BYTES = 0xffffffff;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 50_000;
const MAX_COMPRESSION_RATIO = 100;
const DEFAULT_GUIDE_MODULE_IDS = new Set(DEFAULT_GUIDE_MODULES.map(m => m.id));

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
  }
}

async function writeChunk(out: Writable, chunk: Buffer) {
  if (out.destroyed || out.writableEnded) throw new StudioError('백업 다운로드 연결이 중단되었습니다.', 499);
  if (out.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      out.off('drain', onDrain);
      out.off('close', onClose);
      out.off('error', onError);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new StudioError('백업 다운로드 연결이 중단되었습니다.', 499)); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    out.once('drain', onDrain);
    out.once('close', onClose);
    out.once('error', onError);
  });
}

function safeZipEntryName(input: string): string {
  try {
    return validateArchiveEntryName(input);
  } catch (err) {
    throw new StudioError(err instanceof Error ? err.message : '백업 ZIP에 잘못된 경로 이름이 있습니다.', 400);
  }
}

export async function writeZipStream(
  out: Writable,
  entries: AsyncIterable<{ name: string; data: Buffer; compress?: boolean }>,
): Promise<{ entryCount: number; bytesWritten: number }> {
  const centralRecords: Buffer[] = [];
  let offset = 0;
  let entryCount = 0;

  for await (const entry of entries) {
    if (entryCount >= MAX_ZIP_ENTRIES) {
      throw new StudioError('백업 항목이 최대 개수(50,000개)를 초과했습니다.', 413);
    }
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const method = entry.compress ? 8 : 0;
    const payload = method === 8 ? deflateRawSync(uncompressed) : uncompressed;
    const crc = crc32(uncompressed);

    if (
      uncompressed.length > MAX_BACKUP_ZIP_BYTES ||
      payload.length > MAX_BACKUP_ZIP_BYTES ||
      offset + 30 + nameBuf.length + payload.length > MAX_BACKUP_ZIP_BYTES
    ) {
      throw new StudioError('백업 용량이 단일 ZIP 한도(4GB)를 넘었습니다. 히스토리 이미지 제외 옵션을 사용해 주세요.', 413);
    }

    const lfh = Buffer.allocUnsafe(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5981, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    await writeChunk(out, lfh);
    await writeChunk(out, nameBuf);
    if (payload.length) await writeChunk(out, payload);

    const cdfh = Buffer.allocUnsafe(46 + nameBuf.length);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(0x0800, 8);
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt16LE(0, 12);
    cdfh.writeUInt16LE(0x5981, 14);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(payload.length, 20);
    cdfh.writeUInt32LE(uncompressed.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(0, 38);
    cdfh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdfh, 46);
    centralRecords.push(cdfh);

    offset += 30 + nameBuf.length + payload.length;
    entryCount++;
  }

  const cdBuf = Buffer.concat(centralRecords);
  if (offset + cdBuf.length + 22 > MAX_BACKUP_ZIP_BYTES) {
    throw new StudioError('백업 용량이 단일 ZIP 한도(4GB)를 넘었습니다. 히스토리 이미지 제외 옵션을 사용해 주세요.', 413);
  }
  if (entryCount > 0xffff) {
    throw new StudioError('백업 파일 항목 수가 표준 ZIP 한도(65,535개)를 넘었습니다.', 413);
  }
  await writeChunk(out, cdBuf);

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(out, eocd);

  return { entryCount, bytesWritten: offset + cdBuf.length + 22 };
}

interface ZipEntryMeta {
  name: string;
  dataStart: number;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  crc: number;
  directory: boolean;
}

export interface DiskZipReader {
  has(name: string): boolean;
  entries(): ZipEntryMeta[];
  readEntry(name: string, maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}

async function readExact(fh: Awaited<ReturnType<typeof open>>, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (!bytesRead) throw new StudioError('백업 ZIP 파일을 읽는 중 예기치 않게 끝났습니다.');
    done += bytesRead;
  }
  return buf;
}

export async function openZipReader(filePath: string, maxUnpackedBytes = MAX_BACKUP_ZIP_BYTES): Promise<DiskZipReader> {
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat();
    if (info.size < 22) throw new StudioError('손상되었거나 올바른 ZIP 파일이 아닙니다.');
    const tailLen = Math.min(info.size, 65557);
    const tailStart = info.size - tailLen;
    const tail = await readExact(fh, tailLen, tailStart);

    let eocdOffsetInTail = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && tailStart + i + 22 + tail.readUInt16LE(i + 20) === info.size) {
        eocdOffsetInTail = i;
        break;
      }
    }
    if (eocdOffsetInTail < 0) throw new StudioError('손상되었거나 지원하지 않는 ZIP 파일입니다.');

    const eocdPos = tailStart + eocdOffsetInTail;
    const disk = tail.readUInt16LE(eocdOffsetInTail + 4);
    const cdDisk = tail.readUInt16LE(eocdOffsetInTail + 6);
    const diskCount = tail.readUInt16LE(eocdOffsetInTail + 8);
    const count = tail.readUInt16LE(eocdOffsetInTail + 10);
    const cdSize = tail.readUInt32LE(eocdOffsetInTail + 12);
    const cdStart = tail.readUInt32LE(eocdOffsetInTail + 16);

    if (
      disk !== 0 || cdDisk !== 0 || diskCount !== count ||
      count === 0xffff || cdStart === 0xffffffff || cdSize === 0xffffffff
    ) {
      throw new StudioError('분할 ZIP 또는 ZIP64 형식은 지원하지 않습니다.');
    }
    if (count > MAX_ZIP_ENTRIES || cdSize > MAX_MANIFEST_BYTES || cdStart > eocdPos || cdStart + cdSize > eocdPos) {
      throw new StudioError('백업 ZIP의 항목 수 또는 디렉터리 크기가 허용 범위를 넘었습니다.');
    }

    const cd = await readExact(fh, cdSize, cdStart);
    const map = new Map<string, ZipEntryMeta>();
    const seenLower = new Set<string>();
    const ranges: Array<{ localStart: number; end: number }> = [];
    let offset = 0;
    let totalUnpacked = 0;
    let totalDeflatedUnpacked = 0;
    let totalDeflatedCompressed = 0;

    for (let i = 0; i < count; i++) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) {
        throw new StudioError('잘못된 ZIP 중앙 디렉터리입니다.');
      }
      const versionMadeBy = cd.readUInt16LE(offset + 4);
      const flags = cd.readUInt16LE(offset + 8);
      const method = cd.readUInt16LE(offset + 10);
      const crc = cd.readUInt32LE(offset + 16);
      const compressedSize = cd.readUInt32LE(offset + 20);
      const uncompressedSize = cd.readUInt32LE(offset + 24);
      const nameLen = cd.readUInt16LE(offset + 28);
      const extraLen = cd.readUInt16LE(offset + 30);
      const commentLen = cd.readUInt16LE(offset + 32);
      const attributes = cd.readUInt32LE(offset + 38);
      const localOffset = cd.readUInt32LE(offset + 42);
      const end = offset + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new StudioError('잘못된 ZIP 항목이 포함되어 있습니다.');
      }
      if ((flags & 1) || ![0, 8].includes(method)) {
        throw new StudioError('암호화되었거나 지원하지 않는 ZIP 압축 방식입니다.');
      }
      const unixType = (attributes >>> 16) & 0xf000;
      if (unixType && ![0x8000, 0x4000].includes(unixType)) {
        throw new StudioError('ZIP의 심볼릭 링크 또는 특수 파일은 허용되지 않습니다.');
      }
      const hostOs = (versionMadeBy >>> 8) & 0xff;
      if ([0, 10, 11, 14].includes(hostOs) && (attributes & 0x0400) !== 0) {
        throw new StudioError('ZIP의 심볼릭 링크 또는 특수 파일은 허용되지 않습니다.');
      }
      const rawName = cd.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
      const name = safeZipEntryName(rawName);
      const directory = rawName.endsWith('/') || rawName.endsWith('\\') || unixType === 0x4000;
      const lower = name.toLocaleLowerCase('en-US');
      if (name) {
        if (seenLower.has(lower)) throw new StudioError(`ZIP에 중복 경로가 있습니다: ${name}`);
        seenLower.add(lower);
      }
      if (method === 0 && compressedSize !== uncompressedSize) {
        throw new StudioError('ZIP 비압축 항목 크기가 일치하지 않습니다.');
      }
      totalUnpacked += uncompressedSize;
      if (totalUnpacked > maxUnpackedBytes) {
        throw new StudioError('백업 압축 해제 용량이 허용 범위를 넘었습니다.');
      }
      if (method === 8) {
        if (uncompressedSize > 1024 * 1024 && uncompressedSize > Math.max(1, compressedSize) * MAX_COMPRESSION_RATIO) {
          throw new StudioError('ZIP 압축 비율이 비정상적으로 높아 차단되었습니다.');
        }
        totalDeflatedUnpacked += uncompressedSize;
        totalDeflatedCompressed += compressedSize;
      }
      if (localOffset + 30 > cdStart) throw new StudioError('잘못된 ZIP 로컬 헤더 오프셋입니다.');
      const lfh = await readExact(fh, 30, localOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50 || lfh.readUInt16LE(8) !== method || lfh.readUInt16LE(6) !== flags) {
        throw new StudioError('ZIP 로컬 헤더가 일치하지 않습니다.');
      }
      if ((flags & 0x08) === 0) {
        const localCrc = lfh.readUInt32LE(14);
        const localCompressed = lfh.readUInt32LE(18);
        const localSize = lfh.readUInt32LE(22);
        if (localCrc !== crc || localCompressed !== compressedSize || localSize !== uncompressedSize) {
          throw new StudioError('ZIP 로컬 헤더 크기 또는 CRC가 중앙 디렉터리와 일치하지 않습니다.');
        }
      }
      const lNameLen = lfh.readUInt16LE(26);
      const lExtraLen = lfh.readUInt16LE(28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      if (dataStart > cdStart || dataStart + compressedSize > cdStart) {
        throw new StudioError('ZIP 항목 데이터 경계가 잘못되었습니다.');
      }
      const lName = (await readExact(fh, lNameLen, localOffset + 30)).toString('utf8');
      if (lName !== rawName) throw new StudioError('ZIP 항목 이름이 일치하지 않습니다.');
      if (directory && uncompressedSize !== 0) throw new StudioError('디렉터리 항목에 파일 데이터가 있습니다.');
      ranges.push({ localStart: localOffset, end: dataStart + compressedSize });
      if (!directory && name) {
        map.set(name, { name, dataStart, compressedSize, uncompressedSize, method, crc, directory });
      }
      offset = end;
    }
    if (offset !== cd.length) throw new StudioError('지원하지 않는 ZIP 디렉터리 형식입니다.');
    if (totalDeflatedUnpacked > 10 * 1024 * 1024 && totalDeflatedUnpacked > Math.max(1, totalDeflatedCompressed) * MAX_COMPRESSION_RATIO) {
      throw new StudioError('ZIP 전체 압축 비율이 비정상적으로 높아 차단되었습니다.');
    }

    ranges.sort((a, b) => a.localStart - b.localStart);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i - 1]!.end > ranges[i]!.localStart) {
        throw new StudioError('ZIP 항목 영역이 겹쳐 있습니다.');
      }
    }

    return {
      has: name => map.has(name),
      entries: () => [...map.values()],
      async readEntry(name: string, maxBytes: number): Promise<Buffer> {
        const entry = map.get(name);
        if (!entry) throw new StudioError(`백업 파일에서 필요한 항목을 찾지 못했습니다: ${name}`);
        if (entry.uncompressedSize > maxBytes) {
          throw new StudioError(`백업 항목 크기가 허용 한도를 초과했습니다: ${name}`);
        }
        const compressed = entry.compressedSize ? await readExact(fh, entry.compressedSize, entry.dataStart) : Buffer.alloc(0);
        const output = entry.method === 0
          ? compressed
          : inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
        if (output.length !== entry.uncompressedSize || crc32(output) !== entry.crc) {
          throw new StudioError(`백업 ZIP 데이터가 손상되었습니다: ${name}`);
        }
        return output;
      },
      close: () => fh.close(),
    };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

export async function cleanupOrphanedRestoreArtifacts(dataDir: string, importsDir: string): Promise<{ removedDirs: number; removedFiles: number }> {
  let removedDirs = 0;
  let removedFiles = 0;
  const dataEntries = await readdir(dataDir).catch(() => [] as string[]);
  for (const name of dataEntries) {
    if (!name.startsWith('restore-stage-')) continue;
    let target: string;
    try {
      target = resolveInsideDir(dataDir, name);
      const info = await lstat(target).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
      await rm(target, { recursive: true, force: true });
      removedDirs++;
    } catch { /* best-effort cleanup */ }
  }
  const importEntries = await readdir(importsDir).catch(() => [] as string[]);
  for (const name of importEntries) {
    if (!/^restore-[0-9a-f]+\.zip$/i.test(name)) continue;
    let target: string;
    try {
      target = resolveInsideDir(importsDir, name);
      const info = await lstat(target).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile()) continue;
      await unlink(target);
      removedFiles++;
    } catch { /* best-effort cleanup */ }
  }
  return { removedDirs, removedFiles };
}

const safeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const uuidSchema = z.uuid();
const safeText = z.string().max(1_000_000);
const safeShortText = z.string().max(20_000);

const stylePresetBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(160),
  stylePrompt: safeShortText,
  qualityPrompt: safeShortText,
  suffixPrompt: safeShortText,
  negativePrompt: safeShortText,
  generation: z.record(z.string(), z.unknown()).optional(),
  source: z.string().max(500).optional(),
  raw: z.unknown().optional(),
});

const guideModuleBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1000).default(''),
  content: z.string().max(100_000),
  enabled: z.boolean(),
  builtin: z.boolean().optional(),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
});

const risuPresetBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(160),
  sourceFilename: z.string().max(500).optional(),
  builtin: z.boolean().optional(),
  enabled: z.boolean(),
  controls: z.array(z.record(z.string(), z.unknown())).max(1000),
  variables: z.record(z.string().max(160), z.string().max(20_000)),
  blocks: z.array(z.looseObject({
    type: z.string().max(100),
    role: z.string().max(100).optional(),
    name: z.string().max(500).optional(),
    text: z.string().max(200_000).optional(),
  })).max(5000),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
});

const llmProfileBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(120),
  provider: z.enum(['openai-compatible', 'gemini', 'anthropic']),
  baseUrl: z.string().trim().min(1).max(500).superRefine((v, ctx) => {
    const err = validateLlmBaseUrlError(v);
    if (err) ctx.addIssue({ code: 'custom', message: err });
  }),
  model: z.string().trim().min(1).max(200),
  keyHint: z.string().max(100).default('(키 없음)'),
  maxTurns: z.number().int().min(1).max(20).default(8),
  serviceTier: z.enum(['auto', 'flex']).optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  topP: z.number().min(0).max(1).nullable().optional(),
  maxTokens: z.number().int().min(1).max(1_000_000).nullable().optional(),
  frequencyPenalty: z.number().min(-2).max(2).nullable().optional(),
  presencePenalty: z.number().min(-2).max(2).nullable().optional(),
  reasoningEffort: z.enum(['default', 'none', 'low', 'medium', 'high']).optional(),
  geminiSafetyThreshold: z.enum(['default', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF']).optional(),
  isDefault: z.boolean(),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
  apiKey: z.string().max(4096).optional(),
});

const accountBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(160),
  enabled: z.boolean(),
  priority: z.number().int().min(0).max(999),
  token: z.string().trim().min(8).max(4096),
});

const folderBackupSchema = z.looseObject({
  id: uuidSchema,
  name: z.string().trim().min(1).max(160),
  stylePresetId: safeIdSchema.nullable().optional(),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
});

const presetBackupSchema = z.looseObject({
  id: safeIdSchema,
  key: z.string().trim().min(1).max(80).regex(/^[a-z][a-z0-9_\-]{0,79}$/, '감정 키는 소문자 영문으로 시작하고 영문·숫자·밑줄을 사용하세요.'),
  label: z.string().trim().min(1).max(160),
  prompt: safeShortText,
  negativePrompt: safeShortText.default(''),
  enabled: z.boolean(),
  resultAssetId: uuidSchema.nullable(),
  revision: z.number().int().min(0),
  suppressed: z.boolean(),
  interpretation: safeShortText.optional(),
  naturalLanguage: safeShortText.optional(),
  framing: safeShortText.optional(),
  background: safeShortText.optional(),
  width: z.number().int().min(64).max(4096).multipleOf(64).nullable().optional(),
  height: z.number().int().min(64).max(4096).multipleOf(64).nullable().optional(),
  seed: z.number().int().min(0).max(4294967295).nullable().optional(),
  detachCharacterDesign: z.boolean().optional(),
});

const projectBackupSchema = z.looseObject({
  id: safeIdSchema,
  name: z.string().trim().min(1).max(160),
  exportName: z.string().trim().min(1).max(160),
  sheet: safeText,
  characterTags: safeShortText,
  negativeTags: safeShortText,
  characterNaturalLanguage: safeShortText.optional(),
  folderId: uuidSchema.nullable().optional(),
  stylePresetId: safeIdSchema.nullable().optional(),
  presets: z.array(presetBackupSchema).max(500),
  references: z.array(referenceSchema).max(16),
  revision: z.number().int().min(0),
  createdAt: z.string().max(100),
  updatedAt: z.string().max(100),
  source: z.string().max(500).optional(),
  importWarnings: z.array(z.string().max(2000)).max(200).optional(),
  design: z.record(z.string(), z.unknown()).optional(),
});

const assetBackupSchema = z.looseObject({
  id: uuidSchema,
  projectId: safeIdSchema,
  presetId: safeIdSchema.nullable(),
  filename: z.string().max(500),
  mime: z.string().max(100),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
  size: z.number().int().min(1),
  createdAt: z.string().max(100),
  kind: z.enum(['generated', 'imported', 'edited', 'reference']),
  url: z.string().max(500),
  stale: z.boolean().optional(),
  edit: z.record(z.string(), z.unknown()).optional(),
  generation: z.record(z.string(), z.unknown()).optional(),
  archivePath: z.string().min(1).max(500).refine(p => {
    try {
      const normalized = validateArchiveEntryName(p);
      return normalized.startsWith('assets/') && normalized === p;
    } catch {
      return false;
    }
  }),
});

const snapshotBackupSchema = z.looseObject({
  id: safeIdSchema,
  projectId: safeIdSchema,
  folderId: uuidSchema.nullable(),
  batchId: safeIdSchema.nullable().optional(),
  source: z.enum(['ai-plan', 'manual', 'folder-style', 'checkpoint', 'pre-rollback']),
  label: z.string().max(500),
  createdAt: z.string().max(100),
  project: projectBackupSchema,
});

const manifestSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.literal(BACKUP_VERSION),
  createdAt: z.string().max(100),
  appVersion: z.string().max(40).optional(),
  includesSecrets: z.boolean(),
  includeHistoryAssets: z.boolean().optional(),
  theme: z.string().max(40).optional(),
  settings: z.record(z.string(), z.unknown()),
  styles: z.array(stylePresetBackupSchema).max(5000).default([]),
  modules: z.array(guideModuleBackupSchema).max(500).default([]),
  risuPresets: z.array(risuPresetBackupSchema).max(500).default([]),
  llmProfiles: z.array(llmProfileBackupSchema).max(500).default([]),
  accounts: z.array(accountBackupSchema).max(500).optional(),
  activeAccountId: safeIdSchema.nullable().optional(),
  folders: z.array(folderBackupSchema).max(5000).default([]),
  projects: z.array(projectBackupSchema).max(10000).default([]),
  assets: z.array(assetBackupSchema).max(50000).default([]),
  snapshots: z.array(snapshotBackupSchema).max(50000).default([]),
});

export interface BackupExportOptions {
  includeSecrets?: boolean;
  includeHistoryAssets?: boolean;
  theme?: string;
  appVersion?: string;
}

export interface BackupRestoreOptions {
  mode: 'merge' | 'replace';
  applySettings?: boolean;
  restoreSecrets?: boolean;
  llmAgent?: LlmAgentManager;
  selfPort?: number;
}

export interface BackupRestoreResult {
  ok: true;
  mode: 'merge' | 'replace';
  includesSecrets: boolean;
  appliedSecrets: boolean;
  theme: string | null;
  restoredSettings: Settings | null;
  counts: {
    folders: number;
    projects: number;
    assets: number;
    styles: number;
    modules: number;
    risuPresets: number;
    llmProfiles: number;
    accounts: number;
  };
  warnings: string[];
}

function validateBackedSettings(raw: Record<string, unknown>): Settings {
  const merged = { ...DEFAULT_SETTINGS, ...raw };
  const parsed = z.object(settingsSchema.shape).parse(merged) as Settings;
  if (parsed.width * parsed.height > 4194304) {
    throw new StudioError('백업된 설정의 이미지 크기가 4 메가픽셀 한도를 초과합니다.');
  }
  return parsed;
}

function sanitizeStyleGeneration(generation: unknown): StylePreset['generation'] | undefined {
  if (!generation || typeof generation !== 'object' || Array.isArray(generation)) return undefined;
  const direct = styleGenerationSchema.safeParse(generation);
  if (direct.success) {
    return Object.keys(direct.data).length > 0 ? (direct.data as StylePreset['generation']) : undefined;
  }
  const shape = styleGenerationSchema.shape as Record<string, z.ZodType>;
  const src = generation as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, validator] of Object.entries(shape)) {
    if (!(key in src) || src[key] === undefined) continue;
    const field = validator.safeParse(src[key]);
    if (field.success && field.data !== undefined) {
      cleaned[key] = field.data;
    }
  }
  if (!Object.keys(cleaned).length) return undefined;
  const verified = styleGenerationSchema.safeParse(cleaned);
  return verified.success ? (verified.data as StylePreset['generation']) : undefined;
}

export async function exportStudioBackup(
  studio: Studio,
  out: Writable,
  options: BackupExportOptions = {},
): Promise<{ entryCount: number; bytesWritten: number; warnings: string[] }> {
  const includeSecrets = options.includeSecrets === true;
  const includeHistoryAssets = options.includeHistoryAssets !== false;
  const store = studio.store;
  const warnings: string[] = [];

  const settings = store.settings;
  const styles = store.list<StylePreset>('styles');
  const modules = store.list<GuideModule>('modules');
  const risuPresets = store.listAllRisuPresets();
  const llmProfiles = store.exportLlmProfiles(includeSecrets);
  const accounts = includeSecrets ? store.exportAccounts(true) : [];
  const activeAccountId = includeSecrets ? (store.meta<string>('activeAccountId') ?? null) : null;
  const folders = store.list<ProjectFolder>('folders');
  const projects = store.list<Project>('projects');

  const validProjectIds = new Set(projects.map(p => p.id));
  const referencedAssetIds = new Set<string>();
  for (const p of projects) {
    for (const preset of p.presets) {
      if (preset.resultAssetId) referencedAssetIds.add(preset.resultAssetId);
    }
    for (const ref of p.references) referencedAssetIds.add(ref.assetId);
  }

  const allAssets = store.list<Asset>('assets');
  const exportAssets: Array<Asset & { archivePath: string; diskPath: string }> = [];
  const expectedAssetStats = new Map<string, { dev: number; ino: number }>();
  for (const asset of allAssets) {
    if (!validProjectIds.has(asset.projectId)) continue;
    if (!includeHistoryAssets && !referencedAssetIds.has(asset.id)) continue;
    const ext = (path.extname(asset.url) || '.png').toLowerCase();
    if (!UUID_PATTERN.test(asset.id) || !ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      warnings.push(`허용되지 않은 이미지 경로는 제외되었습니다: ${asset.filename} (${asset.id})`);
      continue;
    }
    let diskPath: string;
    try {
      const candidate = resolveInsideDir(store.assetsDir, `${asset.id}${ext}`);
      diskPath = await assertRealFileInsideDir(store.assetsDir, candidate);
      const stat = await lstat(diskPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
        throw new Error('disallowed asset file');
      }
      expectedAssetStats.set(asset.id, { dev: stat.dev, ino: stat.ino });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        warnings.push(`디스크에 없는 이미지 파일은 제외되었습니다: ${asset.filename} (${asset.id})`);
      } else {
        warnings.push(`허용되지 않은 이미지 경로는 제외되었습니다: ${asset.filename} (${asset.id})`);
      }
      continue;
    }
    exportAssets.push({ ...asset, archivePath: `assets/${asset.id}${ext}`, diskPath });
  }

  const snapshots = includeHistoryAssets
    ? store.listAllSnapshots().filter(s => validProjectIds.has(s.projectId))
    : [];

  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now(),
    ...(options.appVersion ? { appVersion: options.appVersion } : {}),
    includesSecrets: includeSecrets,
    includeHistoryAssets,
    ...(options.theme ? { theme: options.theme } : {}),
    settings,
    styles,
    modules,
    risuPresets,
    llmProfiles,
    ...(includeSecrets ? { accounts, activeAccountId } : {}),
    folders,
    projects,
    assets: exportAssets.map(({ diskPath: _, ...rest }) => rest),
    snapshots,
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

  async function* generateEntries(): AsyncIterable<{ name: string; data: Buffer; compress?: boolean }> {
    yield { name: 'studio-backup.json', data: manifestBuf, compress: true };
    for (const asset of exportAssets) {
      const expected = expectedAssetStats.get(asset.id)!;
      let fh: Awaited<ReturnType<typeof open>>;
      try {
        fh = await open(asset.diskPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      } catch {
        throw new StudioError(`백업할 이미지 파일이 허용 범위를 벗어났습니다: ${asset.filename}`, 403);
      }
      let data: Buffer;
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.nlink > 1 || st.size > MAX_ASSET_BYTES) {
          throw new StudioError(`백업할 이미지 파일이 허용 범위를 벗어났습니다: ${asset.filename}`, 403);
        }
        if (st.dev !== expected.dev || st.ino !== expected.ino) {
          throw new StudioError(`백업할 이미지 파일이 읽는 도중 변경되었습니다: ${asset.filename}`, 409);
        }
        data = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await fh.read(data, offset, data.length - offset, offset);
          if (!bytesRead) throw new StudioError(`백업할 이미지 파일이 읽는 도중 변경되었습니다: ${asset.filename}`, 409);
          offset += bytesRead;
        }
        const tail = await fh.read(Buffer.alloc(1), 0, 1, offset);
        if (tail.bytesRead) throw new StudioError(`백업할 이미지 파일이 읽는 도중 변경되었습니다: ${asset.filename}`, 409);
      } catch (err) {
        if (err instanceof StudioError) throw err;
        throw new StudioError(`백업할 이미지 파일을 읽지 못했습니다: ${asset.filename}`, 403);
      } finally {
        await fh.close().catch(() => {});
      }
      yield { name: asset.archivePath, data, compress: false };
    }
  }

  const zipStats = await writeZipStream(out, generateEntries());
  return { ...zipStats, warnings };
}

function normalizeStylePreset(raw: z.infer<typeof stylePresetBackupSchema>): StylePreset {
  const { id: styleId, name, stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, generation, source, raw: rawData } = raw;
  const validatedGeneration = sanitizeStyleGeneration(generation);
  return {
    id: styleId,
    name,
    stylePrompt,
    qualityPrompt,
    suffixPrompt,
    negativePrompt,
    ...(validatedGeneration ? { generation: validatedGeneration } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(rawData !== undefined ? { raw: rawData } : {}),
  };
}

function validateModelOrNull(model: unknown) {
  const parsed = modelSchema.safeParse(model);
  return parsed.success ? parsed.data : undefined;
}

export async function restoreStudioBackup(
  studio: Studio,
  zipFilePath: string,
  options: BackupRestoreOptions,
): Promise<BackupRestoreResult> {
  const store = studio.store;
  const warnings: string[] = [];
  const reader = await openZipReader(zipFilePath);
  const stageDir = resolveInsideDir(store.dataDir, `restore-stage-${randomUUID()}`);
  const writtenFiles: string[] = [];
  const backedUpExisting: Array<{ original: string; backup: string }> = [];

  try {
    if (!reader.has('studio-backup.json')) {
      throw new StudioError('올바른 Nyoru Studio 전체 백업 ZIP이 아닙니다 (studio-backup.json 없음). 폴더 백업은 [파일 가져오기]를 사용해 주세요.');
    }

    let rawJson: unknown;
    try {
      const manifestBytes = await reader.readEntry('studio-backup.json', MAX_MANIFEST_BYTES);
      rawJson = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/u, ''));
    } catch (err) {
      if (err instanceof StudioError) throw err;
      throw new StudioError('백업 매니페스트 JSON이 손상되었거나 읽을 수 없습니다.');
    }

    const parsed = manifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new StudioError(`백업 파일 형식이 올바르지 않습니다: ${firstIssue ? `${firstIssue.path.join('.')}: ${firstIssue.message}` : '검증 실패'}`);
    }
    const manifest = parsed.data;
    const validatedSettings = validateBackedSettings(manifest.settings);

    // Reject duplicate asset IDs or duplicate archivePath references to prevent amplification DoS.
    const seenAssetIds = new Set<string>();
    const seenArchivePaths = new Set<string>();
    const manifestProjectIds = new Set(manifest.projects.map(project => project.id));
    for (const item of manifest.assets) {
      if (seenAssetIds.has(item.id)) {
        throw new StudioError(`백업 매니페스트에 중복된 이미지 ID가 있습니다: ${item.id}`);
      }
      seenAssetIds.add(item.id);
      const normArchive = item.archivePath.toLowerCase();
      if (seenArchivePaths.has(normArchive)) {
        throw new StudioError(`백업 매니페스트에 중복된 이미지 경로가 있습니다: ${item.archivePath}`);
      }
      seenArchivePaths.add(normArchive);
      if (!manifestProjectIds.has(item.projectId)) {
        throw new StudioError(`백업 매니페스트에 존재하지 않는 캐릭터의 이미지가 있습니다: ${item.id}`);
      }
    }

    // Re-check LLM profile URLs against the actual runtime server port when supplied.
    if (options.selfPort !== undefined) {
      for (const lp of manifest.llmProfiles) {
        const urlErr = validateLlmBaseUrlError(lp.baseUrl, options.selfPort);
        if (urlErr) throw new StudioError(`백업된 내장 AI 프로필 주소가 허용되지 않습니다 (${lp.name}): ${urlErr}`);
      }
    }

    const existingAssets = new Map<string, Asset>(store.list<Asset>('assets').map(a => [a.id, a]));
    const assetIdMap = new Map<string, string>();
    const stagedFiles: Array<{ src: string; dest: string }> = [];
    const preparedAssets: Array<{ asset: Asset; isReuse: boolean }> = [];

    assertNoSymlinkInSubpathSync(store.dataDir, stageDir);
    await mkdir(stageDir, { recursive: true });

    // Phase 1: Decode, validate, and stage every asset before modifying SQLite or data/assets.
    for (const item of manifest.assets) {
      if (!reader.has(item.archivePath)) {
        throw new StudioError(`백업 파일에 필요한 이미지 데이터가 누락되었습니다: ${item.archivePath}`);
      }
      let finalId = item.id;
      const existing = options.mode === 'merge' ? existingAssets.get(item.id) : undefined;
      if (existing) {
        const existingExt = path.extname(existing.url).toLowerCase();
        if (UUID_PATTERN.test(existing.id) && ALLOWED_IMAGE_EXTENSIONS.has(existingExt)) {
          const existingPath = resolveInsideDir(store.assetsDir, `${existing.id}${existingExt}`);
          if (existing.projectId === item.projectId && existsSync(existingPath)) {
            assetIdMap.set(item.id, existing.id);
            preparedAssets.push({ asset: existing, isReuse: true });
            continue;
          }
        }
        if (existing.projectId !== item.projectId) {
          finalId = randomUUID();
        }
      }
      assetIdMap.set(item.id, finalId);

      const bytes = await reader.readEntry(item.archivePath, MAX_ASSET_BYTES);
      let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
      try {
        meta = await sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'error' }).metadata();
      } catch {
        throw new StudioError(`백업된 이미지 파일이 손상되었습니다: ${item.filename}`);
      }
      if (!['png', 'webp', 'jpeg'].includes(meta.format ?? '') || (meta.pages ?? 1) !== 1 || !meta.width || !meta.height) {
        throw new StudioError(`지원하지 않는 이미지 형식입니다: ${item.filename}`);
      }
      try {
        await sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'error' }).stats();
      } catch {
        throw new StudioError(`백업된 이미지 파일이 손상되었습니다: ${item.filename}`);
      }
      const ext = meta.format === 'jpeg' ? '.jpg' : `.${meta.format}`;
      const stagePath = resolveInsideDir(stageDir, `${finalId}${ext}`);
      const destPath = resolveInsideDir(store.assetsDir, `${finalId}${ext}`);
      assertNoSymlinkInSubpathSync(stageDir, stagePath);
      assertNoSymlinkInSubpathSync(store.assetsDir, destPath);
      await writeFile(stagePath, bytes, { flag: 'wx' });
      stagedFiles.push({ src: stagePath, dest: destPath });

      const restoredAsset: Asset = {
        ...(item as unknown as Asset),
        id: finalId,
        mime: `image/${meta.format}`,
        width: meta.width,
        height: meta.height,
        size: bytes.length,
        url: `/assets-store/${finalId}${ext}`,
      };
      delete (restoredAsset as unknown as Record<string, unknown>).archivePath;
      preparedAssets.push({ asset: restoredAsset, isReuse: false });
    }

    // Phase 2: Pause background queue / active runs, drain in-flight tick(), move staged assets, and commit atomically in SQLite.
    const wasPaused = store.paused;
    studio.pause();
    if (options.mode === 'replace') studio.abortActive();
    await studio.waitUntilIdle();

    const applySecrets = Boolean(manifest.includesSecrets && options.restoreSecrets !== false);
    const applySettings = options.mode === 'replace' || options.applySettings !== false;
    let restoredAccountCount = 0;

    try {
      // Move staged assets into data/assets with rollback backups for any overwritten target.
      for (const file of stagedFiles) {
        assertNoSymlinkInSubpathSync(store.assetsDir, file.dest);
        const existingInfo = await lstat(file.dest).catch(() => null);
        if (existingInfo) {
          if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) {
            throw new StudioError(`허용되지 않은 기존 이미지 파일 경로입니다: ${path.basename(file.dest)}`);
          }
          const backupPath = resolveInsideDir(stageDir, `prev-${randomUUID()}${path.extname(file.dest)}`);
          try {
            await rename(file.dest, backupPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
              await copyFile(file.dest, backupPath);
              await unlink(file.dest);
            } else {
              throw err;
            }
          }
          backedUpExisting.push({ original: file.dest, backup: backupPath });
        }
        writtenFiles.push(file.dest);
        try {
          await rename(file.src, file.dest);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
            await copyFile(file.src, file.dest, fsConstants.COPYFILE_EXCL);
          } else {
            throw err;
          }
        }
      }

      store.transaction(() => {
        const prevLlmKeys = store.snapshotLlmKeys();
        const prevLlmOrigins = new Map(store.listLlmProfiles().map(p => [p.id, p.baseUrl]));

        if (options.mode === 'replace') {
          store.clearForReplace(!applySecrets);

          // Seed built-in defaults first, then apply backed-up modules & Risu presets on top.
          const ts = now();
          for (const def of DEFAULT_GUIDE_MODULES) {
            store.put<GuideModule>('modules', { ...def, createdAt: ts, updatedAt: ts });
          }
          const builtinRisu = loadBuiltinRisuPreset();
          if (builtinRisu) store.putRisuPreset({ ...builtinRisu, enabled: false });

          store.setMeta('settings', validatedSettings);
          for (const st of manifest.styles) store.put('styles', normalizeStylePreset(st));
          for (const mod of manifest.modules) {
            store.put<GuideModule>('modules', { ...(mod as unknown as GuideModule), builtin: DEFAULT_GUIDE_MODULE_IDS.has(mod.id) });
          }

          let seenEnabledRisu = false;
          for (const rp of manifest.risuPresets) {
            const enabled = rp.enabled && !seenEnabledRisu;
            if (enabled) seenEnabledRisu = true;
            store.putRisuPreset({ ...(rp as unknown as RisuPromptPreset), builtin: rp.id === BUILTIN_RISU_PRESET_ID, enabled });
          }

          let seenDefaultLlm = false;
          for (const lp of manifest.llmProfiles) {
            const isDefault = lp.isDefault && !seenDefaultLlm;
            if (isDefault) seenDefaultLlm = true;
            const { apiKey, ...restProfile } = lp;
            const profileInput: LlmProfile & { apiKey?: string } = {
              ...(restProfile as unknown as LlmProfile),
              isDefault,
              ...(applySecrets && typeof apiKey === 'string' ? { apiKey } : {}),
            };
            const prevUrl = prevLlmOrigins.get(lp.id);
            const prevKey = prevUrl ? prevLlmKeys.get(lp.id) : undefined;
            const fallbackKey = prevUrl && prevKey ? { ...prevKey, baseUrl: prevUrl } : undefined;
            store.restoreLlmProfile(profileInput, true, fallbackKey);
          }
          // Ensure at least one default LLM profile exists if any were restored
          const currentProfiles = store.listLlmProfiles();
          if (currentProfiles.length > 0 && !currentProfiles.some(p => p.isDefault)) {
            store.restoreLlmProfile({ ...currentProfiles[0]!, isDefault: true }, true);
          }

          if (applySecrets && manifest.accounts?.length) {
            for (const acc of manifest.accounts) {
              store.restoreAccount({
                id: acc.id,
                name: acc.name,
                enabled: acc.enabled,
                priority: acc.priority,
                token: acc.token,
              });
              restoredAccountCount++;
            }
            const activeValid = manifest.activeAccountId && manifest.accounts.some(a => a.id === manifest.activeAccountId);
            store.setMeta('activeAccountId', activeValid ? manifest.activeAccountId : manifest.accounts[0]!.id);
          }

          const validStyleIds = new Set(manifest.styles.map(s => s.id));
          const validFolderIds = new Set(manifest.folders.map(f => f.id));
          for (const folder of manifest.folders) {
            const stylePresetId = folder.stylePresetId && validStyleIds.has(folder.stylePresetId) ? folder.stylePresetId : null;
            store.put<ProjectFolder>('folders', { ...(folder as unknown as ProjectFolder), stylePresetId });
          }

          const assetsByProject = new Map<string, Set<string>>();
          const assetPresetById = new Map<string, string | null>();
          for (const { asset } of preparedAssets) {
            store.put('assets', asset);
            let set = assetsByProject.get(asset.projectId);
            if (!set) { set = new Set(); assetsByProject.set(asset.projectId, set); }
            set.add(asset.id);
            assetPresetById.set(asset.id, asset.presetId);
          }

          const restoredProjectIds = new Set<string>();
          for (const proj of manifest.projects) {
            const projAssets = assetsByProject.get(proj.id) ?? new Set<string>();
            const folderId = proj.folderId && validFolderIds.has(proj.folderId) ? proj.folderId : null;
            const stylePresetId = proj.stylePresetId && validStyleIds.has(proj.stylePresetId) ? proj.stylePresetId : null;
            const normalizedProj = normalizeRestoredProject(proj, folderId, stylePresetId, assetIdMap, projAssets, assetPresetById);
            store.put('projects', normalizedProj);
            restoredProjectIds.add(normalizedProj.id);
          }

          for (const snap of manifest.snapshots) {
            if (!restoredProjectIds.has(snap.projectId)) continue;
            if (store.getSnapshot(snap.id)) continue;
            const projAssets = assetsByProject.get(snap.projectId) ?? new Set<string>();
            const folderId = snap.folderId && validFolderIds.has(snap.folderId) ? snap.folderId : null;
            const stylePresetId = snap.project.stylePresetId && validStyleIds.has(snap.project.stylePresetId) ? snap.project.stylePresetId : null;
            store.addSnapshot({
              ...(snap as unknown as ProjectSnapshot),
              folderId,
              project: normalizeRestoredProject(snap.project, folderId, stylePresetId, assetIdMap, projAssets, assetPresetById),
            });
          }

          store.setMeta('paused', true);
          store.bump();
        } else {
          // merge mode
          if (applySettings) {
            store.setMeta('settings', validatedSettings);
            for (const st of manifest.styles) store.put('styles', normalizeStylePreset(st));
            for (const mod of manifest.modules) {
              store.put<GuideModule>('modules', { ...(mod as unknown as GuideModule), builtin: DEFAULT_GUIDE_MODULE_IDS.has(mod.id) });
            }

            const backedEnabled = manifest.risuPresets.find(rp => rp.enabled);
            if (backedEnabled) {
              for (const existingRisu of store.listAllRisuPresets()) {
                if (existingRisu.enabled) store.putRisuPreset({ ...existingRisu, enabled: false });
              }
            }
            let seenEnabled = false;
            for (const rp of manifest.risuPresets) {
              const enabled = rp.enabled && !seenEnabled;
              if (enabled) seenEnabled = true;
              store.putRisuPreset({ ...(rp as unknown as RisuPromptPreset), builtin: rp.id === BUILTIN_RISU_PRESET_ID, enabled });
            }
          } else {
            for (const st of manifest.styles) {
              if (!store.get<StylePreset>('styles', st.id)) store.put('styles', normalizeStylePreset(st));
            }
            for (const mod of manifest.modules) {
              if (!DEFAULT_GUIDE_MODULE_IDS.has(mod.id) && !store.get<GuideModule>('modules', mod.id)) {
                store.put<GuideModule>('modules', { ...(mod as unknown as GuideModule), builtin: false });
              }
            }
            for (const rp of manifest.risuPresets) {
              if (!store.getRisuPreset(rp.id)) {
                store.putRisuPreset({ ...(rp as unknown as RisuPromptPreset), builtin: rp.id === BUILTIN_RISU_PRESET_ID, enabled: false });
              }
            }
          }

          const existingProfiles = store.listLlmProfiles();
          let hasDefaultLlm = existingProfiles.some(p => p.isDefault);
          for (const lp of manifest.llmProfiles) {
            const existsLocally = Boolean(store.getLlmProfile(lp.id));
            if (!applySettings && existsLocally) continue;
            const existingProfile = store.getLlmProfile(lp.id);
            const isDefault = existingProfile
              ? existingProfile.isDefault
              : (!hasDefaultLlm && lp.isDefault);
            if (!existingProfile && isDefault) hasDefaultLlm = true;
            const { apiKey, ...restProfile } = lp;
            const profileInput: LlmProfile & { apiKey?: string } = {
              ...(restProfile as unknown as LlmProfile),
              isDefault,
              ...(applySecrets && typeof apiKey === 'string' ? { apiKey } : {}),
            };
            store.restoreLlmProfile(profileInput, true);
          }
          const finalProfiles = store.listLlmProfiles();
          if (finalProfiles.length > 0 && !finalProfiles.some(p => p.isDefault)) {
            store.restoreLlmProfile({ ...finalProfiles[0]!, isDefault: true }, true);
          }

          if (applySecrets && manifest.accounts?.length) {
            const existingTokens = new Set(store.exportAccounts(true).map(a => a.token).filter(Boolean));
            const existingAccIds = new Set(store.accounts().map(a => a.id));
            for (const acc of manifest.accounts) {
              const trimmed = acc.token.trim();
              if (existingTokens.has(trimmed)) continue;
              const accId = existingAccIds.has(acc.id) ? randomUUID() : acc.id;
              store.restoreAccount({
                id: accId,
                name: acc.name,
                enabled: acc.enabled,
                priority: acc.priority,
                token: trimmed,
              });
              existingTokens.add(trimmed);
              existingAccIds.add(accId);
              restoredAccountCount++;
            }
            if (!store.meta<string>('activeAccountId')) {
              const firstEnabled = store.accounts().find(a => a.enabled) ?? store.accounts()[0];
              if (firstEnabled) store.setMeta('activeAccountId', firstEnabled.id);
            }
          }

          const existingStyles = new Set(store.list<StylePreset>('styles').map(s => s.id));
          const existingFolders = store.list<ProjectFolder>('folders');
          const folderById = new Map(existingFolders.map(f => [f.id, f]));
          const folderByName = new Map(existingFolders.map(f => [f.name.normalize('NFC').toLocaleLowerCase('en-US'), f]));
          const folderIdMap = new Map<string, string>();

          for (const folder of manifest.folders) {
            const byId = folderById.get(folder.id);
            if (byId) {
              folderIdMap.set(folder.id, byId.id);
              continue;
            }
            const byName = folderByName.get(folder.name.normalize('NFC').toLocaleLowerCase('en-US'));
            if (byName) {
              folderIdMap.set(folder.id, byName.id);
              continue;
            }
            const stylePresetId = folder.stylePresetId && existingStyles.has(folder.stylePresetId) ? folder.stylePresetId : null;
            const createdFolder: ProjectFolder = { ...(folder as unknown as ProjectFolder), stylePresetId };
            store.put('folders', createdFolder);
            folderById.set(createdFolder.id, createdFolder);
            folderByName.set(createdFolder.name.normalize('NFC').toLocaleLowerCase('en-US'), createdFolder);
            folderIdMap.set(folder.id, createdFolder.id);
          }

          const assetsByProject = new Map<string, Set<string>>();
          const assetPresetById = new Map<string, string | null>();
          for (const existing of store.list<Asset>('assets')) {
            let set = assetsByProject.get(existing.projectId);
            if (!set) { set = new Set(); assetsByProject.set(existing.projectId, set); }
            set.add(existing.id);
            assetPresetById.set(existing.id, existing.presetId);
          }
          for (const { asset, isReuse } of preparedAssets) {
            if (!isReuse) store.put('assets', asset);
            let set = assetsByProject.get(asset.projectId);
            if (!set) { set = new Set(); assetsByProject.set(asset.projectId, set); }
            set.add(asset.id);
            assetPresetById.set(asset.id, asset.presetId);
          }

          const validFolderIds = new Set(store.list<ProjectFolder>('folders').map(f => f.id));
          const restoredProjectIds = new Set<string>();
          for (const proj of manifest.projects) {
            const existingProj = store.get<Project>('projects', proj.id);
            if (existingProj) {
              store.addSnapshot({
                id: randomUUID(),
                projectId: existingProj.id,
                folderId: existingProj.folderId ?? null,
                batchId: null,
                source: 'checkpoint',
                label: '백업 병합 복원 전 자동 백업',
                createdAt: now(),
                project: structuredClone(existingProj),
              });
              for (const j of studio.store.list<{ id: string; projectId: string; status: string }>('jobs')) {
                if (j.projectId === proj.id && ['queued', 'waiting', 'running'].includes(j.status)) {
                  studio.cancelJob(j.id);
                }
              }
            }
            const remappedFolder = proj.folderId ? (folderIdMap.get(proj.folderId) ?? (validFolderIds.has(proj.folderId) ? proj.folderId : null)) : null;
            const stylePresetId = proj.stylePresetId && existingStyles.has(proj.stylePresetId) ? proj.stylePresetId : null;
            const projAssets = assetsByProject.get(proj.id) ?? new Set<string>();
            const normalizedProj = normalizeRestoredProject(proj, remappedFolder, stylePresetId, assetIdMap, projAssets, assetPresetById);
            store.put('projects', normalizedProj);
            restoredProjectIds.add(normalizedProj.id);
          }

          for (const snap of manifest.snapshots) {
            if (!restoredProjectIds.has(snap.projectId)) continue;
            if (store.getSnapshot(snap.id)) continue;
            const remappedFolder = snap.folderId ? (folderIdMap.get(snap.folderId) ?? (validFolderIds.has(snap.folderId) ? snap.folderId : null)) : null;
            const stylePresetId = snap.project.stylePresetId && existingStyles.has(snap.project.stylePresetId) ? snap.project.stylePresetId : null;
            const projAssets = assetsByProject.get(snap.projectId) ?? new Set<string>();
            store.addSnapshot({
              ...(snap as unknown as ProjectSnapshot),
              folderId: remappedFolder,
              project: normalizeRestoredProject(snap.project, remappedFolder, stylePresetId, assetIdMap, projAssets, assetPresetById),
            });
          }

          store.bump();
        }
      });
    } catch (err) {
      for (const filePath of writtenFiles) {
        await unlink(filePath).catch(() => {});
      }
      for (let i = backedUpExisting.length - 1; i >= 0; i--) {
        const entry = backedUpExisting[i]!;
        try {
          await rename(entry.backup, entry.original);
        } catch (restoreErr) {
          if ((restoreErr as NodeJS.ErrnoException).code === 'EXDEV') {
            await copyFile(entry.backup, entry.original).catch(() => {});
          }
        }
      }
      if (!wasPaused) studio.resume();
      throw err;
    }

    // A merge restore only pauses the queue while files/SQLite are swapped; restore the previous running state.
    // Replace restore intentionally leaves the queue paused (active jobs were cleared).
    if (options.mode === 'merge' && !wasPaused) studio.resume();

    if (options.mode === 'replace') {
      studio.abortActive();
      studio.clearJobs({ scope: 'active' });
      options.llmAgent?.resetForReplace(studio);
    }

    // Phase 3: Remove orphaned regular non-symlink files on disk in replace mode.
    if (options.mode === 'replace') {
      const keepFilenames = new Set(
        store.list<Asset>('assets').map(a => (a.id + path.extname(a.url)).toLowerCase()),
      );
      const entriesOnDisk = await readdir(store.assetsDir);
      for (const name of entriesOnDisk) {
        if (keepFilenames.has(name.toLowerCase())) continue;
        let target: string;
        try {
          target = resolveInsideDir(store.assetsDir, name);
        } catch {
          continue;
        }
        const info = await lstat(target).catch(() => null);
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
        await unlink(target).catch(() => {});
      }
    }

    if (manifest.includesSecrets && options.restoreSecrets === false) {
      warnings.push('백업 파일에 계정 토큰·API 키가 포함되어 있었지만 선택에 따라 복원하지 않았습니다.');
    }

    return {
      ok: true,
      mode: options.mode,
      includesSecrets: manifest.includesSecrets,
      appliedSecrets: applySecrets,
      theme: applySettings ? (manifest.theme ?? null) : null,
      restoredSettings: applySettings ? store.settings : null,
      counts: {
        folders: manifest.folders.length,
        projects: manifest.projects.length,
        assets: preparedAssets.length,
        styles: manifest.styles.length,
        modules: manifest.modules.length,
        risuPresets: manifest.risuPresets.length,
        llmProfiles: manifest.llmProfiles.length,
        accounts: restoredAccountCount,
      },
      warnings,
    };
  } finally {
    await reader.close().catch(() => {});
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

function normalizeRestoredProject(
  proj: z.infer<typeof projectBackupSchema>,
  folderId: string | null,
  stylePresetId: string | null,
  assetIdMap: Map<string, string>,
  validProjectAssetIds: Set<string>,
  assetPresetById: Map<string, string | null>,
): Project {
  const presets = proj.presets.map(preset => {
    const mappedAsset = preset.resultAssetId ? (assetIdMap.get(preset.resultAssetId) ?? preset.resultAssetId) : null;
    const ownsAsset = mappedAsset !== null && validProjectAssetIds.has(mappedAsset) && assetPresetById.get(mappedAsset) === preset.id;
    const resultAssetId = ownsAsset ? mappedAsset : null;
    return {
      ...(preset as unknown as Project['presets'][number]),
      resultAssetId,
      suppressed: resultAssetId ? false : Boolean(preset.suppressed),
    };
  });
  const references = proj.references
    .map(ref => {
      const mapped = assetIdMap.get(ref.assetId) ?? ref.assetId;
      return { ...ref, assetId: mapped };
    })
    .filter(ref => validProjectAssetIds.has(ref.assetId));

  let design = proj.design as Project['design'] | undefined;
  if (design && typeof design === 'object') {
    const promptModel = validateModelOrNull((design as { promptModel?: unknown }).promptModel);
    design = {
      ...design,
      ...(promptModel ? { promptModel } : {}),
    };
  }

  return {
    ...(proj as unknown as Project),
    folderId,
    stylePresetId,
    presets,
    references,
    ...(design ? { design } : {}),
  };
}
