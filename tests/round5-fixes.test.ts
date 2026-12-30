import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseImport } from '../src/server/imports.js';
import { cleanGeminiSchema, LlmAgentManager } from '../src/server/llm-agent.js';
import { inlineToolSchema } from '../src/server/mcp-schema.js';
import { createStudioMcpServer } from '../src/server/mcp-server.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { agentPlanSchema } from '../src/server/validation.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-round5-'));
  const store = new Store(dir, Buffer.alloc(32, 77));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => {
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, studio };
}

test('cleanGeminiSchema unwraps Zod v4 nullable anyOf/oneOf unions without emitting TYPE_NULL', () => {
  const planSchema = inlineToolSchema(agentPlanSchema);
  const cleaned = cleanGeminiSchema(planSchema) as Record<string, unknown>;
  const serialized = JSON.stringify(cleaned);
  assert.ok(!serialized.includes('"NULL"'), `cleanGeminiSchema must not emit TYPE_NULL: ${serialized}`);

  const props = cleaned.properties as Record<string, Record<string, unknown>>;
  const presetItems = props.presets?.items as Record<string, Record<string, Record<string, unknown>>>;
  const widthSchema = presetItems?.properties?.width;
  const heightSchema = presetItems?.properties?.height;
  assert.equal(widthSchema?.type, 'INTEGER');
  assert.equal(widthSchema?.nullable, true);
  assert.equal(widthSchema?.anyOf, undefined);
  assert.equal(heightSchema?.type, 'INTEGER');
  assert.equal(heightSchema?.nullable, true);
  assert.equal(heightSchema?.anyOf, undefined);
});

test('LlmAgentManager never evicts active running runs when >30 single runs start', async t => {
  const { store, studio } = await fixture(t);
  const proj = studio.createProject({ name: 'Target', sheet: 'adult character' });
  const prof = store.addLlmProfile({
    name: 'Mock', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'mock-m', apiKey: 'sk-mock',
  });

  let releaseHanging!: () => void;
  let firstSignal: AbortSignal | undefined;
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    if (calls === 1) {
      firstSignal = init?.signal as AbortSignal | undefined;
      await new Promise<void>(resolve => {
        releaseHanging = resolve;
        firstSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
      if (firstSignal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const mgr = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const hanging = mgr.startRun(studio, { mode: 'chat', profileId: prof.id, instruction: 'hang forever' });
    for (let i = 0; i < 32; i++) {
      mgr.startRun(studio, { mode: 'single', profileId: prof.id, projectId: proj.id, instruction: `job ${i}` });
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(firstSignal, 'hanging chat signal captured');
    assert.equal(firstSignal!.aborted, false);
    const cancelled = mgr.cancelRun(studio, hanging.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(firstSignal!.aborted, true, 'active running run must remain tracked and abortable after >30 other runs');
    releaseHanging?.();
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OpenAI tool_calls normalizes missing IDs and drops nameless calls consistently across turns', async t => {
  const { store, studio } = await fixture(t);
  const prof = store.addLlmProfile({
    name: 'OpenAI Norm', provider: 'openai-compatible', baseUrl: 'https://example.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-02-01',
    model: 'gpt-4o', apiKey: 'sk-azure',
  });
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ url, body });
    if (requests.length === 1) {
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { type: 'function', function: { name: 'list_characters', arguments: '{}' } },
              { type: 'function', function: { name: '', arguments: '{}' } },
            ],
          },
        }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'all done' } }],
      usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const mgr = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const started = mgr.startRun(studio, { mode: 'chat', profileId: prof.id, instruction: 'list chars' });
    let final = started;
    for (let i = 0; i < 60 && final.status === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      final = mgr.getRun(studio, started.id);
    }
    assert.equal(final.status, 'completed', final.error);
    assert.equal(requests.length, 2);
    assert.equal(
      requests[0]!.url,
      'https://example.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-02-01',
      'query string must be preserved without appending /chat/completions after ?',
    );
    const msgs = requests[1]!.body.messages as Array<Record<string, unknown>>;
    const assistantMsg = msgs.find(m => m.role === 'assistant');
    const toolMsgs = msgs.filter(m => m.role === 'tool');
    const assistantCalls = (assistantMsg?.tool_calls as Array<{ id: string }>) ?? [];
    assert.equal(assistantCalls.length, 1, 'nameless tool call must be dropped from assistant history too');
    assert.equal(toolMsgs.length, 1);
    assert.equal(assistantCalls[0]!.id, toolMsgs[0]!.tool_call_id, 'assistant tool_call id must match tool_call_id 1:1');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Gemini caps thinkingBudget below maxOutputTokens and preserves query string on baseUrl', async t => {
  const { store, studio } = await fixture(t);
  const prof = store.addLlmProfile({
    name: 'Gemini Budget', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta?alt=json',
    model: 'gemini-2.5-pro', apiKey: 'gm-test', maxTokens: 512, reasoningEffort: 'high',
  });
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> | undefined;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'OK' }] } }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const mgr = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const res = await mgr.testProfile(studio, prof.id);
    assert.equal(res.reply, 'OK');
    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?alt=json');
    const genCfg = capturedBody?.generationConfig as { maxOutputTokens: number; thinkingConfig?: { thinkingBudget: number } };
    assert.equal(genCfg.maxOutputTokens, 512);
    assert.ok(genCfg.thinkingConfig && genCfg.thinkingConfig.thinkingBudget < 512, `expected budget < 512, got ${JSON.stringify(genCfg)}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('malformed studio-backup.json fails closed and never persists raw backup ZIP to data/imports', async t => {
  const { store, studio } = await fixture(t);
  const z = new AdmZip();
  z.addFile('studio-backup.json', Buffer.from('{"format":"nyoru-studio-backup","secret":"sk-NEVER-PERSIST"', 'utf8'));
  z.addFile('card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3',
    data: { name: 'ShouldNotImport', description: 'desc' },
  }), 'utf8'));
  const buf = z.toBuffer();

  await assert.rejects(() => parseImport('secret-backup.zip', buf));
  await assert.rejects(() => studio.importFile('secret-backup.zip', buf));
  assert.equal((await readdir(store.importsDir)).length, 0, 'raw secret-bearing backup archive must not be written');
  assert.equal(store.list('projects').length, 0);
});

test('uppercase and nested studio-backup.json never persist raw backup ZIPs to data/imports', async t => {
  const { store, studio } = await fixture(t);

  // 1. Malformed uppercase STUDIO-BACKUP.JSON fails closed and does not fall through to card.json
  const badUpperZip = new AdmZip();
  badUpperZip.addFile('STUDIO-BACKUP.JSON', Buffer.from('{"format":"nyoru-studio-backup","secret":"sk-NEVER-PERSIST"', 'utf8'));
  badUpperZip.addFile('card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3',
    data: { name: 'ShouldNotImport', description: 'desc' },
  }), 'utf8'));
  await assert.rejects(() => parseImport('upper-bad.zip', badUpperZip.toBuffer()));
  await assert.rejects(() => studio.importFile('upper-bad.zip', badUpperZip.toBuffer()));
  assert.equal((await readdir(store.importsDir)).length, 0);
  assert.equal(store.list('projects').length, 0);

  // 2. Valid mixed-case STUDIO-BACKUP.JSON imports safely without falling through to card.json or persisting raw ZIP
  const validUpperZip = new AdmZip();
  validUpperZip.addFile('Studio-Backup.Json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup',
    version: 1,
    includesSecrets: true,
    accounts: [{ id: 'acc-1', name: 'Secret', token: 'pst-NEVER-PERSIST-TOKEN' }],
    styles: [],
    projects: [{ id: 'p-1', name: 'BackupChar', exportName: 'backup_char', sheet: 'sheet', presets: [], references: [] }],
    assets: [],
  }), 'utf8'));
  validUpperZip.addFile('card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3',
    data: { name: 'CardShouldNotImport', description: 'desc' },
  }), 'utf8'));
  const upperParsed = await parseImport('upper-valid.zip', validUpperZip.toBuffer());
  assert.equal(upperParsed.skipRawArchive, true);
  assert.deepEqual(upperParsed.projects.map(p => p.name), ['BackupChar']);
  await studio.importFile('upper-valid.zip', validUpperZip.toBuffer());
  assert.equal((await readdir(store.importsDir)).length, 0);

  // 3. Nested sub/studio-backup.json alongside card.json still skips persisting the raw ZIP
  const nestedZip = new AdmZip();
  nestedZip.addFile('nested/studio-backup.json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup',
    version: 1,
    includesSecrets: true,
    accounts: [{ id: 'acc-2', name: 'Secret', token: 'pst-NESTED-NEVER-PERSIST' }],
    styles: [],
    projects: [],
    assets: [],
  }), 'utf8'));
  nestedZip.addFile('nested/card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3',
    data: { name: 'NestedCard', description: 'desc' },
  }), 'utf8'));
  const nestedParsed = await parseImport('nested.zip', nestedZip.toBuffer());
  assert.equal(nestedParsed.skipRawArchive, true);
  await studio.importFile('nested.zip', nestedZip.toBuffer());
  const nestedImports = await readdir(store.importsDir);
  assert.ok(!nestedImports.some(name => name.toLowerCase().endsWith('.zip')), `raw nested backup ZIP must not be persisted: ${nestedImports.join(', ')}`);
});

test('MCP delete_presets advertises destructiveHint: true and rejects empty preset selection', async t => {
  const calls: Array<{ tool: string; args: unknown }> = [];
  const server = createStudioMcpServer(async (tool, args) => {
    calls.push({ tool, args });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'round5-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const listed = await client.listTools();
  const delTool = listed.tools.find(tool => tool.name === 'delete_presets');
  assert.ok(delTool, 'delete_presets must be listed');
  assert.equal(delTool!.annotations?.destructiveHint, true);

  const badRes = await client.callTool({ name: 'delete_presets', arguments: { projectId: 'p-1' } });
  assert.equal(badRes.isError, true, 'delete_presets without all:true or presetIds must fail validation');
  assert.equal(calls.length, 0);
});

test('LlmAgentManager persists folderId and projectId on folder and single runs for rollback targeting', async t => {
  const { store, studio } = await fixture(t);
  const folder = studio.createFolder({ name: 'Target Folder' });
  const proj = studio.createProject({ name: 'Folder Char', sheet: 'adult', folderId: folder.id });
  const prof = store.addLlmProfile({
    name: 'Mock', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'mock-m', apiKey: 'sk-mock',
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  try {
    const mgr = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const folderRun = mgr.startRun(studio, { mode: 'folder', profileId: prof.id, folderId: folder.id, projectIds: [proj.id], instruction: 'plan' });
    const inferredFolderRun = mgr.startRun(studio, { mode: 'folder', profileId: prof.id, projectIds: [proj.id], instruction: 'plan2' });
    const singleRun = mgr.startRun(studio, { mode: 'single', profileId: prof.id, projectId: proj.id, instruction: 'plan3' });
    assert.equal(folderRun.folderId, folder.id);
    assert.equal(inferredFolderRun.folderId, folder.id);
    assert.equal(singleRun.projectId, proj.id);
    assert.equal(singleRun.folderId, folder.id);
    for (const id of [folderRun.id, inferredFolderRun.id, singleRun.id]) {
      for (let i = 0; i < 40 && mgr.getRun(studio, id).status === 'running'; i++) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
