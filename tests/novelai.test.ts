import test from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';
import type { Model, Settings } from '../src/shared/types.js';
import {
  buildPayload, fetchSubscription, generateImage, isFreeEligible,
  modelSupportsOutfitReference, modelSupportsReferenceFidelity, modelSupportsReferences,
  NAI_V5_REFERENCE_BUCKETS, NovelAIError, planV5ReferenceBucket, type PayloadInput,
} from '../src/server/novelai.js';

const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 127, alpha: 0.5 } } }).png().toBuffer();
const settings = (overrides: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...overrides });
const input = (overrides: Partial<Settings> = {}): PayloadInput => ({
  settings: settings(overrides), prompt: '1girl, pink hair, upper body, white background', negativePrompt: 'text, blurry', seed: 42, references: [],
});
const subscription = (usage: unknown = { percent: 10, isNegative: false }): Response => Response.json({
  active: true, tier: 3, usage,
  trainingStepsLeft: { fixedTrainingStepsLeft: 100, purchasedTrainingSteps: 50 },
});
const imageResponse = (): Response => new Response(new Uint8Array(png), { status: 201, headers: { 'content-type': 'image/png' } });
function kind(expected: string): (error: unknown) => boolean {
  return error => error instanceof NovelAIError && error.kind === expected;
}

test('each supported model uses its explicit API ID without silently falling back', async () => {
  const expected: Record<Model, string> = {
    'v4.5-full': 'nai-diffusion-4-5-full', 'v4.5-curated': 'nai-diffusion-4-5-curated',
    'v5-full': 'nai-diffusion-5-full', 'v5-curated': 'nai-diffusion-5-curated',
  };
  for (const model of Object.keys(expected) as Model[]) {
    const payload = await buildPayload(input({ model }));
    assert.equal(payload.model, expected[model]);
    assert.equal(payload.parameters.params_version, model.startsWith('v5') ? 4 : 3);
    assert.equal(payload.parameters.n_samples, 1);
    assert.equal(payload.parameters.image_format, 'png');
    assert.equal(payload.parameters.seed, 42);
  }
  await assert.rejects(buildPayload(input({ model: 'future-model' as Model })), kind('invalid'));
});

test('preserves composed prompts and synchronizes base captions including transparency', async () => {
  const source = input({ model: 'v5-full', background: 'transparent' });
  source.prompt = '1girl, pink hair, upper body';
  const payload = await buildPayload(source);
  assert.equal(payload.input, `${source.prompt}, transparent background`);
  assert.deepEqual(payload.parameters.v4_prompt, {
    caption: { base_caption: payload.input, char_captions: [] }, use_coords: false, use_order: true,
  });
  assert.deepEqual(payload.parameters.v4_negative_prompt, { caption: { base_caption: source.negativePrompt, char_captions: [] } });
  assert.equal(payload.parameters.negative_prompt, source.negativePrompt);
  assert.equal(payload.parameters.tag_hint_transparent_background, true);
  assert.equal(payload.parameters.straight_alpha, true);
  assert.equal(payload.parameters.noise_schedule, 'karras');
  const again = await buildPayload({ ...source, prompt: payload.input });
  assert.equal(again.input, payload.input);
});

test('rejects unsupported model features and invalid settings before network activity', async () => {
  await assert.rejects(buildPayload(input({ background: 'transparent' })), kind('invalid'));
  await assert.rejects(buildPayload(input({ model: 'v5-full', sampler: 'ddim_v3' })), kind('invalid'));
  await assert.rejects(buildPayload(input({ model: 'v5-full', guidance: 11 })), kind('invalid'));
  await assert.rejects(buildPayload(input({ cfgRescale: 1.1 })), kind('invalid'));
  await assert.rejects(buildPayload(input({ cfgRescale: -0.1 })), kind('invalid'));
  const rescaled = await buildPayload(input({ model: 'v5-full', cfgRescale: 0.35 }));
  assert.equal(rescaled.parameters.cfg_rescale, 0.35);
  await assert.rejects(buildPayload(input({ width: 833 })), kind('invalid'));
  await assert.rejects(buildPayload({ ...input(), seed: 0x100000000 }), kind('invalid'));
  await assert.rejects(buildPayload({ ...input({ model: 'v4.5-full', allowAnlas: true }), references: [{ data: png, strength: 1.5, fidelity: 1, mode: 'character' }] }), kind('invalid'));
  await assert.rejects(buildPayload({ ...input({ model: 'v4.5-full', allowAnlas: true }), references: [{ data: png, strength: 1, fidelity: 1, mode: 'outfit' }] }), kind('invalid'));
  await assert.rejects(buildPayload({ ...input({ model: 'v5-full', allowAnlas: true }), references: [{ data: png, strength: 5.1, fidelity: 1, mode: 'character' }] }), kind('invalid'));
  assert.equal(modelSupportsReferences('v4.5-full'), true);
  assert.equal(modelSupportsReferences('v5-full'), true);
  assert.equal(modelSupportsReferences('v5-curated'), true);
  assert.equal(modelSupportsOutfitReference('v4.5-full'), false);
  assert.equal(modelSupportsOutfitReference('v5-full'), true);
  assert.equal(modelSupportsReferenceFidelity('v4.5-full'), true);
  assert.equal(modelSupportsReferenceFidelity('v5-full'), false);
});

test('reference requests are resized and padded on V4.5, keep metadata aligned and invert fidelity', async () => {
  const payload = await buildPayload({
    ...input({ allowAnlas: true }),
    references: [{ data: png, strength: 0.65, fidelity: 0.8, mode: 'character&style' }],
  });
  const encoded = (payload.parameters.director_reference_images as string[])[0]!;
  const meta = await sharp(Buffer.from(encoded, 'base64')).metadata();
  assert.equal(meta.width, 1472);
  assert.equal(meta.height, 1472);
  assert.equal(meta.hasAlpha, false);
  assert.deepEqual(payload.parameters.director_reference_strength_values, [0.65]);
  assert.deepEqual(payload.parameters.director_reference_information_extracted, [1]);
  assert.ok(Math.abs((payload.parameters.director_reference_secondary_strength_values as number[])[0]! - 0.2) < 1e-10);
  assert.deepEqual(payload.parameters.director_reference_descriptions, [{ caption: { base_caption: 'character&style', char_captions: [] }, legacy_uc: false }]);
  assert.equal(payload.parameters.skip_cfg_above_sigma, undefined);
});

test('V5 precise reference supports outfit, preferSameOutfit captions, strength up to 5, secondary=0, and 97-bucket crop', async () => {
  assert.equal(NAI_V5_REFERENCE_BUCKETS.length, 97);
  assert.deepEqual(planV5ReferenceBucket(700, 1000), { width: 832, height: 1216, resizeWidth: 851, resizeHeight: 1216, left: 9, top: 0 });
  const portraitPng = await sharp({ create: { width: 700, height: 1000, channels: 3, background: { r: 220, g: 120, b: 180 } } }).png().toBuffer();
  const payload = await buildPayload({
    ...input({ model: 'v5-full', allowAnlas: true }),
    references: [
      { data: portraitPng, strength: 1, fidelity: 0.4, mode: 'character', preferSameOutfit: true },
      { data: png, strength: 2.5, fidelity: 0.9, mode: 'character&style', preferSameOutfit: false },
      { data: png, strength: 3.2, fidelity: 1, mode: 'outfit' },
      { data: png, strength: 5, fidelity: 0.2, mode: 'style' },
    ],
  });
  assert.equal(payload.use_new_shared_trial, true);
  const firstMeta = await sharp(Buffer.from((payload.parameters.director_reference_images as string[])[0]!, 'base64')).metadata();
  assert.equal(firstMeta.width, 832);
  assert.equal(firstMeta.height, 1216);
  assert.equal(firstMeta.hasAlpha, false);
  const squareMeta = await sharp(Buffer.from((payload.parameters.director_reference_images as string[])[1]!, 'base64')).metadata();
  assert.equal(squareMeta.width, 1024);
  assert.equal(squareMeta.height, 1024);
  assert.deepEqual(
    (payload.parameters.director_reference_descriptions as { caption: { base_caption: string }; legacy_uc: boolean }[]).map(d => d.caption.base_caption),
    ['character_mainoutfit', 'character&style_anyoutfit', 'costume', 'style'],
  );
  assert.deepEqual(payload.parameters.director_reference_strength_values, [1, 2.5, 3.2, 5]);
  assert.deepEqual(payload.parameters.director_reference_secondary_strength_values, [0, 0, 0, 0]);
  assert.deepEqual(payload.parameters.director_reference_information_extracted, [1, 1, 1, 1]);
});

test('extreme-aspect V5 references crop before resizing instead of allocating oversized intermediates', async () => {
  const tall = await sharp({ create: { width: 64, height: 20000, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
  const payload = await buildPayload({
    ...input({ model: 'v5-full', allowAnlas: true }),
    references: [{ data: tall, strength: 1, fidelity: 1, mode: 'character' }],
  });
  const meta = await sharp(Buffer.from((payload.parameters.director_reference_images as string[])[0]!, 'base64')).metadata();
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 4096);
  assert.equal(meta.hasAlpha, false);
});

test('free eligibility includes pixel and step bounds and excludes all charged references', async () => {
  assert.equal(isFreeEligible(settings()), true);
  assert.equal(isFreeEligible(settings({ width: 1024, height: 1024 })), true);
  assert.equal(isFreeEligible(settings({ width: 1088, height: 1024 })), false);
  assert.equal(isFreeEligible(settings({ steps: 29 })), false);
  assert.equal(isFreeEligible(settings(), true), false);
  await assert.rejects(buildPayload({ ...input(), references: [{ data: png, strength: 1, fidelity: 1, mode: 'style' }] }), kind('invalid'));
});

test('subscription parses available usage and both Anlas balances without capping surplus', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://image.novelai.net/user/subscription');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-token');
    assert.equal(init?.redirect, 'error');
    return subscription({ percent: 110, purchasedPercent: 20, isNegative: false });
  });
  assert.deepEqual(await fetchSubscription('test-token'), { active: true, tier: 3, quota: 130, unavailable: false, anlas: 150 });
});

test('missing or malformed usage remains unknown instead of being treated as exhausted', async t => {
  t.mock.method(globalThis, 'fetch', async () => subscription({ percent: '10', isNegative: false }));
  const result = await fetchSubscription('test-token');
  assert.equal(result.quota, null);
  assert.equal(result.unavailable, false);
});

test('a lookup timeout is a server problem, not an uncertain image generation', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 504 }));
  await assert.rejects(fetchSubscription('test-token'), kind('server'));
});

test('unknown V5 quota prevents generation and is not an account-rotation quota error', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return subscription(null); });
  await assert.rejects(generateImage({ ...input({ model: 'v5-full' }), token: 'test-token' }), kind('server'));
  assert.equal(calls, 1);
});

test('exhausted V5 quota blocks the POST while a valid V4.5 Opus request needs no V5 quota', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    urls.push(String(url));
    return String(url).endsWith('/user/subscription') ? subscription({ percent: 0, isNegative: true }) : imageResponse();
  });
  await assert.rejects(generateImage({ ...input({ model: 'v5-full' }), token: 'test-token' }), kind('quota'));
  assert.equal(urls.length, 1);
  const result = await generateImage({ ...input(), token: 'test-token' });
  assert.equal(urls.length, 3);
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(result.buffer, png);
});

test('a non-Opus account cannot use free mode even when usage percent is present', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ active: true, tier: 1, usage: { percent: 100, isNegative: false } }); });
  await assert.rejects(generateImage({ ...input(), token: 'test-token' }), kind('auth'));
  assert.equal(calls, 1);
});

test('generation accepts a bounded ZIP image while skipping metadata files and preserving image bytes', async t => {
  const zip = new AdmZip();
  zip.addFile('0-readme.txt', Buffer.from('not an image'));
  zip.addFile('image_0.png', png);
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://image.novelai.net/ai/generate-image');
    assert.equal(init?.method, 'POST');
    assert.equal((init?.headers as Record<string, string>).Accept, 'application/zip');
    return new Response(new Uint8Array(zip.toBuffer()), { status: 201, headers: { 'content-type': 'binary/octet-stream' } });
  });
  const result = await generateImage({ ...input({ allowAnlas: true }), token: 'test-token' });
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(result.buffer, png);
});

test('generation accepts official JSON image response', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ images: [{ image: png.toString('base64'), seed: 42, index: 0 }] }, { status: 201 }));
  const result = await generateImage({ ...input({ allowAnlas: true }), token: 'test-token' });
  assert.deepEqual(result.buffer, png);
});

test('429 and concurrency conflicts are rate limits, never quota rotation signals', async t => {
  let status = 429;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'echo: secret-token' }, { status }));
  for (const code of [429, 409]) {
    status = code;
    await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'secret-token' }), error => {
      assert.ok(error instanceof NovelAIError);
      assert.equal(error.kind, 'rate_limit');
      assert.equal(error.status, code);
      assert.equal(error.message.includes('secret-token'), false);
      return true;
    });
  }
});

test('authentication, insufficient credit and server failures stay distinct', async t => {
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status }));
  for (const [code, expected] of [[401, 'auth'], [402, 'quota'], [500, 'server'], [400, 'invalid'], [504, 'uncertain']] as const) {
    status = code;
    await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'test-token' }), kind(expected));
  }
});

test('network loss after sending is uncertain and never exposes an echoed credential', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('connection lost for secret-token'); });
  await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'secret-token' }), error => {
    assert.ok(error instanceof NovelAIError);
    assert.equal(error.kind, 'uncertain');
    assert.equal(error.message.includes('secret-token'), false);
    return true;
  });
});

test('oversized or malformed successful responses are uncertain, so the queue cannot blindly regenerate', async t => {
  let oversized = true;
  t.mock.method(globalThis, 'fetch', async () => oversized
    ? new Response('x', { status: 201, headers: { 'content-length': String(60 * 1024 * 1024) } })
    : Response.json({ images: [{ image: 'not-base64!!' }] }, { status: 201 }));
  await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'test-token' }), kind('uncertain'));
  oversized = false;
  await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'test-token' }), kind('uncertain'));
});

test('pre-aborted generation is rejected before any provider call', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return imageResponse(); });
  await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'test-token', signal: AbortSignal.abort() }), kind('invalid'));
  assert.equal(calls, 0);
});

test('an image with a truncated pixel stream is not accepted solely because its header is valid', async t => {
  const truncated = png.subarray(0, Math.floor(png.length * 0.7));
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(truncated), { status: 201, headers: { 'content-type': 'image/png' } }));
  await assert.rejects(generateImage({ ...input({ allowAnlas: true }), token: 'test-token' }), kind('uncertain'));
});
