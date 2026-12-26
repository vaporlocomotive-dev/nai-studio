import path from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, inflateSync } from 'node:zlib';
import tar from 'tar-stream';
import type { CharacterDesign, ReferenceMode, StylePreset } from '../shared/types.js';
import { styleGenerationSchema } from './validation.js';
import { readSafeZip, validateArchiveEntryName } from './zip-safety.js';

export interface ImportedPreset {
  key: string; label: string; prompt: string; negativePrompt?: string; enabled?: boolean;
  framing?: string; background?: string; width?: number | null; height?: number | null;
  seed?: number | null; detachCharacterDesign?: boolean; interpretation?: string; naturalLanguage?: string;
}
export interface ImportedRefMeta {
  enabled: boolean; strength: number; fidelity: number; mode: ReferenceMode; preferSameOutfit?: boolean;
}
export interface ImportedImage {
  filename: string; buffer: Buffer; presetKey?: string;
  kind?: 'generated' | 'imported' | 'edited' | 'reference';
  select?: boolean; refMeta?: ImportedRefMeta;
}
export interface ImportedProject {
  name: string; exportName?: string; sheet: string; characterTags?: string; characterNaturalLanguage?: string; negativeTags?: string;
  design?: CharacterDesign; presets?: ImportedPreset[]; images?: ImportedImage[]; references?: unknown[]; source?: string; raw?: unknown;
  stylePresetIndex?: number;
}
export interface ImportResult { projects: ImportedProject[]; styles: Array<Omit<StylePreset, 'id'>>; warnings: string[]; skipRawArchive?: boolean }
export interface ImportLimits { inputBytes: number; unpackedBytes: number; entries: number; projects: number; metadataBytes: number }
export const IMPORT_LIMITS: Readonly<ImportLimits> = {
  inputBytes: 200 * 1024 * 1024, unpackedBytes: 500 * 1024 * 1024,
  entries: 10000, projects: 1000, metadataBytes: 16 * 1024 * 1024,
};
type JsonObject = Record<string, unknown>;
type Archive = Map<string, Buffer>;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const imageExtension = /\.(png|jpe?g|webp|gif|avif)$/iu;
const object = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const basename = (name: string): string => name.replaceAll('\\', '/').split('/').pop() || '가져온 파일';
const stem = (name: string): string => basename(name).replace(/\.[^.]+$/u, '');
const json = (buffer: Buffer): unknown => {
  if (buffer.length > IMPORT_LIMITS.metadataBytes) throw new Error('메타데이터 파일 크기가 16MB 제한을 초과했습니다.');
  return JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/u, ''));
};
function warn(result: ImportResult, message: string) { if (!result.warnings.includes(message)) result.warnings.push(message); }

function safeSuggestedName(value: string, result: ImportResult, label: string): string {
  let safe = value.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/[. ]+$/u, '') || 'unnamed';
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(safe)) safe = `_${safe}`;
  while (Buffer.byteLength(safe, 'utf8') > 100) safe = [...safe].slice(0, -1).join('');
  if (safe !== value) warn(result, `${label} ${JSON.stringify(value)}의 파일 이름 제안은 ${JSON.stringify(safe)}입니다. 이름을 직접 수정할 수 있습니다.`);
  return safe;
}

/** Archives stay in memory. Refuse ambiguous paths and all links before reading their contents. */
function readZip(buffer: Buffer): Archive {
  return readSafeZip(buffer, {
    maxEntries: IMPORT_LIMITS.entries,
    maxUnpackedBytes: IMPORT_LIMITS.unpackedBytes,
    maxCompressionRatio: 100,
  });
}

async function readTar(buffer: Buffer): Promise<Archive> {
  return new Promise((resolve, reject) => {
    const parser = tar.extract();
    const files: Archive = new Map();
    const seen = new Set<string>();
    let count = 0, total = 0, failed = false;
    const fail = (error: Error) => { if (!failed) { failed = true; parser.destroy(); reject(error); } };
    parser.on('error', fail);
    parser.on('entry', (header, stream, next) => {
      try {
        if (++count > IMPORT_LIMITS.entries) throw new Error('압축 파일 항목이 10,000개를 넘습니다.');
        if (header.type !== 'file' && header.type !== 'directory') throw new Error('TAR의 링크/특수 파일은 허용되지 않습니다.');
        const name = validateArchiveEntryName(header.name);
        if (name && seen.has(name.toLocaleLowerCase('en-US'))) throw new Error(`TAR에 중복 경로가 있습니다: ${name}`);
        if (name) seen.add(name.toLocaleLowerCase('en-US'));
        const size = header.size ?? 0;
        if (!Number.isSafeInteger(size) || size < 0 || (total += size) > IMPORT_LIMITS.unpackedBytes) throw new Error('압축 해제 용량이 허용 범위를 넘습니다.');
        if (header.type === 'directory' && size !== 0) throw new Error('디렉터리에 파일 데이터가 있습니다.');
        const chunks: Buffer[] = [];
        let bytes = 0;
        stream.on('data', chunk => {
          if (!Buffer.isBuffer(chunk)) { fail(new Error('TAR 데이터 형식이 잘못되었습니다.')); return; }
          bytes += chunk.length;
          if (bytes > size) fail(new Error('TAR 항목 크기가 일치하지 않습니다.')); else chunks.push(chunk);
        });
        stream.on('error', fail);
        stream.on('end', () => {
          if (failed) return;
          if (bytes !== size) { fail(new Error('TAR 항목 크기가 일치하지 않습니다.')); return; }
          if (header.type === 'file' && name) files.set(name, Buffer.concat(chunks));
          next();
        });
      } catch (error) { stream.resume(); fail(error as Error); }
    });
    parser.on('finish', () => { if (!failed) resolve(files); });
    Readable.from([buffer]).on('error', fail).pipe(parser);
  });
}

function pngTexts(buffer: Buffer): Map<string, string> {
  const texts = new Map<string, string>();
  let offset = 8, metadata = 0;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset), type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) throw new Error('PNG 청크 크기가 잘못되었습니다.');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (['tEXt', 'zTXt', 'iTXt'].includes(type)) {
      const nul = data.indexOf(0);
      if (nul <= 0 || nul > 79) throw new Error('PNG 텍스트 키가 잘못되었습니다.');
      const keyword = data.toString('latin1', 0, nul);
      let textData: Buffer;
      if (type === 'tEXt') textData = data.subarray(nul + 1);
      else if (type === 'zTXt') {
        if (data[nul + 1] !== 0) throw new Error('PNG 텍스트 압축 방식이 지원되지 않습니다.');
        textData = inflateSync(data.subarray(nul + 2), { maxOutputLength: IMPORT_LIMITS.metadataBytes });
      } else {
        const compressed = data[nul + 1], method = data[nul + 2];
        const langEnd = data.indexOf(0, nul + 3), translatedEnd = langEnd >= 0 ? data.indexOf(0, langEnd + 1) : -1;
        if (translatedEnd < 0 || method !== 0 || ![0, 1].includes(compressed)) throw new Error('PNG 국제 텍스트 형식이 잘못되었습니다.');
        textData = compressed ? inflateSync(data.subarray(translatedEnd + 1), { maxOutputLength: IMPORT_LIMITS.metadataBytes }) : data.subarray(translatedEnd + 1);
      }
      metadata += textData.length;
      if (metadata > IMPORT_LIMITS.metadataBytes) throw new Error('PNG 메타데이터가 16 MB를 넘습니다.');
      texts.set(keyword, textData.toString('utf8'));
    }
    offset += length + 12;
    if (type === 'IEND') break;
  }
  return texts;
}

function pushProject(result: ImportResult, project: ImportedProject) {
  if (result.projects.length >= IMPORT_LIMITS.projects) throw new Error('한 번에 가져올 캐릭터는 최대 1,000명입니다.');
  project.exportName ??= safeSuggestedName(project.name, result, '캐릭터');
  result.projects.push(project);
}

function importStyle(value: unknown, result: ImportResult, source: string, fallback = ''): boolean {
  const entry = object(value);
  if (!entry) return false;
  const nested = object(entry.preset) ?? object(entry.data);
  const raw = nested && ('frontPrompt' in nested || 'backPrompt' in nested) ? nested : entry;
  const type = str(raw.type) || str(entry.type);
  if (!['style', 'SDImageGen', 'SDImageGenEasy'].includes(type)) return false;
  const name = str(entry.name) || str(raw.name) || fallback || '가져온 그림체';
  result.styles.push({ name, stylePrompt: str(raw.frontPrompt), qualityPrompt: '', suffixPrompt: str(raw.backPrompt), negativePrompt: str(raw.uc), source, raw: value });
  return true;
}

function addArchiveImages(project: ImportedProject, files: Archive, prefix: string, sceneKeys?: Map<string, string>) {
  for (const [name, buffer] of files) {
    if (!name.startsWith(prefix) || !imageExtension.test(name)) continue;
    const relative = name.slice(prefix.length);
    if (sceneKeys) {
      const parts = relative.split('/');
      if (parts[0] === 'outs' && parts.length >= 3) project.images!.push({ filename: basename(relative), buffer, presetKey: sceneKeys.get(parts[1]), kind: 'imported' });
      else if (['references', 'vibes'].includes(parts[0])) project.images!.push({ filename: basename(relative), buffer, kind: 'reference' });
      else if (parts[0] === 'inpaints' && parts.length >= 3) project.images!.push({ filename: basename(relative), buffer, kind: 'imported' });
    } else if (relative !== 'card.png') project.images!.push({ filename: basename(relative), buffer, kind: 'imported' });
  }
}

function importSDProject(data: JsonObject, result: ImportResult, source: string, files?: Archive, prefix = '') {
  const name = str(data.name) || stem(source);
  const shareds = object(data.presetShareds) ?? {};
  const workflow = object(data.selectedWorkflow);
  const shared = object(shareds[str(workflow?.workflowType)]) ?? object(shareds.SDImageGenEasy) ?? {};
  const project: ImportedProject = { name, sheet: `SDStudio 프로젝트: ${name}`, characterTags: str(shared.characterPrompt), negativeTags: str(shared.uc), presets: [], images: [], source, raw: data };
  const used = new Set<string>(), sceneKeys = new Map<string, string>();
  for (const [mapKey, entry] of Object.entries(object(data.scenes) ?? {})) {
    const scene = object(entry);
    if (!scene) { warn(result, `${name}: 읽을 수 없는 씬 ${mapKey}는 원문에 보존했습니다.`); continue; }
    const label = str(scene.name) || mapKey;
    let key = safeSuggestedName(label, result, '씬');
    const base = key;
    let suffix = 2;
    while (used.has(key.toLocaleLowerCase('en-US'))) key = `${base}_${suffix++}`;
    if (base !== key) warn(result, `${name}: 겹치는 씬 키 ${base}의 제안 이름을 ${key}로 구분했습니다.`);
    used.add(key.toLocaleLowerCase('en-US')); sceneKeys.set(mapKey, key); sceneKeys.set(label, key);
    const slots = array(scene.slots);
    const parts: string[] = [], complex: boolean[] = [];
    for (const slot of slots) {
      const choices = array(slot).map(object).filter((item): item is JsonObject => !!item && item.enabled !== false);
      if (choices.length === 1) parts.push(str(choices[0].prompt));
      else complex.push(true);
    }
    if (!slots.length && typeof scene.prompt === 'string') parts.push(scene.prompt);
    const multiple = complex.length > 0;
    if (multiple) warn(result, `${name} / ${label}: 여러 프롬프트 조합 또는 비어 있는 조합 칸이 있어 자동 생성은 껐습니다. 원문을 보존했으며 사용할 조합을 직접 정해야 합니다.`);
    const prompt = multiple ? '' : [str(data.extraPrompt), ...parts].filter(Boolean).join(', ');
    project.presets!.push({ key, label, prompt, negativePrompt: str(scene.uc), enabled: !multiple });
  }
  const groups = Array.isArray(data.presets) ? [data.presets] : Object.values(object(data.presets) ?? {});
  for (const group of groups) for (const preset of array(group)) {
    if (!importStyle(preset, result, source)) warn(result, `${name}: 지원하지 않는 그림체/워크플로 설정은 원문에 보존했습니다.`);
  }
  if (Object.keys(object(data.inpaints) ?? {}).length) warn(result, `${name}: 변형 씬 설정은 원문에 보존했으며 자동 인페인트/Emotion 작업으로 실행하지 않습니다.`);
  if (str(shared.backgroundPrompt)) warn(result, `${name}: SDStudio의 공통 배경 프롬프트는 원문에 보존했습니다. 현재 사용자의 공통 배경 설정을 덮어쓰지 않습니다.`);
  if (Object.keys(object(data.library) ?? {}).length) warn(result, `${name}: 프롬프트 조각 라이브러리를 원문에 보존했습니다. 조각 참조/랜덤 문법은 생성 전에 확인해야 합니다.`);
  if (array(shared.vibes).length || array(shared.characterReferences).length || data.characterPresets) warn(result, `${name}: 바이브·참조·캐릭터 사전 설정은 원문에 보존했습니다. 참조 이미지는 자동 활성화되지 않습니다.`);
  if (files) addArchiveImages(project, files, prefix, sceneKeys);
  else if (array(shared.characterReferences).length || Object.keys(object(data.scenes) ?? {}).some(k => array(object((data.scenes as JsonObject)[k])?.imageMap).length)) warn(result, `${name}: JSON이 가리키는 외부 이미지 파일은 포함되지 않았습니다.`);
  if (project.images!.length > 1) warn(result, `${name}: 기존 이미지 ${project.images!.length}장은 자료로 가져오며 대표 결과를 자동 선택하지 않습니다.`);
  warn(result, '가져온 SDStudio 그림체는 보관용 후보입니다. 활성 그림체·품질·구도·배경 설정은 바꾸지 않습니다. 모델/샘플러 등 원본 설정은 원문에서 확인할 수 있습니다.');
  pushProject(result, project);
}

function cardData(value: JsonObject): JsonObject | undefined {
  if (str(value.spec).startsWith('chara_card_')) return object(value.data);
  if (value.scripts !== undefined || value.dependencies !== undefined || value.devDependencies !== undefined || value.lockfileVersion !== undefined) return undefined;
  if (typeof value.name === 'string' && ['description', 'personality', 'scenario', 'first_mes', 'mes_example'].some(key => key in value)) return value;
  return undefined;
}

function importCard(value: JsonObject, result: ImportResult, source: string, files?: Archive, prefix = '', avatar?: Buffer) {
  const data = cardData(value)!;
  const name = str(data.name) || stem(source);
  const extensions = object(data.extensions) ?? {};
  const nai = object(extensions.nai_studio) ?? object(extensions.nai) ?? {};
  const tags = str(nai.characterTags) || str(nai.tags) || str(data.nai_tags);
  const project: ImportedProject = { name, sheet: JSON.stringify(value, null, 2), characterTags: tags, source, raw: value, images: [] };
  if (avatar) project.images!.push({ filename: basename(source), buffer: avatar, kind: 'reference' });
  if (files) {
    const seen = new Set<string>();
    for (const value of array(data.assets)) {
      const asset = object(value); if (!asset) continue;
      const uri = str(asset.uri);
      if (/^https?:/iu.test(uri)) { warn(result, `${name}: 외부 주소의 에셋은 다운로드하지 않았습니다: ${uri}`); continue; }
      if (!/^(?:embeded|embedded):\/\//iu.test(uri)) continue;
      const relative = validateArchiveEntryName(uri.replace(/^(?:embeded|embedded):\/\//iu, ''));
      const entry = `${prefix}${relative}`;
      const bytes = files.get(entry);
      if (!bytes) { warn(result, `${name}: 카드가 참조한 에셋을 찾지 못했습니다: ${relative}`); continue; }
      if (!imageExtension.test(relative)) continue;
      seen.add(entry);
      const assetName = str(asset.name);
      project.images!.push({ filename: basename(relative), buffer: bytes, presetKey: str(asset.type) === 'emotion' && assetName ? safeSuggestedName(assetName, result, '감정 에셋') : undefined, kind: ['icon', 'reference'].includes(str(asset.type)) ? 'reference' : 'imported' });
    }
    for (const [entry, bytes] of files) {
      if (!entry.startsWith(prefix) || seen.has(entry) || !imageExtension.test(entry)) continue;
      project.images!.push({ filename: basename(entry), buffer: bytes, kind: 'imported' });
    }
  }
  if (project.images!.length) warn(result, `${name}: 카드 이미지는 자료로 가져오며 생성 결과나 참조로 자동 활성화하지 않습니다.`);
  pushProject(result, project);
}

function importJson(value: unknown, result: ImportResult, source: string, files?: Archive, prefix = '', depth = 0) {
  if (depth > 5) { warn(result, `${source}: 중첩 자료 구조가 너무 깊어 건너뛰었습니다.`); return; }
  if (Array.isArray(value)) {
    if (value.length > IMPORT_LIMITS.projects) throw new Error('한 번에 가져올 목록은 최대 1,000개입니다.');
    value.forEach((item, i) => importJson(item, result, `${source} #${i + 1}`, files, prefix, depth + 1)); return;
  }
  const data = object(value);
  if (!data) { warn(result, `${source}: 지원하지 않는 JSON 구조입니다.`); return; }
  if (cardData(data)) { importCard(data, result, source, files, prefix); return; }
  if (object(data.scenes) && (object(data.presets) || Array.isArray(data.presets))) { importSDProject(data, result, source, files, prefix); return; }
  if (importStyle(data, result, source)) { warn(result, '가져온 그림체는 후보로 저장하며 활성 공통 설정을 덮어쓰지 않습니다.'); return; }
  for (const key of ['characters', 'cards', 'projects']) {
    if (Array.isArray(data[key])) { importJson(data[key], result, source, files, prefix, depth + 1); return; }
  }
  if (Array.isArray(data.presets)) {
    let found = false;
    for (const entry of data.presets) found = importStyle(entry, result, source) || found;
    if (found) { warn(result, '프리셋 묶음은 그림체 후보로 가져왔으며 활성 공통 설정은 그대로 유지됩니다.'); return; }
  }
  warn(result, `${source}: 지원하지 않는 JSON 유형입니다. 원본 파일은 변경하지 않았습니다.`);
}

function importPNG(buffer: Buffer, result: ImportResult, source: string) {
  const texts = pngTexts(buffer);
  for (const keyword of ['ccv3', 'chara']) {
    const value = texts.get(keyword); if (!value) continue;
    try {
      const decoded = object(json(Buffer.from(value.trim(), 'base64')));
      if (decoded && cardData(decoded)) { importCard(decoded, result, source, undefined, '', buffer); return; }
    } catch { warn(result, `${source}: ${keyword} 카드 메타데이터를 읽지 못했습니다.`); }
  }
  for (const text of texts.values()) {
    if (!text.startsWith('json:')) continue;
    const projectsBefore = result.projects.length;
    const stylesBefore = result.styles.length;
    try {
      const decoded = json(Buffer.from(text.slice(5), 'base64'));
      importJson(decoded, result, source);
      if (result.projects.length > projectsBefore || result.styles.length > stylesBefore) return;
    } catch { warn(result, `${source}: SDStudio PNG 메타데이터를 읽지 못했습니다.`); }
  }
  warn(result, `${source}: 캐릭터 카드/SDStudio 프리셋 메타데이터가 없는 일반 PNG입니다. 이미지 가져오기 기능을 사용해 주세요.`);
}

function sanitizeStyleGeneration(raw: unknown): StylePreset['generation'] | undefined {
  const gen = object(raw);
  if (!gen) return undefined;
  const direct = styleGenerationSchema.safeParse(gen);
  if (direct.success) {
    return Object.keys(direct.data).length > 0 ? (direct.data as StylePreset['generation']) : undefined;
  }
  const shape = styleGenerationSchema.shape as Record<string, { safeParse: (v: unknown) => { success: boolean; data?: unknown } }>;
  const cleaned: JsonObject = {};
  for (const [key, validator] of Object.entries(shape)) {
    if (!(key in gen) || gen[key] === undefined) continue;
    const field = validator.safeParse(gen[key]);
    if (field.success && field.data !== undefined) cleaned[key] = field.data;
  }
  if (!Object.keys(cleaned).length) return undefined;
  const verified = styleGenerationSchema.safeParse(cleaned);
  return verified.success ? (verified.data as StylePreset['generation']) : undefined;
}

function normalizeRefMeta(raw: JsonObject): ImportedRefMeta {
  const rawMode = str(raw.mode);
  const mode: ReferenceMode = ['character', 'style', 'character&style', 'outfit'].includes(rawMode)
    ? rawMode as ReferenceMode
    : 'character';
  return {
    enabled: raw.enabled !== false,
    strength: typeof raw.strength === 'number' && Number.isFinite(raw.strength) ? Math.min(5, Math.max(0, raw.strength)) : 1,
    fidelity: typeof raw.fidelity === 'number' && Number.isFinite(raw.fidelity) ? Math.min(1, Math.max(0, raw.fidelity)) : 1,
    mode,
    ...(typeof raw.preferSameOutfit === 'boolean' ? { preferSameOutfit: raw.preferSameOutfit } : {}),
  };
}

function extractNyoruPreset(raw: JsonObject): ImportedPreset {
  return {
    key: str(raw.key),
    label: str(raw.label) || str(raw.key) || '프리셋',
    prompt: str(raw.prompt),
    negativePrompt: str(raw.negativePrompt),
    enabled: raw.enabled !== false,
    ...(typeof raw.framing === 'string' ? { framing: raw.framing } : {}),
    ...(typeof raw.background === 'string' ? { background: raw.background } : {}),
    ...(raw.width === null || typeof raw.width === 'number' ? { width: raw.width as number | null } : {}),
    ...(raw.height === null || typeof raw.height === 'number' ? { height: raw.height as number | null } : {}),
    ...(raw.seed === null || typeof raw.seed === 'number' ? { seed: raw.seed as number | null } : {}),
    ...(typeof raw.detachCharacterDesign === 'boolean' ? { detachCharacterDesign: raw.detachCharacterDesign } : {}),
    ...(typeof raw.interpretation === 'string' ? { interpretation: raw.interpretation } : {}),
    ...(typeof raw.naturalLanguage === 'string' ? { naturalLanguage: raw.naturalLanguage } : {}),
  };
}

function importNyoruStylePreset(raw: JsonObject, result: ImportResult, source: string) {
  const name = str(raw.name);
  if (!name) return;
  const generation = sanitizeStyleGeneration(raw.generation);
  result.styles.push({
    name,
    stylePrompt: str(raw.stylePrompt),
    qualityPrompt: str(raw.qualityPrompt),
    suffixPrompt: str(raw.suffixPrompt),
    negativePrompt: str(raw.negativePrompt),
    ...(generation ? { generation } : {}),
    source: str(raw.source) || source,
  });
}

function importNyoruStudioBackupArchive(files: Archive, result: ImportResult, source: string, manifestKey = 'studio-backup.json') {
  const manifest = object(json(files.get(manifestKey)!));
  if (!manifest || str(manifest.format) !== 'nyoru-studio-backup') return false;
  // Never persist raw full-backup ZIPs in data/imports/ because they may contain plaintext secrets.
  result.skipRawArchive = true;

  for (const rawStyle of array(manifest.styles)) {
    const st = object(rawStyle);
    if (st) importNyoruStylePreset(st, result, source);
  }

  const assetsById = new Map<string, { meta: JsonObject; buffer: Buffer }>();
  for (const rawAsset of array(manifest.assets)) {
    const asset = object(rawAsset);
    if (!asset) continue;
    const aid = str(asset.id);
    const buf = files.get(str(asset.archivePath));
    if (aid && buf && !assetsById.has(aid)) assetsById.set(aid, { meta: asset, buffer: buf });
  }

  let totalEmittedBytes = 0;
  const emitImage = (aid: string, assetEntry: { meta: JsonObject; buffer: Buffer }, pid: string, seenAssets: Set<string>, image: ImportedImage, images: ImportedImage[]) => {
    if (!pid || seenAssets.has(aid) || str(assetEntry.meta.projectId) !== pid) return;
    totalEmittedBytes += assetEntry.buffer.length;
    if (totalEmittedBytes > IMPORT_LIMITS.unpackedBytes) {
      throw new Error('백업 이미지 총 용량이 허용 한도를 초과했습니다.');
    }
    seenAssets.add(aid);
    images.push(image);
  };

  for (const rawProj of array(manifest.projects)) {
    const p = object(rawProj);
    if (!p || !str(p.name)) continue;
    const pid = str(p.id);
    const rawPresets = array(p.presets).slice(0, 500);
    const rawRefs = array(p.references).slice(0, 16);
    const presets = rawPresets.map(object).filter((x): x is JsonObject => !!x && !!str(x.key)).map(extractNyoruPreset);
    const presetKeyById = new Map<string, string>();
    const images: ImportedImage[] = [];
    const seenAssets = new Set<string>();

    for (const rawPreset of rawPresets) {
      const pr = object(rawPreset);
      if (!pr) continue;
      const prId = str(pr.id);
      const prKey = str(pr.key);
      if (prId && prKey) presetKeyById.set(prId, prKey);
      const resId = str(pr.resultAssetId);
      const assetEntry = resId ? assetsById.get(resId) : undefined;
      if (assetEntry && prKey) {
        const k = str(assetEntry.meta.kind);
        emitImage(resId, assetEntry, pid, seenAssets, {
          filename: str(assetEntry.meta.filename) || `${prKey}.png`,
          buffer: assetEntry.buffer,
          presetKey: prKey,
          kind: k === 'generated' || k === 'edited' ? k : 'imported',
          select: true,
        }, images);
      }
    }

    for (const rawRef of rawRefs) {
      const ref = object(rawRef);
      if (!ref) continue;
      const aid = str(ref.assetId);
      const assetEntry = aid ? assetsById.get(aid) : undefined;
      if (!assetEntry) continue;
      emitImage(aid, assetEntry, pid, seenAssets, {
        filename: str(assetEntry.meta.filename) || 'reference.png',
        buffer: assetEntry.buffer,
        kind: 'reference',
        refMeta: normalizeRefMeta(ref),
      }, images);
    }

    for (const [aid, assetEntry] of assetsById) {
      const k = str(assetEntry.meta.kind);
      emitImage(aid, assetEntry, pid, seenAssets, {
        filename: str(assetEntry.meta.filename) || 'history.png',
        buffer: assetEntry.buffer,
        presetKey: presetKeyById.get(str(assetEntry.meta.presetId)),
        kind: k === 'generated' || k === 'edited' || k === 'reference' ? k : 'imported',
        select: false,
      }, images);
    }

    pushProject(result, {
      name: str(p.name),
      exportName: str(p.exportName) || str(p.name),
      sheet: str(p.sheet),
      characterTags: str(p.characterTags),
      characterNaturalLanguage: str(p.characterNaturalLanguage),
      negativeTags: str(p.negativeTags),
      ...(object(p.design) ? { design: object(p.design) as unknown as CharacterDesign } : {}),
      presets,
      images,
      source: `${source}/${manifestKey}`,
    });
  }

  warn(result, '스튜디오 전체 백업에서 캐릭터·이미지·화풍만 가져왔습니다. 전체 환경 설정·모듈·AI 프로필까지 복원하려면 [설정 → 백업·복원] 탭을 사용하세요.');
  return true;
}

function importNyoruFolderArchive(files: Archive, result: ImportResult, source: string) {
  const folderEntry = files.get('folder.json');
  const charEntries = [...files.keys()].filter(name => /(?:^|\/)character\.json$/iu.test(name));
  if (!folderEntry && !charEntries.length) return false;

  const styleIndexById = new Map<string, number>();
  const addStyle = (value: unknown, styleSource: string) => {
    const raw = object(value);
    if (!raw) return;
    const rawId = str(raw.id);
    if (rawId && styleIndexById.has(rawId)) return;
    const before = result.styles.length;
    importNyoruStylePreset(raw, result, styleSource);
    if (result.styles.length > before && rawId) styleIndexById.set(rawId, result.styles.length - 1);
  };
  let recognizedFolder = false;
  if (folderEntry) {
    try {
      const folderMeta = object(json(folderEntry));
      if (folderMeta && (object(folderMeta.folder) || typeof folderMeta.characterCount === 'number' || object(folderMeta.stylePreset) || array(folderMeta.stylePresets).length > 0)) {
        recognizedFolder = true;
      }
      for (const style of array(folderMeta?.stylePresets)) addStyle(style, `${source}/folder.json`);
      const style = object(folderMeta?.stylePreset);
      if (style) addStyle(style, `${source}/folder.json`);
    } catch (error) {
      warn(result, `folder.json: ${(error as Error).message}`);
    }
  }

  const sanitize = (raw: string, fallback: string) => {
    let safe = (raw || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/[. ]+$/u, '').trim();
    if (!safe || safe === '.' || safe === '..') safe = fallback;
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(safe)) safe = `_${safe}`;
    while (Buffer.byteLength(safe, 'utf8') > 100) safe = [...safe].slice(0, -1).join('');
    return safe || fallback;
  };

  for (const entry of charEntries) {
    const prefix = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
    try {
      const p = object(json(files.get(entry)!));
      if (!p || !str(p.name)) {
        warn(result, `${entry}: 유효한 캐릭터 정보가 없습니다.`);
        continue;
      }
      const presets = array(p.presets).map(object).filter((x): x is JsonObject => !!x && !!str(x.key)).map(extractNyoruPreset);
      const keyBySanitized = new Map<string, string>();
      for (const rawPreset of array(p.presets)) {
        const pr = object(rawPreset);
        if (!pr) continue;
        const prKey = str(pr.key);
        const prId = str(pr.id);
        if (!prKey) continue;
        keyBySanitized.set(prKey.toLocaleLowerCase('en-US'), prKey);
        keyBySanitized.set(sanitize(prKey, prId || prKey).toLocaleLowerCase('en-US'), prKey);
      }

      const refs = array(p.references).map(object);
      const images: ImportedImage[] = [];
      for (const [filePath, buf] of files) {
        if (!filePath.startsWith(prefix) || !imageExtension.test(filePath)) continue;
        const rel = filePath.slice(prefix.length);
        if (rel.startsWith('images/')) {
          const matchedKey = keyBySanitized.get(stem(rel).toLocaleLowerCase('en-US'));
          images.push({
            filename: basename(rel),
            buffer: buf,
            ...(matchedKey ? { presetKey: matchedKey, select: true } : { select: false }),
            kind: 'imported',
          });
        } else if (rel.startsWith('references/')) {
          const match = /^ref_(\d+)\./iu.exec(basename(rel));
          const refObj = match ? refs[Number(match[1]) - 1] : undefined;
          images.push({
            filename: basename(rel),
            buffer: buf,
            kind: 'reference',
            ...(refObj ? { refMeta: normalizeRefMeta(refObj) } : {}),
          });
        }
      }

      const stylePresetId = str(p.stylePresetId);
      const stylePresetIndex = stylePresetId ? styleIndexById.get(stylePresetId) : undefined;
      pushProject(result, {
        name: str(p.name),
        exportName: str(p.exportName) || str(p.name),
        sheet: str(p.sheet),
        characterTags: str(p.characterTags),
        characterNaturalLanguage: str(p.characterNaturalLanguage),
        negativeTags: str(p.negativeTags),
        ...(object(p.design) ? { design: object(p.design) as unknown as CharacterDesign } : {}),
        presets,
        images,
        ...(stylePresetIndex !== undefined ? { stylePresetIndex } : {}),
        source: `${source}/${entry}`,
      });
    } catch (error) {
      if (result.projects.length >= IMPORT_LIMITS.projects) throw error;
      warn(result, `${entry}: ${(error as Error).message}`);
    }
  }
  return recognizedFolder || charEntries.length > 0;
}

function importArchive(files: Archive, result: ImportResult, source: string) {
  const backupKey = [...files.keys()].find(name => name.toLowerCase() === 'studio-backup.json');
  const hasNestedBackup = [...files.keys()].some(name => /\/studio-backup\.json$/iu.test(name));
  if (hasNestedBackup) result.skipRawArchive = true;
  if (backupKey) {
    const prevSkipRawArchive = result.skipRawArchive;
    result.skipRawArchive = true;
    try {
      if (importNyoruStudioBackupArchive(files, result, source, backupKey)) {
        if (!result.projects.length && !result.styles.length) warn(result, `${source}: 인식할 수 있는 프로젝트/카드/그림체가 없습니다. 결과 이미지 전용 ZIP/TAR는 이미지 가져오기를 사용해 주세요.`);
        return;
      }
      result.skipRawArchive = prevSkipRawArchive;
    } catch (error) {
      result.skipRawArchive = true;
      throw error;
    }
  }
  if (importNyoruFolderArchive(files, result, source)) {
    if (!result.projects.length && !result.styles.length) warn(result, `${source}: 인식할 수 있는 프로젝트/카드/그림체가 없습니다. 결과 이미지 전용 ZIP/TAR는 이미지 가져오기를 사용해 주세요.`);
    return;
  }
  for (const name of ['_folder.json', '_backup.json', '_manifest.json']) {
    const entry = files.get(name); if (!entry) continue;
    let manifest: JsonObject | undefined;
    try { manifest = object(json(entry)); }
    catch (error) { warn(result, `${name}: 백업 메타데이터를 읽지 못했습니다 (${(error as Error).message}).`); continue; }
    if (typeof manifest?.version === 'number' && manifest.version > 1) throw new Error(`지원하지 않는 SDStudio 백업 버전입니다: ${manifest.version}`);
    const known = ['sdstudio-folder-backup', 'sdstudio-full-backup', 'sdstudio-global-presets'];
    if (!known.includes(str(manifest?.type))) warn(result, `${name}: 지원하지 않는 백업 유형 ${str(manifest?.type)}입니다. 인식 가능한 프로젝트만 확인합니다.`);
    if (name === '_backup.json') warn(result, '전체 백업 중 프로젝트 자료만 가져옵니다. 계정·환경 설정·활성 그림체는 복원하지 않습니다.');
  }
  const cards = [...files.keys()].filter(name => /(?:^|\/)card\.json$/iu.test(name));
  const projects = [...files.keys()].filter(name => /(?:^|\/)project\.json$/iu.test(name));
  const candidates = [...new Set([...cards, ...projects])];
  for (const entry of candidates) {
    const prefix = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
    try { importJson(json(files.get(entry)!), result, `${source}/${entry}`, files, prefix); }
    catch (error) { if (result.projects.length >= IMPORT_LIMITS.projects) throw error; warn(result, `${entry}: ${(error as Error).message}`); }
  }
  const global = files.get('global_presets.json');
  if (global) {
    try { importJson(json(global), result, `${source}/global_presets.json`); }
    catch (error) { warn(result, `글로벌 프리셋을 읽지 못했습니다: ${(error as Error).message}`); }
  }
  if (!candidates.length && !global) {
    const jsonFiles = [...files.keys()].filter(name => name.endsWith('.json') && !basename(name).startsWith('_'));
    for (const entry of jsonFiles) {
      try { importJson(json(files.get(entry)!), result, `${source}/${entry}`, undefined); }
      catch (error) { if (result.projects.length >= IMPORT_LIMITS.projects) throw error; warn(result, `${entry}: JSON을 읽지 못했습니다.`); }
    }
  }
  if (!result.projects.length && !result.styles.length) warn(result, `${source}: 인식할 수 있는 프로젝트/카드/그림체가 없습니다. 결과 이미지 전용 ZIP/TAR는 이미지 가져오기를 사용해 주세요.`);
}

export async function parseImport(filename: string, buffer: Buffer): Promise<ImportResult> {
  if (buffer.length > IMPORT_LIMITS.inputBytes) throw new Error('가져오기 파일은 200 MB 이하여야 합니다.');
  const result: ImportResult = { projects: [], styles: [], warnings: [] };
  const ext = path.extname(filename).toLowerCase();
  if (buffer.subarray(0, 8).equals(PNG)) { importPNG(buffer, result, basename(filename)); return result; }
  if (buffer.length >= 4 && [0x04034b50, 0x06054b50].includes(buffer.readUInt32LE(0))) { importArchive(readZip(buffer), result, basename(filename)); return result; }
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
    const unpacked = gunzipSync(buffer, { maxOutputLength: IMPORT_LIMITS.unpackedBytes });
    if (unpacked.length > 10 * 1024 * 1024 && unpacked.length > Math.max(1, buffer.length) * 100) {
      throw new Error('압축 비율이 비정상적으로 높아 차단되었습니다.');
    }
    importArchive(await readTar(unpacked), result, basename(filename)); return result;
  }
  if (ext === '.tar' || buffer.toString('ascii', 257, 262) === 'ustar') { importArchive(await readTar(buffer), result, basename(filename)); return result; }
  if (ext === '.json') { importJson(json(buffer), result, basename(filename)); return result; }
  if (['.txt', '.md', '.markdown'].includes(ext)) {
    if (buffer.length > IMPORT_LIMITS.metadataBytes) throw new Error('텍스트 시트 파일 크기가 16MB 제한을 초과했습니다.');
    const sheet = buffer.toString('utf8').replace(/^\uFEFF/u, '');
    if (!sheet.trim()) { warn(result, `${filename}: 빈 캐릭터 시트입니다.`); return result; }
    pushProject(result, { name: stem(filename), sheet, source: basename(filename) }); return result;
  }
  warn(result, `${filename}: 지원하지 않는 파일 형식입니다. TXT/Markdown, JSON, 카드 PNG, CHARX/ZIP, SDStudio TAR를 사용할 수 있습니다.`);
  return result;
}
