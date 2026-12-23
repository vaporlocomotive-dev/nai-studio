import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { lookupPromptTags } from '../src/server/tag-lookup.js';

test('remote tag-lookup cache respects useLocalE621 toggles without refetching', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r11-e621-cache-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(
    path.join(dir, 'e621_nai_v5_tags.txt'),
    'wolf ears [general | 5000]: wolf ears\nwolf tail [general | 4200]: wolf tail\n',
    'utf8',
  );

  let fetchCalls = 0;
  const fetcher = (async () => {
    fetchCalls++;
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const first = await lookupPromptTags({ tags: ['wolf_snout_rare'] }, fetcher, { useLocalE621: false, dataDir: dir });
  assert.equal(first.results[0]!.relatedE621Tags, undefined);
  assert.ok(fetchCalls > 0, 'first uncached call should query remote');
  const callsAfterFirst = fetchCalls;

  const second = await lookupPromptTags({ tags: ['wolf_snout_rare'] }, fetcher, { useLocalE621: true, dataDir: dir });
  assert.equal(fetchCalls, callsAfterFirst, 'second call should reuse remote cache');
  assert.ok(second.results[0]!.relatedE621Tags && second.results[0]!.relatedE621Tags.length > 0, 'E621 suggestions must appear when enabled');

  const third = await lookupPromptTags({ tags: ['wolf_snout_rare'] }, fetcher, { useLocalE621: false, dataDir: dir });
  assert.equal(fetchCalls, callsAfterFirst, 'third call should reuse remote cache');
  assert.equal(third.results[0]!.relatedE621Tags, undefined, 'E621 suggestions must disappear when disabled');
});

test('missing offline dictionary file is not permanently cached as empty', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r11-missing-dict-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const fetcher = (async () => new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  const before = await lookupPromptTags({ tags: ['celestial_ribbon_r11'] }, fetcher, { useLocalDanbooru: true, dataDir: dir });
  assert.equal(before.results[0]!.status, 'unverified');

  await writeFile(
    path.join(dir, 'danbooru_nai_v5_tags.txt'),
    'celestial ribbon r11 [general | 120]: celestial ribbon\n',
    'utf8',
  );

  const after = await lookupPromptTags({ tags: ['celestial_ribbon_r11'] }, fetcher, { useLocalDanbooru: true, dataDir: dir });
  assert.equal(after.results[0]!.status, 'danbooru');
  assert.equal(after.results[0]!.danbooruPostCount, 120);
});

test('Store.addAccount succeeds even when an existing account has an undecryptable token', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r11-store-acct-'));
  const store = new Store(dir, Buffer.alloc(32, 111));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  store.put('accounts', {
    id: 'corrupt-acct-1',
    name: 'Legacy Corrupt',
    tokenHint: '••••0000',
    enabled: false,
    priority: 0,
    active: null,
    tier: null,
    quota: null,
    unavailable: false,
    anlas: null,
    status: 'invalid',
    encryptedToken: 'not-valid-aes-gcm-ciphertext',
  });

  const added = store.addAccount('Fresh Account', 'pst-valid-token-12345678');
  assert.equal(added.name, 'Fresh Account');
  assert.equal(store.token(added.id), 'pst-valid-token-12345678');
});
