import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { applyThemeToDocument, getInitialTheme } from '../src/ui/ThemePicker.js';

test('single-mode agent rejects chat-only/destructive tools not in buildAgentTools allowlist', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-r14-allowlist-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [5] });
  const origFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = origFetch;
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const proj = studio.createProject({ name: 'Target', exportName: 'Target', characterTags: '1girl' });
  const initialPresetCount = proj.presets.length;
  assert.ok(initialPresetCount > 0);
  const profile = store.addLlmProfile({
    name: 'OpenAI Mock',
    provider: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-test',
    apiKey: 'sk-test-allowlist-1234',
    isDefault: true,
  });

  let callCount = 0;
  const toolResultsSeen: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    callCount++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: string }> };
    if (callCount === 1) {
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_del_1',
              type: 'function',
              function: {
                name: 'delete_presets',
                arguments: JSON.stringify({ projectId: proj.id, presetIds: [proj.presets[0]!.id] }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    for (const m of body.messages ?? []) {
      if (m.role === 'tool' && typeof m.content === 'string') toolResultsSeen.push(m.content);
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '알겠습니다.' } }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const run = manager.startRun(studio, {
    mode: 'single',
    projectId: proj.id,
    profileId: profile.id,
    instruction: '테스트 지시',
    allowQueueGeneration: false,
  });
  const done = await manager.waitForRun(studio, run.id, 5000);
  assert.equal(done.status, 'completed');
  assert.equal(studio.project(proj.id).presets.length, initialPresetCount, 'disallowed delete_presets must not delete presets');
  assert.ok(toolResultsSeen.some(msg => msg.includes('허용되지 않는 도구')), 'tool error should report disallowed tool');
});

test('Gemini chat empty-response nudge removes empty model parts:[] before continuing', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-r14-gemini-nudge-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [5] });
  const origFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = origFetch;
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const profile = store.addLlmProfile({
    name: 'Gemini Mock',
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    apiKey: 'AIza-test-nudge-1234',
    isDefault: true,
  });

  let callCount = 0;
  let thirdTurnContents: Array<{ role?: string; parts?: unknown[] }> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    callCount++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { contents?: Array<{ role?: string; parts?: unknown[] }> };
    if (callCount === 1) {
      return new Response(JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ functionCall: { name: 'list_folders', args: {} } }] },
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (callCount === 2) {
      // Simulate empty model turn right after tool result
      return new Response(JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: { role: 'model', parts: [] },
        }],
        usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 0, totalTokenCount: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    thirdTurnContents = body.contents ?? [];
    return new Response(JSON.stringify({
      candidates: [{
        finishReason: 'STOP',
        content: { role: 'model', parts: [{ text: '폴더 목록을 확인했어요.' }] },
      }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const run = manager.startRun(studio, {
    mode: 'chat',
    profileId: profile.id,
    instruction: '폴더 목록 보여줘',
    allowQueueGeneration: false,
  });
  const done = await manager.waitForRun(studio, run.id, 5000);
  assert.equal(done.status, 'completed');
  assert.equal(callCount, 3);
  assert.equal(
    thirdTurnContents.some(c => c.role === 'model' && Array.isArray(c.parts) && c.parts.length === 0),
    false,
    '3rd Gemini request must not contain an empty { role: "model", parts: [] } entry',
  );
  const lastContent = thirdTurnContents[thirdTurnContents.length - 1];
  assert.equal(lastContent?.role, 'user');
  assert.ok(Array.isArray(lastContent?.parts) && lastContent.parts.length >= 2, 'nudge should be merged into preceding user functionResponse parts');
});

test('sendMessage and resumeRun clone mutable steps, usage, and completedProjectIds from previous run', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-r14-clone-state-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [5] });
  const origFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = origFetch;
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const profile = store.addLlmProfile({
    name: 'OpenAI Clone',
    provider: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-test',
    apiKey: 'sk-test-clone-1234',
    isDefault: true,
  });

  globalThis.fetch = (async () => new Response(JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '완료' } }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  const first = manager.startRun(studio, {
    mode: 'chat',
    profileId: profile.id,
    instruction: '안녕',
    allowQueueGeneration: false,
  });
  const firstDone = await manager.waitForRun(studio, first.id, 5000);
  const oldSteps = firstDone.steps;
  const oldUsage = firstDone.usage;
  const oldCompleted = firstDone.completedProjectIds;

  const followUp = manager.sendMessage(studio, first.id, { message: '후속 질문' });
  assert.notEqual(followUp.steps, oldSteps, 'sendMessage must clone steps array');
  assert.notEqual(followUp.usage, oldUsage, 'sendMessage must clone usage object');
  assert.notEqual(followUp.completedProjectIds, oldCompleted, 'sendMessage must clone completedProjectIds array');
  await manager.waitForRun(studio, followUp.id, 5000);
});

test('ThemePicker storage helpers tolerate throwing localStorage', t => {
  const origStorage = globalThis.localStorage;
  const origDocument = globalThis.document;
  t.after(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: origStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
  });

  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: throwingStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: { documentElement: { dataset: {} as Record<string, string> } },
    configurable: true,
    writable: true,
  });

  assert.equal(getInitialTheme(), 'cool');
  assert.doesNotThrow(() => applyThemeToDocument('dark'));
  assert.equal((globalThis.document.documentElement.dataset as Record<string, string>).theme, 'dark');
});
