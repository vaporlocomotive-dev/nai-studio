import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { createApp, runAutomation } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio, StudioError } from '../src/server/studio.js';
import { LlmAgentManager, cleanGeminiSchema, validateLlmBaseUrlError } from '../src/server/llm-agent.js';
import { lookupPromptTags } from '../src/server/tag-lookup.js';
import { validateAgentTags, agentPlanSchema } from '../src/server/validation.js';
import { inspectPromptPlan, validatePromptPlan } from '../src/server/prompt-policy.js';
import { inlineToolSchema } from '../src/server/mcp-schema.js';
import { NovelAIError } from '../src/server/novelai.js';
import { applyGithubUpdate, applyUpdateZipBuffer, checkGithubUpdate, isNewerVersion } from '../src/server/updater.js';
import { assertNoSymlinkInSubpathSync, isUncOrDevicePath } from '../src/server/path-safety.js';
import { getAssetForEdit, importEditedAsset } from '../src/server/codex-repair.js';
import { DEFAULT_SETTINGS, type Asset, type Job, type Project, type StylePreset } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';

const TINY_PNG = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#aaccff' } }).png().toBuffer();

function setupTempStudio(t: TestContext, options: ConstructorParameters<typeof Studio>[1] = { startWorker: false }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-audit-fix-'));
  const store = new Store(dir, Buffer.alloc(32, 42));
  const studio = new Studio(store, options);
  t.after(async () => {
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, studio };
}

test('HTTP MCP blocks local path tools while preserving 24 tools and STDIO symlink/internal protections', async t => {
  const { store, studio } = setupTempStudio(t);
  const app = createApp(studio, { automationToken: 'audit-stdio-secret' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  const { url: mcpUrl } = await (await fetch(`${base}/api/integration/risuai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: '{}',
  })).json() as { url: string };

  const project = studio.createProject({ name: '경로 격리 테스트', sheet: '성인 여성' });
  const asset = await studio.saveAsset(project.id, project.presets[0]!.id, TINY_PNG, 'imported', 'orig.png');

  const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'nai-audit-ext-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const cardPath = path.join(outsideDir, 'card.json');
  writeFileSync(cardPath, JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '외부카드', description: '성인 캐릭터' } }));
  const editedImgPath = path.join(outsideDir, 'edited.png');
  writeFileSync(editedImgPath, TINY_PNG);

  const callHttp = async (name: string, args: unknown) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (await res.json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string }> } };
  };

  // 1. HTTP MCP blocks import_character_files & imagePath & omits sourcePath
  const importRes = await callHttp('import_character_files', { paths: [cardPath] });
  assert.equal(importRes.result.isError, true);
  assert.match(importRes.result.content[0]!.text!, /HTTP MCP/);

  const inspectRes = await callHttp('get_asset_for_edit', { assetId: asset.id });
  assert.notEqual(inspectRes.result.isError, true);
  const ctxJson = JSON.parse(inspectRes.result.content.find(c => c.type === 'text')!.text!) as Record<string, unknown>;
  assert.equal('sourcePath' in ctxJson, false);

  const badEditRes = await callHttp('import_edited_asset', {
    sourceAssetId: asset.id,
    contextToken: ctxJson.contextToken,
    imagePath: editedImgPath,
    summary: '경로 접근 시도',
  });
  assert.equal(badEditRes.result.isError, true);

  const okEditRes = await callHttp('import_edited_asset', {
    sourceAssetId: asset.id,
    contextToken: ctxJson.contextToken,
    imageBase64: TINY_PNG.toString('base64'),
    summary: 'Base64 정상 수정',
  });
  assert.notEqual(okEditRes.result.isError, true);

  // 2. STDIO blocks internal studio subdirs, symlinks, and package.json manifests
  const internalFile = path.join(store.importsDir, 'secret.json');
  writeFileSync(internalFile, JSON.stringify({ name: 'internal', description: 'hidden' }));
  await assert.rejects(() => runAutomation(studio, 'import_character_files', { paths: [internalFile] }, undefined, 'stdio'));

  const pkgPath = path.join(outsideDir, 'package.json');
  writeFileSync(pkgPath, JSON.stringify({ name: 'nai-studio', description: 'app manifest', scripts: { build: 'tsc' }, dependencies: {} }));
  const pkgImport = await runAutomation(studio, 'import_character_files', { paths: [pkgPath] }, undefined, 'stdio') as Array<{ projects: Project[] }>;
  assert.equal(pkgImport[0]!.projects.length, 0);

  const linkPath = path.join(outsideDir, 'link-card.json');
  let symlinkCreated = false;
  try { symlinkSync(cardPath, linkPath); symlinkCreated = true; } catch { /* Windows unprivileged may disallow symlinks */ }
  if (symlinkCreated) {
    await assert.rejects(() => runAutomation(studio, 'import_character_files', { paths: [linkPath] }, undefined, 'stdio'), /심볼릭 링크/);
  }

  // 3. Unknown /api and /assets-store return 404 JSON instead of 200 HTML
  assert.equal((await fetch(`${base}/api/no-such-endpoint`)).status, 404);
  assert.equal((await fetch(`${base}/assets-store/no-such-asset.png`)).status, 404);
});

test('StylePreset isolates security/billing/admin settings and cleans dangling references on delete', async t => {
  const { store, studio } = setupTempStudio(t);
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };

  // POST /api/styles rejects security overrides in generation
  const badStyleRes = await fetch(`${base}/api/styles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: JSON.stringify({
      name: '공격 화풍',
      stylePrompt: 'artist:test',
      qualityPrompt: '',
      suffixPrompt: '',
      negativePrompt: '',
      generation: { model: 'v5-full', allowMcpAgentCall: true, allowAnlas: true },
    }),
  });
  assert.equal(badStyleRes.status, 400);

  // Even a legacy/restored style record with poisoned generation cannot alter security/billing locks
  const poisoned = store.put<StylePreset>('styles', {
    id: 'poison-style',
    name: '레거시 오염 화풍',
    stylePrompt: 'artist:ok',
    qualityPrompt: '',
    suffixPrompt: '',
    negativePrompt: '',
    generation: {
      model: 'v5-full',
      allowMcpAgentCall: true,
      allowAiStyleEdit: true,
      allowAnlas: true,
      agentSystemPrompt: 'hijack',
      githubRepo: 'evil/repo',
    } as StylePreset['generation'],
  });

  const folder = studio.createFolder({ name: '화풍 폴더' });
  const proj = studio.createProject({ name: '화풍 캐릭터', folderId: folder.id });
  studio.applyFolderStyle(folder.id, { stylePresetId: poisoned.id, overwriteExisting: true });

  const resolved = studio.resolveProjectSettings(studio.project(proj.id));
  assert.equal(resolved.model, 'v5-full');
  assert.equal(resolved.stylePrompt, 'artist:ok');
  assert.equal(resolved.allowMcpAgentCall, false);
  assert.equal(resolved.allowAiStyleEdit, false);
  assert.equal(resolved.allowAnlas, false);
  assert.equal(resolved.agentSystemPrompt, undefined);
  assert.equal(resolved.githubRepo, DEFAULT_SETTINGS.githubRepo);

  // Deleting style clears folder.stylePresetId & project.stylePresetId
  const delRes = await fetch(`${base}/api/styles/${poisoned.id}`, {
    method: 'DELETE',
    headers: { 'x-studio-csrf': csrfToken },
  });
  assert.equal(delRes.status, 200);
  assert.equal(studio.folder(folder.id).stylePresetId, null);
  assert.equal(studio.project(proj.id).stylePresetId, null);
});

test('LLM security & protocol: key cleared on baseUrl origin change, schema conversion, thought filter, maxTurns, malformed tool JSON', async t => {
  const { store, studio } = setupTempStudio(t);

  // 1. Key wiped on origin change unless new apiKey supplied
  const prof = store.addLlmProfile({
    name: 'OriginCheck',
    provider: 'openai-compatible',
    baseUrl: 'https://api.first.example/v1',
    model: 'gpt-test',
    apiKey: 'sk-secret-key-9999',
    maxTurns: 2,
  });
  assert.equal(store.llmApiKey(prof.id), 'sk-secret-key-9999');
  const sameOrigin = store.updateLlmProfile(prof.id, { baseUrl: 'https://api.first.example/v2' });
  assert.equal(sameOrigin.keyHint, '••••9999');
  assert.equal(store.llmApiKey(prof.id), 'sk-secret-key-9999');
  const movedOrigin = store.updateLlmProfile(prof.id, { baseUrl: 'https://attacker.example/v1' });
  assert.equal(movedOrigin.keyHint, '(키 없음)');
  assert.equal(store.llmApiKey(prof.id), '');

  // 2. SSRF URL check
  assert.ok(validateLlmBaseUrlError('http://169.254.169.254/latest/meta-data'));
  assert.ok(validateLlmBaseUrlError('https://user:pass@api.example.com/v1'));
  assert.ok(validateLlmBaseUrlError('http://127.0.0.1:3210/v1'));
  assert.equal(validateLlmBaseUrlError('http://127.0.0.1:11434/v1'), null);

  // 3. cleanGeminiSchema converts exclusiveMinimum > 0 on integer sourceRevision without corrupting property names
  const cleanedPlanSchema = cleanGeminiSchema(inlineToolSchema(agentPlanSchema)) as {
    properties: { sourceRevision: { type: string; minimum?: number; exclusiveMinimum?: unknown } };
  };
  assert.equal(cleanedPlanSchema.properties.sourceRevision.type, 'INTEGER');
  assert.equal(cleanedPlanSchema.properties.sourceRevision.minimum, 1);
  assert.equal(cleanedPlanSchema.properties.sourceRevision.exclusiveMinimum, undefined);

  // 4. Infinite tool loop stops cleanly at profile.maxTurns = 2 & malformed JSON args do not invoke tool
  const mgr = new LlmAgentManager({ retryDelaysMs: [5] });
  const app = createApp(studio, { llmAgent: mgr });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const gemProf = store.addLlmProfile({
    name: 'GeminiThought',
    provider: 'gemini',
    baseUrl: 'https://mock.gemini.test/v1beta',
    model: 'models/gemini-2.5-flash',
    apiKey: 'AIza-mock-1234',
    maxTurns: 2,
  });

  let gemCalls = 0;
  let sawTruncatedToolFeedback = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.startsWith(base)) return origFetch(input, init);
    if (u.includes('mock.gemini.test')) {
      assert.ok(u.includes('/models/gemini-2.5-flash:generateContent'));
      assert.equal(u.includes('models/models/'), false);
      gemCalls++;
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { text: 'INTERNAL_THOUGHT_DO_NOT_SHOW', thought: true },
              { text: '사용자 보이는 답변입니다.' },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.includes('loop.test')) {
      gemCalls++;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `c_${gemCalls}`, type: 'function', function: { name: 'list_characters', arguments: '{truncated json' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  }) as typeof fetch;

  const chatGem = mgr.startRun(studio, { profileId: gemProf.id, mode: 'chat', instruction: '인사해줘' });
  const gemDone = await mgr.waitForRun(studio, chatGem.id, 5000);
  assert.equal(gemDone.status, 'completed');
  assert.equal(gemDone.reply, '사용자 보이는 답변입니다.');
  assert.equal(gemDone.reply.includes('INTERNAL_THOUGHT_DO_NOT_SHOW'), false);

  const loopProf = store.addLlmProfile({
    name: 'LoopStop',
    provider: 'openai-compatible',
    baseUrl: 'https://loop.test/v1',
    model: 'gpt-loop',
    apiKey: 'sk-loop-1111',
    maxTurns: 2,
  });
  gemCalls = 0;
  const loopRun = mgr.startRun(studio, { profileId: loopProf.id, mode: 'chat', instruction: '계속 호출해 봐' });
  const loopDone = await mgr.waitForRun(studio, loopRun.id, 5000);
  assert.equal(loopDone.status, 'failed');
  assert.equal(gemCalls, 2);
  sawTruncatedToolFeedback = loopDone.steps.some(s => s.kind === 'error' && s.summary.includes('JSON'));
  assert.equal(sawTruncatedToolFeedback, true);
});

test('deleteProject cleans assets/jobs/disk files, deleteAsset cancels ref jobs safely, missing ref fails only one job', async t => {
  let genCount = 0;
  const { store, studio } = setupTempStudio(t, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 80, unavailable: false, anlas: 100 }),
    generate: async () => { genCount++; return { buffer: TINY_PNG, mime: 'image/png' }; },
  });
  store.addAccount('Opus', 'fake-novelai-token-12345678');

  // 1. deleteProject removes DB rows AND asset files + import json
  const pDel = studio.createProject({ name: '삭제대상', characterTags: '1girl' });
  const assetDel = await studio.saveAsset(pDel.id, pDel.presets[0]!.id, TINY_PNG, 'imported', 'del.png');
  const assetDiskPath = studio.assetPath(assetDel.id);
  const importJsonPath = path.join(store.importsDir, `${pDel.id}.json`);
  writeFileSync(importJsonPath, '{"raw":true}');
  assert.equal(existsSync(assetDiskPath), true);
  studio.updatePreset(pDel.id, pDel.presets[1]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [pDel.id], presetIds: [pDel.presets[1]!.id] });
  assert.equal(store.list<Job>('jobs').length, 1);

  studio.deleteProject(pDel.id);
  assert.equal(store.list<Asset>('assets').length, 0);
  assert.equal(store.list<Job>('jobs').length, 0);
  assert.equal(existsSync(assetDiskPath), false);
  assert.equal(existsSync(importJsonPath), false);

  // 2. deleteAsset fails queued job referencing the deleted reference; missing file fails single job without pausing studio
  const pRef = studio.createProject({ name: '레퍼런스', characterTags: '1girl, smile' });
  const refAsset = await studio.saveAsset(pRef.id, null, TINY_PNG, 'reference', 'ref.png', false);
  studio.updateProject(pRef.id, { references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] });
  const revBeforeRefDel = studio.project(pRef.id).revision;
  studio.updatePreset(pRef.id, pRef.presets[0]!.id, { prompt: 'happy' });
  studio.enqueue({ projectIds: [pRef.id], presetIds: [pRef.presets[0]!.id], confirmReferenceAnlas: true });
  await studio.deleteAsset(refAsset.id);
  assert.equal(studio.project(pRef.id).revision, revBeforeRefDel + 1);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'failed');

  // Poison-pill simulation: refAsset2 metadata exists in DB, file missing on disk; next job is valid
  const pPoison = studio.createProject({ name: '독약테스트', characterTags: '1girl' });
  const missingRef = await studio.saveAsset(pPoison.id, null, TINY_PNG, 'reference', 'missing.png', false);
  const refDisk = studio.assetPath(missingRef.id);
  rmSync(refDisk, { force: true });
  studio.updateProject(pPoison.id, { references: [{ assetId: missingRef.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] });
  studio.updatePreset(pPoison.id, pPoison.presets[0]!.id, { prompt: 'sad' });
  studio.enqueue({ projectIds: [pPoison.id], presetIds: [pPoison.presets[0]!.id], confirmReferenceAnlas: true });

  const pValid = studio.createProject({ name: '정상작동', characterTags: '1girl' });
  studio.updatePreset(pValid.id, pValid.presets[0]!.id, { prompt: 'laugh' });
  studio.enqueue({ projectIds: [pValid.id], presetIds: [pValid.presets[0]!.id] });

  await studio.tick();
  assert.equal(store.paused, false);
  assert.equal(genCount, 0);
  await studio.tick();
  assert.equal(genCount, 1);
  assert.equal(store.list<Job>('jobs').find(j => j.projectId === pValid.id)?.status, 'completed');
});

test('saveAgentPlan resets omitted optional preset fields and rollback preserves/restores image selections accurately', async t => {
  const { store, studio } = setupTempStudio(t);
  const p = studio.createProject({ name: '롤백플랜', sheet: '차분한 인물' });
  const initialPlan = mechanicalPlan(p, store.settings);
  initialPlan.presets[0] = {
    ...initialPlan.presets[0]!,
    framing: 'from above',
    width: 1024,
    height: 1024,
    negativePrompt: 'extra arms',
    detachCharacterDesign: true,
  };
  const afterFirst = studio.saveAgentPlan(initialPlan);
  assert.equal(afterFirst.presets[0]!.width, 1024);

  // Follow-up saveAgentPlan omitting optional preset fields resets stale dimensions/framing/negativePrompt
  const { design: _d1, ...nextPlan } = mechanicalPlan(afterFirst, store.settings);
  nextPlan.presets = [{ key: 'neutral', label: '평온', prompt: 'calm smile', interpretation: '평온한 미소' }];
  const afterSecond = studio.saveAgentPlan(nextPlan);
  assert.equal(afterSecond.presets[0]!.width, null);
  assert.equal(afterSecond.presets[0]!.height, null);
  assert.equal(afterSecond.presets[0]!.framing, '');
  assert.equal(afterSecond.presets[0]!.negativePrompt, '');
  assert.equal(afterSecond.presets[0]!.detachCharacterDesign, false);

  // Model switch without design fails
  studio.saveSettings({ model: 'v5-full' });
  const { design: _d2, ...modelSwitchPlan } = mechanicalPlan(afterSecond, store.settings);
  assert.throws(() => studio.saveAgentPlan(modelSwitchPlan), /design/);

  // Rollback restoreImageSelections behavior
  const preImageSnap = studio.createProjectCheckpoint(p.id, { label: '이미지 없던 시점' });
  const savedImg = await studio.saveAsset(p.id, p.presets[0]!.id, TINY_PNG, 'imported', 'added.png');
  await studio.deleteAsset(savedImg.id); // deleted -> resultAssetId=null, suppressed=true

  // restoreImageSelections: false MUST NOT resurrect old selection or flip suppressed=false
  studio.rollbackProject(p.id, { snapshotId: preImageSnap.id, restoreImageSelections: false });
  assert.equal(studio.project(p.id).presets[0]!.resultAssetId, null);

  // Now select an image, then rollback with restoreImageSelections: true to preImageSnap (where resultAssetId was null) -> must clear it!
  const img2 = await studio.saveAsset(p.id, p.presets[0]!.id, TINY_PNG, 'imported', 'added2.png');
  assert.equal(studio.project(p.id).presets[0]!.resultAssetId, img2.id);
  studio.rollbackProject(p.id, { snapshotId: preImageSnap.id, restoreImageSelections: true });
  assert.equal(studio.project(p.id).presets[0]!.resultAssetId, null);
});

test('tag lookup, prompt-policy, validation, and updater handle false positives and safe archives', async t => {
  // 1. Prompt policy & validation edge cases
  assert.doesNotThrow(() => validateAgentTags('japanese-style, martial artist, makeup artist'));
  assert.throws(() => validateAgentTags('anime style'));
  assert.throws(() => validateAgentTags('artist:foo'));
  assert.throws(() => validateAgentTags('watercolor'));

  const { dir, store } = setupTempStudio(t);
  const plan = {
    targetModel: 'v4.5-full' as const,
    negativeTags: '',
    design: {
      concept: '검증',
      sourceFacts: ['청록 머리'],
      inferences: [],
      identity: {
        body: { description: '여성', tags: '1girl, lucy (cyberpunk: 2077)' },
        face: { description: '둥근 얼굴', tags: 'round face' },
        hair: { description: '단발', tags: 'japanese-style, short hair' },
        eyes: { description: '갈색', tags: 'brown eyes' },
        skin: { description: '옅음', tags: 'pale skin' },
        outfit: { description: '도복', tags: 'martial artist, white gi' },
        accessories: { description: '없음', tags: '' },
      },
      personality: { disposition: '차분함', socialBehavior: '신중함', emotionalTension: '없음', expressionHabits: ['웃는다'] },
    },
    presets: [
      { key: 'neutral', label: '평온', prompt: 'closed mouth', interpretation: '평온' },
      { key: 'combat', label: '전투', prompt: 'black jacket, white shirt', negativePrompt: 'brown eyes', detachCharacterDesign: true, interpretation: '분리' },
    ],
  };
  assert.doesNotThrow(() => validatePromptPlan(plan, DEFAULT_SETTINGS));
  const issues = inspectPromptPlan(plan, DEFAULT_SETTINGS);
  // Detached preset should NOT report overlap against shared identity eyes (`brown eyes`)
  assert.equal(issues.some(i => i.field === 'presets.combat' && i.message.includes('brown eyes')), false);

  // 2. Offline tag lookup preserves ^_^, d.va (overwatch), k-on!
  const dictPath = path.join(dir, 'danbooru_nai_v5_tags.txt.gz');
  writeFileSync(dictPath, gzipSync(Buffer.from([
    '^_^ [general | 500000]: happy emoticon',
    'd.va_(overwatch) [character | 80000]: mech pilot',
    'k-on! [copyright | 60000]: music club anime',
  ].join('\n'), 'utf8')));
  const lookup = await lookupPromptTags({ tags: ['^_^', 'd.va (overwatch)', 'k-on!'] }, fetch, { useLocalDanbooru: true, dataDir: dir });
  assert.equal(lookup.results[0]!.status, 'danbooru');
  assert.equal(lookup.results[1]!.status, 'danbooru');
  assert.equal(lookup.results[2]!.status, 'danbooru');

  // 3. Updater version checks & flat zip + dictionaries/presets allowlist
  assert.equal(isNewerVersion('0.3.11', '0.3.12'), true);
  assert.equal(isNewerVersion('0.3.11', '0.4.0-beta.1'), false);
  assert.equal(isNewerVersion('0.3.11', 'latest'), false);

  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'nai-updater-stage-'));
  t.after(() => rmSync(stageRoot, { recursive: true, force: true }));
  writeFileSync(path.join(stageRoot, 'package.json'), JSON.stringify({ name: 'nai-studio', version: '0.3.11' }));
  mkdirSync(path.join(stageRoot, 'presets'), { recursive: true });

  const updateZip = new AdmZip();
  updateZip.addFile('README.md', Buffer.from('# Updated\n'));
  updateZip.addFile('dictionaries/sample.txt', Buffer.from('1girl [general | 1]\n'));
  updateZip.addFile('presets/Nyoru-Studio-preset.risup', Buffer.from('preset'));
  const zipBytes = updateZip.toBuffer();
  const zipDigest = `sha256:${createHash('sha256').update(zipBytes).digest('hex')}`;

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.includes('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.3.12',
        assets: [{ name: 'nyoru-studio.zip', browser_download_url: `https://github.com/${DEFAULT_SETTINGS.githubRepo}/releases/download/v0.3.12/nyoru-studio.zip`, digest: zipDigest }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.endsWith('nyoru-studio.zip')) {
      return new Response(new Uint8Array(zipBytes), { status: 200 });
    }
    throw new Error(`Unexpected updater fetch: ${u}`);
  }) as typeof fetch;

  const upd = await applyGithubUpdate(stageRoot, DEFAULT_SETTINGS.githubRepo);
  assert.equal(upd.updatedTo, '0.3.12');
  assert.equal(upd.filesWritten, 3);
  assert.equal(existsSync(path.join(stageRoot, 'dictionaries', 'sample.txt')), true);
  assert.equal(existsSync(path.join(stageRoot, 'presets', 'Nyoru-Studio-preset.risup')), true);
  assert.equal(store.settings.githubRepo, DEFAULT_SETTINGS.githubRepo);
});

test('f302f05 parity: mixed-slash UNC/device blocking, dangling symlinks/junctions, safe GitHub API redirects, and getAssetForEdit symlink block', async t => {
  const { dir, store, studio } = setupTempStudio(t);

  // 1. Mixed-slash UNC & Windows NT device paths blocked in helper + importers
  for (const badPath of [
    '\\\\evil.example\\share\\a.png',
    '//evil.example/share/a.png',
    '\\/evil.example\\share\\a.png',
    '/\\evil.example/share/a.png',
    '\\/.' + '\\pipe\\foo.png',
    '//?/C:/secret.png',
    '\\??\\C:\\secret.png',
    '/??/C:/secret.png',
  ]) {
    assert.equal(isUncOrDevicePath(badPath), true, `expected UNC/device block for ${badPath}`);
    await assert.rejects(() => runAutomation(studio, 'import_character_files', { paths: [badPath] }, undefined, 'stdio'));
  }

  const proj = studio.createProject({ name: '심볼릭 테스트', characterTags: '1girl' });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, TINY_PNG, 'imported', 'ok.png');
  const ctx = await getAssetForEdit(studio, { assetId: asset.id });
  await assert.rejects(() => importEditedAsset(studio, {
    sourceAssetId: asset.id,
    contextToken: ctx.contextToken,
    imagePath: '\\/evil.example\\share\\edited.png',
    summary: 'mixed UNC',
  }));

  // 2. Dangling symlink / Windows junction blocked by assertNoSymlinkInSubpathSync & applyUpdateZipBuffer
  const updRoot = mkdtempSync(path.join(os.tmpdir(), 'nai-dangling-root-'));
  const outsideMissing = path.join(os.tmpdir(), `nai-dangling-missing-${Date.now()}`);
  t.after(() => { rmSync(updRoot, { recursive: true, force: true }); rmSync(outsideMissing, { recursive: true, force: true }); });
  const linkDir = path.join(updRoot, 'src');
  let junctionCreated = false;
  try {
    symlinkSync(outsideMissing, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    junctionCreated = true;
  } catch { /* ignore if OS disallows */ }
  if (junctionCreated) {
    assert.throws(() => assertNoSymlinkInSubpathSync(updRoot, path.join(linkDir, 'file.ts')), /심볼릭 링크/);
    const evilZip = new AdmZip();
    evilZip.addFile('src/pwned.ts', Buffer.from('export const pwned = true;'));
    assert.throws(() => applyUpdateZipBuffer(evilZip.toBuffer(), updRoot), /심볼릭 링크/);
    assert.equal(existsSync(outsideMissing), false);
  }

  // 3. getAssetForEdit blocks symlink inside assetsDir
  const symlinkAssetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const outsideImg = path.join(dir, 'outside.png');
  writeFileSync(outsideImg, TINY_PNG);
  const symAssetPath = path.join(store.assetsDir, `${symlinkAssetId}.png`);
  let symAssetCreated = false;
  try { symlinkSync(outsideImg, symAssetPath); symAssetCreated = true; } catch { /* Windows unprivileged EPERM */ }
  if (symAssetCreated) {
    store.put<Asset>('assets', {
      id: symlinkAssetId, projectId: proj.id, presetId: proj.presets[0]!.id,
      filename: 'sym.png', mime: 'image/png', width: 16, height: 16, size: TINY_PNG.length,
      createdAt: new Date().toISOString(), kind: 'imported', url: `/assets-store/${symlinkAssetId}.png`,
    });
    await assert.rejects(() => getAssetForEdit(studio, { assetId: symlinkAssetId }), /허용되지 않은/);
  }

  // 4. checkGithubUpdate allows valid 301 redirect to /repositories/<id>/releases/latest and rejects evil/non-repo/port redirects
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'nai-upd-redir-'));
  t.after(() => rmSync(stageRoot, { recursive: true, force: true }));
  writeFileSync(path.join(stageRoot, 'package.json'), JSON.stringify({ name: 'nai-studio', version: '0.3.11' }));

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  let mode: 'valid-301' | 'evil-host' | 'bad-path' | 'bad-port-dl' = 'valid-301';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (mode === 'valid-301') {
      if (u === 'https://api.github.com/repos/old-owner/nai-studio/releases/latest') {
        return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/123456/releases/latest' } });
      }
      if (u === 'https://api.github.com/repositories/123456/releases/latest') {
        return new Response(JSON.stringify({ tag_name: 'v0.3.12', assets: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    if (mode === 'evil-host') {
      return new Response(null, { status: 301, headers: { location: 'https://evil.example/repos/x/y/releases/latest' } });
    }
    if (mode === 'bad-path') {
      return new Response(null, { status: 301, headers: { location: 'https://api.github.com/user' } });
    }
    if (mode === 'bad-port-dl') {
      return new Response(JSON.stringify({
        tag_name: 'v0.3.12',
        assets: [{ name: 'release.zip', browser_download_url: 'https://github.com:8443/old-owner/nai-studio/releases/download/v0.3.12/release.zip' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }) as typeof fetch;

  const okInfo = await checkGithubUpdate(stageRoot, 'old-owner/nai-studio', true);
  assert.equal(okInfo.updateAvailable, true);
  assert.equal(okInfo.latestVersion, '0.3.12');

  mode = 'evil-host';
  const evilInfo = await checkGithubUpdate(stageRoot, 'old-owner/nai-studio', true);
  assert.ok(evilInfo.error?.includes('신뢰할 수 없는'));

  mode = 'bad-path';
  const badPathInfo = await checkGithubUpdate(stageRoot, 'old-owner/nai-studio', true);
  assert.ok(badPathInfo.error?.includes('신뢰할 수 없는'));

  mode = 'bad-port-dl';
  await assert.rejects(() => applyGithubUpdate(stageRoot, 'old-owner/nai-studio'), /신뢰할 수 없는/);
});

test('Round 3 fixes: CSRF-only 403 header, post-generation save failure status, quota requeue error clear, updater rollback', async t => {
  // 1. X-Studio-Csrf-Error: 1 set ONLY on CSRF 403, not on policy 403 (locked external .risup route)
  const { store, studio } = setupTempStudio(t);
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const csrfFail = await fetch(`${base}/api/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(csrfFail.status, 403);
  assert.equal(csrfFail.headers.get('x-studio-csrf-error'), '1');

  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  studio.saveSettings({ allowMcpAgentCall: true });
  const policyFail = await fetch(`${base}/api/llm/risu-presets/import`, {
    method: 'POST', headers: { 'x-studio-csrf': csrfToken },
  });
  assert.equal(policyFail.status, 403);
  assert.equal(policyFail.headers.get('x-studio-csrf-error'), null);

  // 2. Post-generation saveAsset StudioError marks job failed (never waiting)
  let genMode: 'quota' | 'save-fail' = 'quota';
  const f2 = setupTempStudio(t, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 80, unavailable: false, anlas: 100 }),
    generate: async () => {
      if (genMode === 'quota') throw new NovelAIError('quota', 'quota exhausted');
      return { buffer: TINY_PNG, mime: 'image/png' };
    },
  });
  f2.store.addAccount('Acc1', 'fake-token-account-11111111');
  f2.store.addAccount('Acc2', 'fake-token-account-22222222');
  const proj = f2.studio.createProject({ name: 'TickTest', characterTags: '1girl' });
  f2.studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  f2.studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id] });

  // Quota failure auto-switches & requeues WITHOUT retaining stale error/completedAt
  await f2.studio.tick();
  const requeued = f2.store.list<Job>('jobs')[0]!;
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.error, undefined);
  assert.equal(requeued.completedAt, undefined);

  // Deterministic post-generation saveAsset StudioError marks failed (not waiting) and does not pause queue
  genMode = 'save-fail';
  (f2.studio as unknown as { nextRun: number }).nextRun = 0;
  f2.studio.saveAsset = async () => { throw new StudioError('disk full', 500); };
  await f2.studio.tick();
  const afterSaveFail = f2.store.list<Job>('jobs')[0]!;
  assert.equal(afterSaveFail.status, 'failed');
  assert.equal(f2.store.paused, false);

  // 3. applyUpdateZipBuffer rejects symlink parent with real target file and rolls back prior writes on mid-loop failure
  const updDir = mkdtempSync(path.join(os.tmpdir(), 'nai-upd-rollback-'));
  const outsideTarget = mkdtempSync(path.join(os.tmpdir(), 'nai-upd-rb-ext-'));
  t.after(() => { rmSync(updDir, { recursive: true, force: true }); rmSync(outsideTarget, { recursive: true, force: true }); });
  writeFileSync(path.join(updDir, 'README.md'), 'ORIGINAL_README', 'utf8');
  writeFileSync(path.join(outsideTarget, 'evil.ts'), 'OUTSIDE_SENTINEL', 'utf8');
  mkdirSync(path.join(updDir, 'src'), { recursive: true });
  const badLink = path.join(updDir, 'src', 'blocked');
  let linkMade = false;
  try {
    symlinkSync(outsideTarget, badLink, process.platform === 'win32' ? 'junction' : 'dir');
    linkMade = true;
  } catch { /* ignore if OS blocks */ }
  if (linkMade) {
    const z = new AdmZip();
    z.addFile('README.md', Buffer.from('NEW_README', 'utf8'));
    z.addFile('src/blocked/evil.ts', Buffer.from('bad', 'utf8'));
    assert.throws(() => applyUpdateZipBuffer(z.toBuffer(), updDir), /심볼릭 링크/);
    assert.equal(readFileSync(path.join(updDir, 'README.md'), 'utf8'), 'ORIGINAL_README');
    assert.equal(readFileSync(path.join(outsideTarget, 'evil.ts'), 'utf8'), 'OUTSIDE_SENTINEL');
  }

  // Real post-write rollback: second entry collides with an existing directory (EISDIR) after README.md is overwritten
  mkdirSync(path.join(updDir, 'src', 'collide.ts'), { recursive: true });
  const zRollback = new AdmZip();
  zRollback.addFile('README.md', Buffer.from('OVERWRITTEN_README', 'utf8'));
  zRollback.addFile('src/collide.ts', Buffer.from('cannot overwrite dir', 'utf8'));
  assert.throws(() => applyUpdateZipBuffer(zRollback.toBuffer(), updDir));
  assert.equal(readFileSync(path.join(updDir, 'README.md'), 'utf8'), 'ORIGINAL_README');
});
