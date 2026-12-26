import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { exportStudioBackup } from '../src/server/backup.js';
import { TagPolicyError, validateAgentTags } from '../src/server/validation.js';
import { validatePromptPlan } from '../src/server/prompt-policy.js';

async function callHttpMcp(mcpUrl: string, id: number, name: string, args: Record<string, unknown>) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  return await res.json() as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { error?: string };
    };
  };
}

test('HTTP MCP exposes TagPolicyError validation details instead of swallowing them', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r16-mcp-policy-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Direct unit checks for TagPolicyError
  assert.throws(() => validateAgentTags('1girl, masterpiece, best quality'), TagPolicyError);
  assert.throws(
    () => validatePromptPlan({
      targetModel: 'v4.5-full',
      presets: [{ key: 'neutral', prompt: '1girl, watercolor' }],
    }, studio.store.settings),
    TagPolicyError,
  );

  // Obtain HTTP MCP URL via authenticated session
  const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
  const risu = await (await fetch(`${baseUrl}/api/integration/risuai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: '{}',
  })).json() as { url: string };
  const mcpUrl = risu.url.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`);

  // Calling create_character with forbidden quality/style tags over HTTP MCP must return the exact TagPolicyError message
  const rpc = await callHttpMcp(mcpUrl, 1, 'create_character', {
    name: 'PolicyTest',
    characterTags: '1girl, masterpiece, best quality',
  });
  assert.equal(rpc.result?.isError, true);
  const errText = rpc.result?.structuredContent?.error ?? rpc.result?.content?.[0]?.text ?? '';
  assert.match(errText, /화풍·품질/, 'HTTP MCP should surface TagPolicyError message verbatim');
  assert.equal(errText.includes('작업을 처리하지 못했습니다'), false);
});

test('HTTP MCP dispatch is gated by restoreInProgress during backup restore', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r16-mcp-restore-gate-'));
  const backupPath = path.join(dir, 'backup.zip');
  const store = new Store(path.join(dir, 'data'), randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Export valid backup ZIP
  const ws = createWriteStream(backupPath);
  await exportStudioBackup(studio, ws, { appVersion: '0.3.11' });
  await new Promise<void>((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); ws.end(); });
  const zipBytes = await readFile(backupPath);

  const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
  const risu = await (await fetch(`${baseUrl}/api/integration/risuai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: '{}',
  })).json() as { url: string };
  const mcpUrl = risu.url.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`);

  // Hook studio.waitUntilIdle so restore stays paused inside restoreInProgress=true while we send an HTTP MCP call
  let enteredWait!: () => void;
  const waitEntered = new Promise<void>(resolve => { enteredWait = resolve; });
  let releaseWait!: () => void;
  const waitGate = new Promise<void>(resolve => { releaseWait = resolve; });
  const origWait = studio.waitUntilIdle.bind(studio);
  studio.waitUntilIdle = async () => {
    enteredWait();
    await waitGate;
    return origWait();
  };

  const restorePromise = fetch(`${baseUrl}/api/backup/restore?mode=replace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': csrfToken },
    body: zipBytes,
  });

  await waitEntered;
  try {
    const rpc = await callHttpMcp(mcpUrl, 2, 'create_character', { name: 'DuringRestore' });
    assert.equal(rpc.result?.isError, true);
    const errText = rpc.result?.structuredContent?.error ?? rpc.result?.content?.[0]?.text ?? '';
    assert.match(errText, /백업 복원이 진행 중입니다/, 'HTTP MCP must reject calls while restoreInProgress is true');
  } finally {
    releaseWait();
  }

  const restoreRes = await restorePromise;
  assert.equal(restoreRes.status, 200);
  assert.equal(studio.store.list('projects').length, 0, 'blocked HTTP MCP call must not create any project');
});
