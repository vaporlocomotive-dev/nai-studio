import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { parseImport } from '../src/server/imports.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';
import { SettingsDialog } from '../src/ui/SettingsDialog.js';
import { ReferenceEditor } from '../src/ui/Inspector.js';
import type { LlmRunState, Project, Reference, StudioState } from '../src/shared/types.js';

async function storeFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-round4-'));
  const store = new Store(dir, Buffer.alloc(32, 23));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function chatRun(id: string, startedAt: string, status: LlmRunState['status'] = 'completed'): LlmRunState {
  return {
    id, mode: 'chat', profileId: 'p', profileName: 'p', model: 'm', status,
    startedAt, instruction: '이어서 설계', allowQueueGeneration: false, concurrency: 1,
    targetProjectIds: ['char-a'], completedProjectIds: [], failedProjectIds: [], resumable: true,
    totalProjects: 1, completedProjects: 0, failedProjects: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, steps: [], reply: '',
  };
}

test('a resumed run with an older startedAt is not trimmed away right after being saved', async t => {
  const { store } = await storeFixture(t);
  const base = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < 31; i++) store.saveLlmRun(chatRun(`run-${i}`, new Date(base + i * 60_000).toISOString()));
  // A chat run resumed days later keeps its original startedAt, then persists while still running.
  store.saveLlmRun(chatRun('old-resumed', new Date(base - 3_600_000).toISOString(), 'running'));
  assert.ok(store.getLlmRun('old-resumed'), 'the run being saved must survive the 30-run history trim');
  assert.equal(store.getLlmRun('old-resumed')?.status, 'running');
  // Ten newer runs arrive; the cap must still bound growth without resurrecting dead runs.
  for (let i = 31; i < 41; i++) store.saveLlmRun(chatRun(`run-${i}`, new Date(base + 100_000 + i * 60_000).toISOString()));
  assert.ok(store.getLlmRun('run-40'), 'newest run stays');
  const listed = store.listLlmRuns(100);
  assert.ok(listed.length <= 31, `history stays bounded, got ${listed.length}`);
});

test('a corrupt backup manifest does not abort an otherwise valid archive import', async () => {
  const zip = new AdmZip();
  zip.addFile('_folder.json', Buffer.from('{"type": "sdstudio-folder-backup", "version": 1,'));
  zip.addFile('card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3',
    data: { name: '뇨루', description: '설명', personality: '성격', scenario: '상황', first_mes: '인사', mes_example: '예시' },
  })));
  const result = await parseImport('backup.zip', zip.toBuffer());
  assert.equal(result.projects.length, 1, 'the healthy card.json must still be imported');
  assert.equal(result.projects[0].name, '뇨루');
  assert.ok(result.warnings.some(warning => warning.includes('_folder.json')), 'the broken manifest is reported, not thrown');
});

test('unsaved reference edits survive a state sync refresh', async () => {
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevDispatcher = internals.H;
  const slots: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<() => void> = [];
  let cursor = 0;
  internals.H = {
    useState: (init: unknown) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [slots[i], (next: unknown) => { slots[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[i]) : next; }];
    },
    useRef: (initial: unknown) => { const i = cursor++; if (!(i in refs)) refs[i] = { current: initial }; return refs[i]; },
    useEffect: (fn: () => void) => { const i = cursor++; effects[i] = fn; },
  };
  const reference: Reference = { assetId: 'ref-1', enabled: true, strength: 1, fidelity: 1, mode: 'character' };
  const project = { id: 'project-1', references: [reference] } as Project;
  const refresh = async () => {};
  const callEditor = (nextReference: Reference) => {
    cursor = 0;
    return ReferenceEditor({ reference: nextReference, project, model: 'v4.5-full', asset: undefined, refresh });
  };
  type Element = { type: unknown; props: Record<string, unknown> };
  const collect = (node: unknown, found: Element[]) => {
    if (Array.isArray(node)) { for (const child of node) collect(child, found); return; }
    if (node && typeof node === 'object' && 'type' in node && 'props' in node) {
      const element = node as Element;
      found.push(element);
      collect(element.props.children, found);
    }
  };
  try {
    const firstRender = callEditor(reference);
    const elements: Element[] = [];
    collect(firstRender, elements);
    const strengthInput = elements.find(element => element.type === 'input' && element.props.type === 'number');
    assert.ok(strengthInput, 'strength input renders');
    (strengthInput.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '0.55' } });
    assert.equal((slots[0] as Reference).strength, 0.55, 'edit lands in the draft');
    // App polling replaces the project object; ReferenceEditor receives a fresh reference object.
    const synced = { ...reference, strength: 1, fidelity: 1 };
    callEditor(synced);
    effects.at(-1)?.();
    assert.equal((slots[0] as Reference).strength, 0.55, 'polling sync must not wipe the unsaved edit');
    // Saving clears the dirty flag so later syncs re-adopt the stored value.
    const savedRender = callEditor(synced);
    const savedElements: Element[] = [];
    collect(savedRender, savedElements);
    const saveButton = savedElements.find(element => element.props.onClick && String(element.props.children ?? '').includes('참조 저장'));
    assert.ok(saveButton, 'save button renders');
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    try {
      (saveButton.props.onClick as () => void)();
      await new Promise(resolve => setTimeout(resolve, 0));
    } finally { globalThis.fetch = origFetch; }
    const stored = { ...reference, strength: 0.55, fidelity: 1 };
    callEditor(stored);
    effects.at(-1)?.();
    assert.equal((slots[0] as Reference).strength, 0.55, 'after save the stored reference is adopted');
  } finally { internals.H = prevDispatcher; }
});

test('anthropic thinking budget stays below the configured max_tokens', async t => {
  const { store } = await storeFixture(t);
  const studio = new Studio(store, { startWorker: false });
  t.after(() => studio.close());
  const profile = store.addLlmProfile({
    name: '작은 예산', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-test',
    apiKey: 'sk-test', maxTokens: 256, reasoningEffort: 'high',
  });
  const origFetch = globalThis.fetch;
  let captured: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes('api.anthropic.com')) return origFetch(input, init);
    captured = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify({
      stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 3, output_tokens: 1 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const manager = new LlmAgentManager({ selfPort: 3210 });
    const result = await manager.testProfile(studio, profile.id);
    assert.equal(result.reply, 'OK');
    assert.ok(captured, 'provider request captured');
    assert.equal(captured!.max_tokens, 256);
    const thinking = captured!.thinking as { type: string; budget_tokens: number };
    assert.equal(thinking.type, 'enabled');
    assert.ok(thinking.budget_tokens < 256, `budget_tokens ${thinking.budget_tokens} must be below max_tokens 256`);
  } finally { globalThis.fetch = origFetch; }
});

test('settings dialog only accepts a delay at or above the server minimum', () => {
  const state: StudioState = {
    settings: DEFAULT_SETTINGS, projects: [], folders: [], assets: [], jobs: [], accounts: [], styles: [], modules: [],
    paused: true, activeAccountId: null,
  };
  const html = renderToStaticMarkup(React.createElement(SettingsDialog, {
    state, theme: 'cool', onSelectTheme: () => {}, onClose: () => {}, refresh: async () => {}, initialTab: 'generation',
  }));
  const labelIndex = html.indexOf('요청 사이 대기 시간');
  assert.ok(labelIndex >= 0, 'delay field renders');
  const minMatch = html.slice(labelIndex, labelIndex + 400).match(/min="(\d+)"/);
  assert.ok(minMatch, 'delay input exposes a min');
  assert.ok(Number(minMatch![1]) >= 1000, `delay min must match the server minimum of 1000ms, got ${minMatch![1]}`);
});