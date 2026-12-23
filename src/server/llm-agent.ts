import { z } from 'zod';
import type { GeminiSafetyThreshold, GuideModule, Job, LlmProfile, LlmProviderKind, LlmReasoningEffort, LlmRunState, LlmRunStep, LlmServiceTier, Project } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { id, now } from './store.js';
import { buildDesignBrief, DESIGN_WORKFLOW } from './design-workflow.js';
import { designSourceFingerprint, promptContextFingerprint } from './design.js';
import { inlineToolSchema, mcpFolderId } from './mcp-schema.js';
import { agentPlanSchema, batchSchema, exportSchema, folderListSchema, folderSchema, moveProjectsSchema, projectCreateSchema, readModuleSchema, setPresetSeedSchema, updateStylePromptsSchema, validateAgentTags } from './validation.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';
import { renderRisuPresetMessages, type RisuStructuredMessage } from './risup.js';
import { redactSecrets } from './security.js';

const serviceTierSchema = z.enum(['auto', 'flex']);
const reasoningEffortSchema = z.enum(['default', 'none', 'low', 'medium', 'high']);
const geminiSafetyThresholdSchema = z.enum(['default', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF']);
const temperatureSchema = z.number().min(0).max(2).nullable();
const topPSchema = z.number().min(0).max(1).nullable();
const maxTokensSchema = z.number().int().min(256).max(65536).nullable();
const penaltySchema = z.number().min(-2).max(2).nullable();

export const BLOCKED_LLM_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
]);

const BLOCKED_LLM_METADATA_DOMAINS = [
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
] as const;

function getSelfStudioPort(): number {
  const parsed = Number(process.env.NAI_STUDIO_PORT ?? 3210);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 3210;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host.includes(':')) return null;
  let normalized = host;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parseGroup = (group: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    return Number.parseInt(group, 16);
  };
  const out: number[] = [];
  for (const group of left) {
    const n = parseGroup(group);
    if (n === null) return null;
    out.push(n);
  }
  if (halves.length === 2) {
    for (let i = 0; i < missing; i++) out.push(0);
  }
  for (const group of right) {
    const n = parseGroup(group);
    if (n === null) return null;
    out.push(n);
  }
  return out.length === 8 ? out : null;
}

function extractMappedIpv4(hextets: readonly number[]): [number, number, number, number] | null {
  const hi = hextets[6]!;
  const lo = hextets[7]!;
  const toOctets = (): [number, number, number, number] => [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  // IPv4-mapped (::ffff:0:0/96)
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff) {
    return toOctets();
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0xffff && hextets[5] === 0) {
    return toOctets();
  }
  // IPv4-compatible (::/96, excluding :: and ::1 which are handled directly)
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 && (hi !== 0 || lo > 1)) {
    return toOctets();
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) {
    return toOctets();
  }
  return null;
}

export function validateLlmBaseUrlError(rawUrl: string, selfPort = getSelfStudioPort()): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  if (u.username || u.password) {
    return 'API 주소에 사용자 이름이나 비밀번호를 포함할 수 없습니다.';
  }

  const rawHost = u.hostname.toLowerCase();
  let bare = rawHost.replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
  if (!bare) {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  // Re-canonicalize hosts that had trailing dots stripped (e.g. 0177.0.0.1.. or 0xa9fea9fe..)
  if (rawHost.endsWith('.') && !bare.includes(':')) {
    try {
      bare = new URL(`http://${bare}`).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
    } catch {
      return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
    }
  }

  if (
    BLOCKED_LLM_METADATA_HOSTS.has(bare) ||
    BLOCKED_LLM_METADATA_DOMAINS.some(domain => bare.endsWith(`.${domain}`))
  ) {
    return '클라우드 메타데이터 주소는 API 주소로 사용할 수 없습니다.';
  }

  const effectivePort = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);

  const checkIpv4 = (octets: readonly [number, number, number, number]): string | null => {
    const [a, b] = octets;
    if (a === 0) {
      return '지정되지 않은 네트워크 주소(0.0.0.0)는 API 주소로 사용할 수 없습니다.';
    }
    if (a === 169 && b === 254) {
      return '링크-로컬 및 클라우드 메타데이터 대역(169.254.0.0/16)은 API 주소로 사용할 수 없습니다.';
    }
    if (a === 127 && effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
    return null;
  };

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) {
    return checkIpv4(ipv4);
  }

  const ipv6 = parseIpv6Hextets(bare);
  if (ipv6) {
    if (ipv6.every(h => h === 0)) {
      return '지정되지 않은 네트워크 주소(::)는 API 주소로 사용할 수 없습니다.';
    }
    if (ipv6[0] === 0xfd00 && ipv6[1] === 0x0ec2) {
      return '클라우드 메타데이터 주소는 API 주소로 사용할 수 없습니다.';
    }
    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return 'IPv6 링크-로컬 대역(fe80::/10)은 API 주소로 사용할 수 없습니다.';
    }
    const mappedIpv4 = extractMappedIpv4(ipv6);
    if (mappedIpv4) {
      return checkIpv4(mappedIpv4);
    }
    const isIpv6Loopback = ipv6.slice(0, 7).every(h => h === 0) && ipv6[7] === 1;
    if (isIpv6Loopback && effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
    return null;
  }

  if (bare === 'localhost' || bare.endsWith('.localhost')) {
    if (effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
  }

  return null;
}

function assertSafeLlmBaseUrl(rawUrl: string, selfPort?: number): void {
  const err = validateLlmBaseUrlError(rawUrl, selfPort);
  if (err) throw new StudioError(err, 400);
}

function createLlmBaseUrlSchema(selfPort?: number) {
  return z.string().trim().min(1).max(500).superRefine((v, ctx) => {
    const err = validateLlmBaseUrlError(v, selfPort);
    if (err) ctx.addIssue({ code: 'custom', message: err });
  });
}

export function createLlmProfileCreateSchema(selfPort?: number) {
  return z.object({
    name: z.string().trim().min(1).max(120),
    provider: z.enum(['openai-compatible', 'gemini', 'anthropic']),
    baseUrl: createLlmBaseUrlSchema(selfPort),
    model: z.string().trim().min(1).max(200),
    apiKey: z.string().max(4096).default(''),
    maxTurns: z.number().int().min(1).max(20).optional(),
    serviceTier: serviceTierSchema.optional(),
    temperature: temperatureSchema.optional(),
    topP: topPSchema.optional(),
    maxTokens: maxTokensSchema.optional(),
    frequencyPenalty: penaltySchema.optional(),
    presencePenalty: penaltySchema.optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
    isDefault: z.boolean().optional(),
  }).strict();
}

export function createLlmProfilePatchSchema(selfPort?: number) {
  return z.object({
    name: z.string().trim().min(1).max(120).optional(),
    provider: z.enum(['openai-compatible', 'gemini', 'anthropic']).optional(),
    baseUrl: createLlmBaseUrlSchema(selfPort).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    apiKey: z.string().max(4096).optional(),
    maxTurns: z.number().int().min(1).max(20).optional(),
    serviceTier: serviceTierSchema.optional(),
    temperature: temperatureSchema.optional(),
    topP: topPSchema.optional(),
    maxTokens: maxTokensSchema.optional(),
    frequencyPenalty: penaltySchema.optional(),
    presencePenalty: penaltySchema.optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
    isDefault: z.boolean().optional(),
  }).strict();
}

export const llmProfileCreateSchema = createLlmProfileCreateSchema();
export const llmProfilePatchSchema = createLlmProfilePatchSchema();

export const llmRunStartSchema = z.object({
  profileId: z.string().trim().min(1).max(160).optional(),
  mode: z.enum(['chat', 'single', 'folder']),
  projectId: z.string().trim().min(1).max(160).optional(),
  folderId: z.string().nullable().optional(),
  projectIds: z.array(z.string().trim().min(1).max(160)).min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(10000),
  allowQueueGeneration: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(4).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
}).strict();

export const llmRunMessageSchema = z.object({
  message: z.string().trim().min(1).max(10000),
  profileId: z.string().trim().min(1).max(160).optional(),
  allowQueueGeneration: z.boolean().optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
}).strict();

interface TurnTuningOptions {
  serviceTier?: LlmServiceTier;
  temperature?: number | null;
  topP?: number | null;
  maxTokens?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  reasoningEffort?: LlmReasoningEffort;
  geminiSafetyThreshold?: GeminiSafetyThreshold;
}

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface ProviderToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

interface ProviderTurnResult {
  text: string;
  toolCalls: ProviderToolCall[];
  finishReason?: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  rawAssistantMessage: unknown;
}

function sanitizeMessage(msg: string, secret: string): string {
  const out = redactSecrets(msg, [secret]);
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

/** Gemini functionDeclarations rejects additionalProperties, exclusiveMinimum/Maximum, const, etc. */
export function cleanGeminiSchema(node: unknown, inPropertiesMap = false): unknown {
  if (Array.isArray(node)) return node.map(item => cleanGeminiSchema(item, false));
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  if (inPropertiesMap) {
    const propsOut: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      propsOut[k] = cleanGeminiSchema(v, false);
    }
    return propsOut;
  }
  const unionKey = Array.isArray(src.anyOf) ? 'anyOf' : Array.isArray(src.oneOf) ? 'oneOf' : null;
  if (unionKey) {
    const branches = src[unionKey] as unknown[];
    const isNullBranch = (branch: unknown): boolean => {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return false;
      const type = (branch as Record<string, unknown>).type;
      return type === 'null' || (Array.isArray(type) && type.length === 1 && type[0] === 'null');
    };
    const nonNullBranches = branches.filter(branch => !isNullBranch(branch));
    if (branches.some(isNullBranch) && nonNullBranches.length === 1 && nonNullBranches[0] && typeof nonNullBranches[0] === 'object' && !Array.isArray(nonNullBranches[0])) {
      const cleanedBranch = cleanGeminiSchema(nonNullBranches[0], false);
      const branchOut = cleanedBranch && typeof cleanedBranch === 'object' && !Array.isArray(cleanedBranch)
        ? cleanedBranch as Record<string, unknown>
        : {};
      const siblings = cleanGeminiSchema(
        Object.fromEntries(Object.entries(src).filter(([k]) => k !== 'anyOf' && k !== 'oneOf')),
        false,
      ) as Record<string, unknown>;
      return { ...siblings, ...branchOut, nullable: true };
    }
  }
  const out: Record<string, unknown> = {};
  const isInteger = src.type === 'integer' || (Array.isArray(src.type) && src.type.includes('integer'));
  for (const [k, v] of Object.entries(src)) {
    if (['additionalProperties', '$schema', 'multipleOf', 'pattern', 'propertyNames', 'const', '$ref', '$defs', 'definitions', 'default', 'format'].includes(k)) continue;
    if (k === 'exclusiveMinimum') {
      if (typeof v === 'number' && out.minimum === undefined) {
        out.minimum = isInteger ? Math.floor(v) + 1 : v;
      }
      continue;
    }
    if (k === 'exclusiveMaximum') {
      if (typeof v === 'number' && out.maximum === undefined) {
        out.maximum = isInteger ? Math.ceil(v) - 1 : v;
      }
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      out.properties = cleanGeminiSchema(v, true);
      continue;
    }
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.find(t => t !== 'null') ?? 'string';
      if (String(nonNull).toLowerCase() !== 'null') out.type = String(nonNull).toUpperCase();
      if (v.includes('null')) out.nullable = true;
      continue;
    }
    if (k === 'type' && typeof v === 'string') {
      if (v.toLowerCase() === 'null') {
        out.nullable = true;
      } else {
        out.type = v.toUpperCase();
      }
      continue;
    }
    out[k] = cleanGeminiSchema(v, false);
  }
  return out;
}

function safeJsonParse(raw: unknown): { args: Record<string, unknown>; parseError?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { args: raw as Record<string, unknown> };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { args: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed as Record<string, unknown> };
      return { args: {}, parseError: '도구 인자 JSON은 객체여야 합니다.' };
    } catch {
      return { args: {}, parseError: '도구 인자 JSON이 잘렸거나 형식이 올바르지 않아요 (maxTokens 부족 가능성). 올바른 JSON 객체로 다시 호출해 주세요.' };
    }
  }
  return { args: {} };
}

class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const DEFAULT_RETRY_DELAYS_MS = [3000, 6000, 12000, 20000, 30000, 30000];
const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);

function isRetryableProviderError(error: unknown, userSignal: AbortSignal): boolean {
  if (userSignal.aborted) return false;
  if (error instanceof StudioError) return false;
  if (error instanceof ProviderHttpError) return RETRYABLE_HTTP_STATUS.has(error.status);
  if (error instanceof Error) {
    // Non-user AbortError / TimeoutError / network drop / DNS failure after sleep-wake
    const name = error.name || '';
    const msg = `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    if (/unexpected redirect/i.test(msg)) return false;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    if (/fetch failed|failed to fetch|econnreset|etimedout|enotfound|eai_again|econnrefused|enetunreach|ehostunreach|epipe|socket|network|timeout|aborted|terminated|premature close|other side closed/i.test(msg)) {
      return true;
    }
  }
  return false;
}

async function fetchProvider(endpoint: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(endpoint, { ...init, redirect: 'error' });
  } catch (error) {
    const msg = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : '';
    if (/unexpected redirect/i.test(msg)) {
      throw new StudioError('보안을 위해 LLM API 리다이렉트는 허용되지 않습니다.', 400);
    }
    throw error;
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('작업이 중단되었습니다.'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error('작업이 중단되었습니다.')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function appendEndpointPath(baseUrl: string, suffix: string, alreadyEndsWith?: string): string {
  const u = new URL(baseUrl);
  let pathname = u.pathname.replace(/\/+$/, '');
  if (!alreadyEndsWith || !pathname.endsWith(alreadyEndsWith)) {
    pathname = `${pathname}${suffix}`;
  }
  u.pathname = pathname;
  return u.toString();
}

async function callProviderTurn(
  provider: LlmProviderKind,
  baseUrl: string,
  model: string,
  apiKey: string,
  systemPrompt: string,
  messages: unknown[],
  tools: ToolDef[],
  signal: AbortSignal,
  tuning: TurnTuningOptions = {},
  selfPort?: number,
): Promise<ProviderTurnResult> {
  assertSafeLlmBaseUrl(baseUrl, selfPort);
  const timeoutMs = tuning.serviceTier === 'flex' ? 300_000 : 120_000;
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const temp = tuning.temperature !== undefined && tuning.temperature !== null ? tuning.temperature : undefined;
  const topP = tuning.topP !== undefined && tuning.topP !== null ? tuning.topP : undefined;
  const maxTokens = tuning.maxTokens !== undefined && tuning.maxTokens !== null ? tuning.maxTokens : undefined;
  const freqPen = tuning.frequencyPenalty !== undefined && tuning.frequencyPenalty !== null ? tuning.frequencyPenalty : undefined;
  const presPen = tuning.presencePenalty !== undefined && tuning.presencePenalty !== null ? tuning.presencePenalty : undefined;
  const effort = tuning.reasoningEffort && tuning.reasoningEffort !== 'default' ? tuning.reasoningEffort : undefined;
  const safetyThreshold = tuning.geminiSafetyThreshold && tuning.geminiSafetyThreshold !== 'default' ? tuning.geminiSafetyThreshold : undefined;

  if (provider === 'openai-compatible') {
    const endpoint = appendEndpointPath(baseUrl, '/chat/completions', '/chat/completions');
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages],
      ...(tuning.serviceTier === 'flex' ? { service_tier: 'flex' } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...(freqPen !== undefined ? { frequency_penalty: freqPen } : {}),
      ...(presPen !== undefined ? { presence_penalty: presPen } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(tools.length ? {
        tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: 'auto',
      } : {}),
    };
    assertSafeLlmBaseUrl(endpoint, selfPort);
    const res = await fetchProvider(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
    }
    const json = await res.json() as {
      choices?: Array<{ finish_reason?: string; message?: { role?: string; content?: string | Array<{ text?: string }>; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const choice = json.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error('API 응답에 메시지가 비어 있습니다.');
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content) ? msg.content.map(p => p?.text ?? '').join('') : '';
    const normalizedToolCalls = (msg.tool_calls ?? [])
      .filter(tc => Boolean(tc.function?.name))
      .map((tc, i) => {
        const rawArgs = tc.function?.arguments;
        return {
          id: tc.id || `call_${i}_${Date.now()}`,
          type: 'function' as const,
          function: {
            name: tc.function?.name ?? '',
            arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {}),
          },
        };
      });
    const toolCalls: ProviderToolCall[] = normalizedToolCalls.map(tc => {
      const parsed = safeJsonParse(tc.function.arguments);
      return {
        id: tc.id,
        name: tc.function.name,
        args: parsed.args,
        ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
      };
    });
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const totalTokens = json.usage?.total_tokens ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      finishReason: choice?.finish_reason,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: { role: 'assistant', content: text || null, ...(normalizedToolCalls.length ? { tool_calls: normalizedToolCalls } : {}) },
    };
  }

  if (provider === 'gemini') {
    const cleanModel = model.trim().replace(/^models\//i, '');
    const endpoint = appendEndpointPath(baseUrl, `/models/${encodeURIComponent(cleanModel)}:generateContent`);
    const rawThinkingBudget = effort === 'low' ? 1024 : effort === 'medium' ? 4096 : effort === 'high' ? 16384 : 0;
    const thinkingConfig = effort === 'none'
      ? { thinkingBudget: 0 }
      : effort && maxTokens !== undefined
        ? (maxTokens <= 1 ? undefined : { thinkingBudget: Math.min(rawThinkingBudget, maxTokens - 1) })
        : effort ? { thinkingBudget: rawThinkingBudget } : undefined;
    const generationConfig: Record<string, unknown> = {
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
    };
    const safetySettings = safetyThreshold
      ? [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: safetyThreshold },
        ]
      : undefined;
    const body: Record<string, unknown> = {
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: messages,
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      ...(safetySettings ? { safetySettings } : {}),
      ...(tools.length ? {
        tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: cleanGeminiSchema(t.parameters) })) }],
      } : {}),
    };
    assertSafeLlmBaseUrl(endpoint, selfPort);
    const res = await fetchProvider(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new ProviderHttpError(res.status, `Gemini API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
    }
    const json = await res.json() as {
      candidates?: Array<{ finishReason?: string; content?: { role?: string; parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const cand = json.candidates?.[0];
    const content = cand?.content;
    if (!content) {
      if (cand?.finishReason) throw new Error(`Gemini API가 응답을 중단했습니다 (사유: ${cand.finishReason}).`);
      throw new Error('Gemini API 응답에 후보 콘텐츠가 없습니다.');
    }
    const parts = content.parts ?? [];
    const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text!).join('\n');
    const toolCalls: ProviderToolCall[] = parts
      .filter(p => p.functionCall?.name)
      .map((p, i) => {
        const parsed = safeJsonParse(p.functionCall!.args);
        return {
          id: `gem_${i}_${Date.now()}`,
          name: p.functionCall!.name!,
          args: parsed.args,
          ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
        };
      });
    const inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
    const totalTokens = json.usageMetadata?.totalTokenCount ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      finishReason: cand?.finishReason,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: { role: 'model', parts },
    };
  }

  // anthropic
  const endpoint = appendEndpointPath(baseUrl, '/messages', '/messages');
  const resolvedMaxTokens = maxTokens ?? 8192;
  // Anthropic requires thinking.budget_tokens >= 1024 and max_tokens > budget_tokens (so max_tokens >= 1025).
  const useClaudeThinking = Boolean(effort && effort !== 'none' && resolvedMaxTokens > 1024);
  const body: Record<string, unknown> = {
    model,
    max_tokens: resolvedMaxTokens,
    system: systemPrompt,
    messages,
    ...(useClaudeThinking
      ? { thinking: { type: 'enabled', budget_tokens: Math.min(effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096, resolvedMaxTokens - 1) } }
      : { ...(temp !== undefined ? { temperature: temp } : {}), ...(topP !== undefined ? { top_p: topP } : {}) }),
    ...(tools.length ? {
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    } : {}),
  };
  assertSafeLlmBaseUrl(endpoint, selfPort);
  const res = await fetchProvider(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    },
    body: JSON.stringify(body),
    signal: timeoutSignal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderHttpError(res.status, `Anthropic API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
  }
  const json = await res.json() as {
    stop_reason?: string;
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = json.content ?? [];
  const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text!).join('\n');
  const toolCalls: ProviderToolCall[] = blocks
    .filter(b => b.type === 'tool_use' && b.name)
    .map((b, i) => {
      const parsed = safeJsonParse(b.input);
      return { id: b.id || `ant_${i}_${Date.now()}`, name: b.name!, args: parsed.args, ...(parsed.parseError ? { parseError: parsed.parseError } : {}) };
    });
  const inputTokens = json.usage?.input_tokens ?? 0;
  const outputTokens = json.usage?.output_tokens ?? 0;
  return {
    text,
    toolCalls,
    finishReason: json.stop_reason,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    rawAssistantMessage: { role: 'assistant', content: blocks },
  };
}

function extractTuning(profile: LlmProfile): TurnTuningOptions {
  return {
    serviceTier: profile.serviceTier,
    temperature: profile.temperature,
    topP: profile.topP,
    maxTokens: profile.maxTokens,
    frequencyPenalty: profile.frequencyPenalty,
    presencePenalty: profile.presencePenalty,
    reasoningEffort: profile.reasoningEffort,
    geminiSafetyThreshold: profile.geminiSafetyThreshold,
  };
}

function prependTopSystemPrompt(studio: Studio, body: string): string {
  const top = studio.store.settings.agentSystemPrompt?.trim();
  return top ? `${top}\n\n---\n\n${body}` : body;
}

/**
 * Assemble provider-native `systemPrompt` and `messages[]` preserving the active RisuAI preset's
 * native multi-message role (`system` / `user` / `assistant`) and placement (`beforeChat` / `afterChat`),
 * while normalizing adjacent same-role turns for Gemini and Anthropic API compatibility.
 */
function buildStructuredMessagesWithRisu(
  provider: LlmProviderKind,
  studio: Studio,
  baseSystemPrompt: string,
  conversation: Array<{ role: 'user' | 'assistant'; content: string }>,
  externalMcp = false,
): { systemPrompt: string; messages: unknown[]; afterChatMessages: RisuStructuredMessage[] } {
  const activeRisu = studio.store.getActiveRisuPreset(Boolean(studio.store.settings.allowMcpAgentCall || externalMcp));
  const risu = activeRisu ? renderRisuPresetMessages(activeRisu) : null;
  const before: RisuStructuredMessage[] = risu ? [...risu.beforeChat] : [];
  const afterChatMessages: RisuStructuredMessage[] = risu ? [...risu.afterChat] : [];

  // Pull leading system blocks into top systemPrompt for Gemini/Anthropic (and keep remaining exact roles)
  const leadingSystems: string[] = [];
  if (provider !== 'openai-compatible') {
    while (before.length > 0 && before[0]!.role === 'system') {
      leadingSystems.push(before.shift()!.content);
    }
  }
  const systemPrompt = leadingSystems.length
    ? `${leadingSystems.join('\n\n')}\n\n---\n\n${baseSystemPrompt}`
    : baseSystemPrompt;

  const combined: RisuStructuredMessage[] = [
    ...before,
    ...conversation.map(m => ({ role: m.role, content: m.content })),
  ];

  if (provider === 'openai-compatible') {
    return {
      systemPrompt,
      messages: combined.map(m => ({ role: m.role, content: m.content })),
      afterChatMessages,
    };
  }

  // Gemini & Anthropic require strictly user / assistant(model) roles in messages/contents
  const mapped: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of combined) {
    const role: 'user' | 'assistant' = item.role === 'assistant' ? 'assistant' : 'user';
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${item.content}`;
    } else {
      mapped.push({ role, content: item.content });
    }
  }
  if (mapped.length > 0 && mapped[0]!.role !== 'user') {
    mapped.unshift({ role: 'user', content: 'Continue.' });
  }

  if (provider === 'gemini') {
    return {
      systemPrompt,
      messages: mapped.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      afterChatMessages,
    };
  }
  return {
    systemPrompt,
    messages: mapped.map(m => ({ role: m.role, content: m.content })),
    afterChatMessages,
  };
}

/**
 * Attach RisuAI `afterChat` blocks to the end of EVERY outgoing turn WITHOUT mutating `messages[]`,
 * so post-history directives stay pinned at the tail (just like RisuAI) while incurring zero history duplication!
 */
function attachAfterChatForTurn(provider: LlmProviderKind, messages: unknown[], afterChatMessages: RisuStructuredMessage[]): unknown[] {
  if (!afterChatMessages.length) return messages;
  if (provider === 'openai-compatible') {
    return [...messages, ...afterChatMessages.map(m => ({ role: m.role, content: m.content }))];
  }
  const tailText = afterChatMessages.map(m => m.content).join('\n\n');
  if (provider === 'gemini') {
    const last = messages[messages.length - 1] as { role?: string; parts?: Array<Record<string, unknown>> } | undefined;
    if (last && last.role === 'user' && Array.isArray(last.parts)) {
      if (last.parts.some(p => 'functionResponse' in p)) return messages;
      return [...messages.slice(0, -1), { role: 'user', parts: [...last.parts, { text: tailText }] }];
    }
    return [...messages, { role: 'user', parts: [{ text: tailText }] }];
  }
  // anthropic
  const last = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
  if (last && last.role === 'user') {
    if (typeof last.content === 'string') {
      return [...messages.slice(0, -1), { role: 'user', content: `${last.content}\n\n${tailText}` }];
    }
    if (Array.isArray(last.content)) {
      return [...messages.slice(0, -1), { role: 'user', content: [...last.content, { type: 'text', text: tailText }] }];
    }
  }
  return [...messages, { role: 'user', content: tailText }];
}

function isAbnormalFinishReason(reason?: string): boolean {
  if (!reason) return false;
  return !['stop', 'end_turn', 'tool_calls', 'tool_use'].includes(reason.toLowerCase());
}

function buildCompactBriefForAgent(studio: Studio, project: Project) {
  const settings = studio.resolveProjectSettings(project);
  const style = studio.resolveProjectStyle(project);
  const brief = buildDesignBrief(project, settings, studio.store.list<GuideModule>('modules'), style ? { id: style.id, name: style.name } : null);
  return {
    systemPrompt: prependTopSystemPrompt(
      studio,
      `${brief.instructions}\n\n[Model Prompt Rules (${brief.targetModel})]\n- Mode: ${brief.promptPolicy.mode}\n- Tag rules: ${brief.promptPolicy.tagRules.join(' ')}\n- Natural language: ${JSON.stringify(brief.promptPolicy.naturalLanguage)}\n- Eyes: ${brief.promptPolicy.eyes.join(' ')}\n\nYou are running inside Nyoru Studio's fast built-in agent. The target character's complete brief is ALREADY provided in the user message — do NOT waste turns calling list_characters/get_design_brief unless the user asks about a different character. Call read_module only when requested or relevant, lookup_prompt_tags only for uncertain tags, and submit the full design in one apply_character_plan call. Reply concisely in Korean when done.`,
    ),
    compactBrief: {
      projectId: brief.projectId,
      name: brief.name,
      exportName: brief.exportName,
      sourceRevision: brief.sourceRevision,
      sourceFingerprint: brief.sourceFingerprint,
      targetModel: brief.targetModel,
      promptContextFingerprint: brief.promptContextFingerprint,
      appliedStylePreset: brief.appliedStylePreset,
      settingsSummary: {
        model: settings.model,
        width: settings.width,
        height: settings.height,
        background: settings.background,
        ...(settings.background === 'custom' ? { backgroundPrompt: settings.backgroundPrompt ?? '' } : {}),
        allowAnlas: settings.allowAnlas,
        allowAiStyleEdit: settings.allowAiStyleEdit,
      },
      sheet: brief.sheet,
      existingCharacterTags: brief.existingCharacterTags,
      existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
      existingNegativeTags: brief.existingNegativeTags,
      existingDesign: brief.existingDesign,
      requiredPresets: brief.requiredPresets,
      availableModules: brief.availableModules,
    },
  };
}

function buildChatSystemPrompt(studio: Studio, context: { folderId?: string | null; projectId?: string }) {
  const settings = studio.store.settings;
  const enabledModules = studio.listEnabledModules();
  const activeFolder = context.folderId ? studio.listFolders().find(f => f.id === context.folderId) : null;
  let activeProjectSummary = '없음';
  if (context.projectId) {
    try {
      const p = studio.project(context.projectId);
      activeProjectSummary = `${p.name} (projectId: ${p.id}, folderId: ${p.folderId ?? 'unfiled'})`;
    } catch { /* ignore */ }
  }
  const body = `You are Nyoru Studio's full-capability built-in AI Agent (like Codex/Antigravity). You can handle end-to-end A-to-Z requests across folders, characters, designs, presets, modules, styles, generation queue, and exports using the provided tools.

[Core Design Rules]
${DESIGN_WORKFLOW}

[Current Studio Context]
- Model: ${settings.model} (${settings.model.startsWith('v5') ? 'V5: tags + separate naturalLanguage' : 'V4.5: tags-only'})
- Background mode: ${settings.background}${settings.background === 'custom' ? ` (${settings.backgroundPrompt ?? ''})` : ''}
- Recommended size: ${settings.width}x${settings.height} · Allow Anlas: ${settings.allowAnlas}
- AI Style Edit Allowed: ${settings.allowAiStyleEdit}
- Currently open folder: ${activeFolder ? `${activeFolder.name} (folderId: ${activeFolder.id})` : '미분류 (unfiled)'}
- Currently selected character: ${activeProjectSummary}
- Enabled (ON) guide modules: ${enabledModules.length ? enabledModules.map(m => `${m.name} (${m.id}): ${m.description}`).join(' | ') : '없음'}

Always read get_design_brief before calling apply_character_plan for any character so sourceRevision/sourceFingerprint/promptContextFingerprint are fresh.
IMPORTANT TOKEN EFFICIENCY: When designing multiple characters, process ONE character at a time (get_design_brief -> apply_character_plan) — NEVER call get_design_brief for many characters in a row before saving plans, or context tokens will snowball! For bulk folder design, the user can also use the "폴더 일괄 설계" tab where each character runs in an isolated minimal-token context. Reply clearly and concisely in Korean.`;
  return prependTopSystemPrompt(studio, body);
}

function buildAgentTools(studio: Studio, allowQueueGeneration: boolean, mode: 'chat' | 'single' | 'folder' = 'single'): ToolDef[] {
  const empty = z.object({}).strict();
  const tools: ToolDef[] = [
    {
      name: 'apply_character_plan',
      description: '캐릭터 디자인(최초 설계 시 필수, 이미 design이 있으면 생략 가능)과 요청된 프리셋(부분 수정·커스텀 프리셋 추가·불필요한 프리셋 비활성화 가능)을 저장. 다른 의상·특수 장면 등 공통 외형과 충돌하는 프리셋은 presets[].detachCharacterDesign: true로 설정해 공통 캐릭터 디자인에서 분리 가능',
      parameters: inlineToolSchema(agentPlanSchema),
    },
    {
      name: 'lookup_prompt_tags',
      description: '불확실한 NAI/Danbooru 태그(1~30개)의 정확한 표기·뜻·별칭 조회',
      parameters: inlineToolSchema(tagLookupSchema),
    },
    {
      name: 'read_character',
      description: '캐릭터의 시트·외형 태그·프리셋 전체 조회',
      parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()),
    },
    {
      name: 'list_characters',
      description: '캐릭터 ID·이름·폴더·설계 상태 요약 목록 조회 (folderId 생략 시 전체, 미분류는 unfiled)',
      parameters: inlineToolSchema(folderListSchema.extend({ folderId: mcpFolderId.optional() })),
    },
  ];
  if (mode === 'chat') {
    tools.unshift(
      { name: 'list_folders', description: '폴더 목록과 캐릭터 수 조회', parameters: inlineToolSchema(empty) },
      { name: 'create_folder', description: '새 폴더 만들기', parameters: inlineToolSchema(folderSchema) },
      { name: 'move_characters', description: '지정한 캐릭터들을 폴더(또는 unfiled)로 이동', parameters: inlineToolSchema(moveProjectsSchema.extend({ folderId: mcpFolderId })) },
      { name: 'create_character', description: '새 캐릭터 생성 (이름·시트·폴더 지정 가능)', parameters: inlineToolSchema(projectCreateSchema.extend({ folderId: mcpFolderId.optional() })) },
      { name: 'get_design_brief', description: '특정 캐릭터의 시트·모델 규칙·지문·활성 프리셋·ON 모듈 목록 조회 (apply_character_plan 전 필수)', parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()) },
      { name: 'delete_presets', description: '캐릭터의 불필요한 프리셋 삭제 (all: true로 전체 삭제 또는 presetIds 배열로 선택 삭제)', parameters: inlineToolSchema(z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict()) },
      { name: 'set_preset_seed', description: '사용자가 요청한 경우 특정 프리셋 시드 고정/해제', parameters: inlineToolSchema(setPresetSeedSchema) },
      { name: 'get_generation_settings', description: '현재 스튜디오 생성 설정·화풍·모델 확인', parameters: inlineToolSchema(empty) },
      { name: 'get_queue_status', description: '생성 대기열·계정 잔량 상태 조회', parameters: inlineToolSchema(empty) },
      { name: 'export_assets', description: '완성된 에셋 WebP ZIP 내보내기 (projectIds, presetKeys 예: ["eating","drinking"], presetIds, assetIds로 특정 프리셋만 필터링 가능)', parameters: inlineToolSchema(exportSchema) },
    );
  }
  if (studio.listEnabledModules().length > 0) {
    tools.unshift(
      {
        name: 'read_module',
        description: 'ON 가이드 모듈 1개의 본문 읽기 (OFF 모듈은 차단됨)',
        parameters: inlineToolSchema(readModuleSchema),
      },
      ...(mode === 'chat' ? [{
        name: 'list_modules',
        description: '현재 ON(활성) 상태인 가이드 모듈 목록 조회',
        parameters: inlineToolSchema(empty),
      }] : []),
    );
  }
  if (studio.store.settings.allowAiStyleEdit) {
    tools.push({
      name: 'update_style_prompts',
      description: '사용자가 화풍/퀄리티 수정을 허용했으므로 요청 시 공통 화풍·퀄리티 수정 및 프리셋 저장',
      parameters: inlineToolSchema(updateStylePromptsSchema),
    });
  }
  if (allowQueueGeneration) {
    tools.push({
      name: 'queue_generation',
      description: '사용자가 자동 생성 예약을 허용한 경우 빈 프리셋 생성 예약',
      parameters: inlineToolSchema(batchSchema),
    });
    if (mode === 'chat') {
      tools.push(
        { name: 'pause_generation', description: '생성 대기열 일시정지', parameters: inlineToolSchema(empty) },
        { name: 'resume_generation', description: '생성 대기열 재개', parameters: inlineToolSchema(empty) },
      );
    }
  }
  return tools;
}

async function executeAgentTool(studio: Studio, tool: string, args: Record<string, unknown>, allowQueueGeneration: boolean, allowedTools?: ReadonlySet<string>): Promise<{ ok: boolean; body: unknown }> {
  try {
    if (allowedTools && !allowedTools.has(tool)) {
      if (tool === 'queue_generation' && !allowQueueGeneration) {
        throw new StudioError('사용자가 자동 생성 예약을 허용하지 않았습니다.', 403);
      }
      if ((tool === 'pause_generation' || tool === 'resume_generation') && !allowQueueGeneration) {
        throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
      }
      throw new StudioError(`내장 에이전트에서 허용되지 않는 도구입니다: ${tool}`, 403);
    }
    switch (tool) {
      case 'list_folders':
        return { ok: true, body: studio.listFolders() };
      case 'create_folder':
        return { ok: true, body: studio.createFolder(args) };
      case 'move_characters': {
        const parsed = moveProjectsSchema.extend({ folderId: mcpFolderId }).parse(args);
        return { ok: true, body: studio.moveProjects(parsed) };
      }
      case 'create_character': {
        const spec = projectCreateSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        validateAgentTags(spec.characterTags ?? '');
        validateAgentTags(spec.negativeTags ?? '');
        validateAgentTags(spec.characterNaturalLanguage ?? '');
        return { ok: true, body: studio.createProject(spec) };
      }
      case 'get_design_brief': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const proj = studio.project(projectId);
        const settings = studio.resolveProjectSettings(proj);
        const st = studio.resolveProjectStyle(proj);
        const brief = buildDesignBrief(proj, settings, studio.store.list<GuideModule>('modules'), st ? { id: st.id, name: st.name } : null);
        return {
          ok: true,
          body: {
            projectId: brief.projectId,
            name: brief.name,
            exportName: brief.exportName,
            sourceRevision: brief.sourceRevision,
            sourceFingerprint: brief.sourceFingerprint,
            targetModel: brief.targetModel,
            promptContextFingerprint: brief.promptContextFingerprint,
            appliedStylePreset: brief.appliedStylePreset,
            background: settings.background,
            width: settings.width,
            height: settings.height,
            allowAnlas: settings.allowAnlas,
            sheet: brief.sheet,
            existingCharacterTags: brief.existingCharacterTags,
            existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
            existingNegativeTags: brief.existingNegativeTags,
            existingDesign: brief.existingDesign,
            requiredPresets: brief.requiredPresets,
            availableModules: brief.availableModules,
          },
        };
      }
      case 'delete_presets': {
        const parsed = z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict().parse(args);
        return { ok: true, body: studio.deletePresets(parsed.projectId, { all: parsed.all, presetIds: parsed.presetIds }) };
      }
      case 'set_preset_seed':
        return { ok: true, body: studio.setPresetSeed(args) };
      case 'list_modules':
        return { ok: true, body: { modules: studio.listEnabledModules() } };
      case 'read_module':
        return { ok: true, body: studio.readEnabledModule(args) };
      case 'lookup_prompt_tags':
        return { ok: true, body: await lookupPromptTags(tagLookupSchema.parse(args), fetch, studio.tagLookupOptions()) };
      case 'apply_character_plan': {
        const plan = agentPlanSchema.parse(args);
        const saved = studio.saveAgentPlan(plan);
        const settings = studio.resolveProjectSettings(saved);
        return {
          ok: true,
          body: {
            ok: true,
            projectId: saved.id,
            revision: saved.revision,
            sourceRevision: saved.revision,
            sourceFingerprint: designSourceFingerprint(saved),
            promptContextFingerprint: promptContextFingerprint(settings),
            presetCount: saved.presets.length,
            promptReview: inspectPromptPlan(plan, settings),
          },
        };
      }
      case 'read_character': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const p = studio.project(projectId);
        return { ok: true, body: { id: p.id, name: p.name, folderId: p.folderId ?? null, sheet: p.sheet, characterTags: p.characterTags, characterNaturalLanguage: p.characterNaturalLanguage, negativeTags: p.negativeTags, design: p.design, presets: p.presets.map(s => ({ id: s.id, key: s.key, label: s.label, enabled: s.enabled, detachCharacterDesign: Boolean(s.detachCharacterDesign), hasImage: !!s.resultAssetId, resultAssetId: s.resultAssetId ?? null, framing: s.framing ?? '', background: s.background ?? '', prompt: s.prompt })) } };
      }
      case 'list_characters': {
        const input = folderListSchema.extend({ folderId: mcpFolderId.optional() }).parse(args ?? {});
        const matching = studio.store.list<Project>('projects').filter(p => input.folderId === undefined || (p.folderId ?? null) === input.folderId);
        const offset = input.offset ?? 0;
        const sliced = matching.slice(offset, input.limit === undefined ? undefined : offset + input.limit);
        return { ok: true, body: sliced.map(p => ({ id: p.id, name: p.name, folderId: p.folderId ?? null, presetCount: p.presets.length, imageCount: p.presets.filter(s => s.resultAssetId).length })) };
      }
      case 'get_generation_settings':
        return { ok: true, body: studio.store.settings };
      case 'get_queue_status':
        return { ok: true, body: { paused: studio.store.paused, jobs: studio.store.list<Job>('jobs').slice(-30).map(j => ({ id: j.id, projectName: j.projectName, presetLabel: j.presetLabel, status: j.status, error: j.error })) } };
      case 'update_style_prompts':
        return { ok: true, body: studio.updateStylePromptsByAgent(args) };
      case 'queue_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 예약을 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.enqueueAgent(batchSchema.parse(args)) };
      case 'pause_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.pause() };
      case 'resume_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.resume() };
      case 'export_assets':
        return { ok: true, body: await studio.export(exportSchema.parse(args)) };
      default:
        throw new StudioError(`내장 에이전트에서 허용되지 않는 도구입니다: ${tool}`, 403);
    }
  } catch (error) {
    return { ok: false, body: { error: error instanceof Error ? error.message : '도구 실행 실패' } };
  }
}

export class LlmAgentManager {
  private readonly runs = new Map<string, { state: LlmRunState; abort: AbortController }>();
  private readonly deletedRunIds = new Set<string>();
  private readonly retryDelaysMs: readonly number[];
  private readonly sleepDetectGapMs: number;
  private readonly selfPort?: number;

  constructor(options: { retryDelaysMs?: readonly number[]; sleepDetectGapMs?: number; selfPort?: number } = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleepDetectGapMs = options.sleepDetectGapMs ?? 15_000;
    this.selfPort = options.selfPort;
  }

  private pruneMemoryRuns(keepId?: string) {
    while (this.runs.size > 30) {
      let removed = false;
      for (const [runId, entry] of this.runs.entries()) {
        if (runId === keepId || entry.state.status === 'running') continue;
        this.runs.delete(runId);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  private updateResumable(state: LlmRunState) {
    state.completedProjects = state.completedProjectIds.length;
    state.failedProjects = state.failedProjectIds.length;
    state.resumable = state.status !== 'running' && state.targetProjectIds.some(pid => !state.completedProjectIds.includes(pid));
  }

  private persist(studio: Studio, state: LlmRunState) {
    if (this.deletedRunIds.has(state.id)) return;
    if (this.runs.has(state.id) && this.runs.get(state.id)?.state !== state) return;
    this.updateResumable(state);
    try { studio.store.saveLlmRun(state); } catch { /* ignore if store already closed during test teardown */ }
  }

  listRuns(studio: Studio): LlmRunState[] {
    const persisted = studio.store.listLlmRuns(20);
    const merged = new Map<string, LlmRunState>();
    for (const run of persisted) merged.set(run.id, run);
    for (const entry of this.runs.values()) merged.set(entry.state.id, entry.state);
    return [...merged.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20);
  }

  getRun(studio: Studio, runId: string): LlmRunState {
    const active = this.runs.get(runId);
    if (active) return active.state;
    const saved = studio.store.getLlmRun(runId);
    if (!saved) throw new StudioError('실행 기록을 찾을 수 없습니다.', 404);
    return saved;
  }

  cancelRun(studio: Studio, runId: string): LlmRunState {
    const entry = this.runs.get(runId);
    if (!entry) {
      const saved = studio.store.getLlmRun(runId);
      if (!saved) throw new StudioError('실행 기록을 찾을 수 없습니다.', 404);
      return saved;
    }
    entry.abort.abort();
    if (entry.state.status === 'running') {
      entry.state.status = 'cancelled';
      entry.state.completedAt = now();
      this.pushStep(entry.state, {
        kind: 'info',
        summary: entry.state.mode === 'chat'
          ? '사용자가 작업을 중단했어요. 아래 입력창에서 이어서 지시하거나 이 대화를 삭제할 수 있어요.'
          : '사용자가 작업을 중단했어요. 남은 캐릭터는 ‘이어서 진행’으로 재개하거나 기록을 삭제할 수 있어요.',
      });
      this.persist(studio, entry.state);
    }
    return entry.state;
  }

  deleteRun(studio: Studio, runId: string) {
    this.deletedRunIds.add(runId);
    if (this.deletedRunIds.size > 200) {
      const oldest = this.deletedRunIds.values().next().value;
      if (oldest) this.deletedRunIds.delete(oldest);
    }
    const entry = this.runs.get(runId);
    if (entry) {
      entry.abort.abort();
      this.runs.delete(runId);
    }
    studio.store.deleteLlmRun(runId);
  }

  clearRuns(studio: Studio) {
    const runningIds: string[] = [];
    const removedIds = new Set<string>();
    for (const [idKey, entry] of this.runs.entries()) {
      if (entry.state.status === 'running') runningIds.push(idKey);
      else { removedIds.add(idKey); this.runs.delete(idKey); }
    }
    const keep = new Set(runningIds);
    for (const saved of studio.store.listLlmRuns(1000)) {
      if (!keep.has(saved.id)) removedIds.add(saved.id);
    }
    for (const removedId of removedIds) {
      this.deletedRunIds.add(removedId);
      if (this.deletedRunIds.size > 200) {
        const oldest = this.deletedRunIds.values().next().value;
        if (oldest) this.deletedRunIds.delete(oldest);
      }
    }
    studio.store.clearLlmRuns(runningIds);
    return { ok: true as const, keptRunning: runningIds.length };
  }

  resetForReplace(studio: Studio) {
    for (const [runId, entry] of this.runs.entries()) {
      this.deletedRunIds.add(runId);
      entry.abort.abort();
      this.runs.delete(runId);
    }
    for (const saved of studio.store.listLlmRuns(100)) {
      this.deletedRunIds.add(saved.id);
    }
    while (this.deletedRunIds.size > 200) {
      const oldest = this.deletedRunIds.values().next().value;
      if (!oldest) break;
      this.deletedRunIds.delete(oldest);
    }
    studio.store.clearLlmRuns([]);
  }

  async testProfile(studio: Studio, profileId: string) {
    const profile = studio.store.getLlmProfile(profileId);
    if (!profile) throw new StudioError('AI API 프로필을 찾을 수 없습니다.', 404);
    assertSafeLlmBaseUrl(profile.baseUrl, this.selfPort);
    const apiKey = studio.store.llmApiKey(profileId);
    const initMessages = profile.provider === 'gemini'
      ? [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }]
      : [{ role: 'user', content: 'Reply with OK.' }];
    try {
      const result = await callProviderTurn(
        profile.provider, profile.baseUrl, profile.model, apiKey,
        'You are a connectivity test. Reply briefly with OK.',
        initMessages, [], AbortSignal.timeout(25_000),
        extractTuning(profile),
        this.selfPort,
      );
      return { ok: true as const, reply: result.text.trim() || 'OK', usage: result.usage };
    } catch (error) {
      if (error instanceof StudioError) throw error;
      const rawMsg = error instanceof Error ? error.message : '연결 테스트에 실패했습니다.';
      throw new Error(sanitizeMessage(rawMsg, apiKey));
    }
  }

  startRun(studio: Studio, rawInput: unknown, internalOptions: { externalMcp?: boolean } = {}): LlmRunState {
    const input = llmRunStartSchema.parse(rawInput);
    const profiles = studio.store.listLlmProfiles();
    const baseProfile: LlmProfile | undefined = input.profileId
      ? profiles.find(p => p.id === input.profileId)
      : (profiles.find(p => p.isDefault) ?? profiles[0]);
    if (!baseProfile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    assertSafeLlmBaseUrl(baseProfile.baseUrl, this.selfPort);
    const profile: LlmProfile = {
      ...baseProfile,
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.topP !== undefined ? { topP: input.topP } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.frequencyPenalty !== undefined ? { frequencyPenalty: input.frequencyPenalty } : {}),
      ...(input.presencePenalty !== undefined ? { presencePenalty: input.presencePenalty } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.geminiSafetyThreshold !== undefined ? { geminiSafetyThreshold: input.geminiSafetyThreshold } : {}),
    };
    const apiKey = studio.store.llmApiKey(profile.id);

    const runId = id();
    const abort = new AbortController();

    if (input.mode === 'chat') {
      const ts = now();
      const title = input.instruction.replace(/\s+/g, ' ').slice(0, 36);
      const state: LlmRunState = {
        id: runId,
        mode: 'chat',
        title,
        profileId: profile.id,
        profileName: profile.name,
        model: profile.model,
        status: 'running',
        startedAt: ts,
        instruction: input.instruction,
        folderId: input.folderId ?? null,
        projectId: input.projectId,
        allowQueueGeneration: input.allowQueueGeneration === true,
        concurrency: 1,
        targetProjectIds: [],
        completedProjectIds: [],
        failedProjectIds: [],
        resumable: false,
        totalProjects: 0,
        completedProjects: 0,
        failedProjects: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        externalMcp: internalOptions.externalMcp === true,
        messages: [{ role: 'user', content: input.instruction, at: ts }],
        steps: [{ at: ts, kind: 'info', summary: `${profile.name} (${profile.model})로 자유 에이전트 대화를 시작했어요.` }],
        reply: '',
      };
      this.runs.set(runId, { state, abort });
      this.pruneMemoryRuns(runId);
      this.persist(studio, state);
      void this.executeChatTurn(studio, profile, apiKey, state, abort.signal);
      return state;
    }

    const targetIds = input.mode === 'single'
      ? (input.projectId ? [input.projectId] : [])
      : (input.projectIds ?? []);
    if (!targetIds.length) throw new StudioError('작업할 캐릭터를 1명 이상 선택해 주세요.');
    const uniqueIds = [...new Set(targetIds)];
    const targets = uniqueIds.map(pid => studio.project(pid));

    const concurrency = input.mode === 'folder' ? Math.min(input.concurrency ?? 2, 4) : 1;
    const state: LlmRunState = {
      id: runId,
      mode: input.mode,
      title: targets.length === 1 ? targets[0]!.name : `${targets[0]!.name} 외 ${targets.length - 1}명`,
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      startedAt: now(),
      instruction: input.instruction,
      folderId: input.folderId !== undefined ? input.folderId : (targets[0]?.folderId ?? null),
      projectId: input.mode === 'single' ? targets[0]?.id : input.projectId,
      allowQueueGeneration: input.allowQueueGeneration === true,
      concurrency,
      targetProjectIds: uniqueIds,
      completedProjectIds: [],
      failedProjectIds: [],
      resumable: false,
      totalProjects: targets.length,
      completedProjects: 0,
      failedProjects: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      externalMcp: internalOptions.externalMcp === true,
      steps: [{ at: now(), kind: 'info', summary: `${profile.name} (${profile.model})로 ${targets.length}명 작업을 시작했어요.` }],
      reply: '',
    };
    this.runs.set(runId, { state, abort });
    this.persist(studio, state);
    this.pruneMemoryRuns(runId);

    void this.executeRun(studio, profile, apiKey, targets, state, abort.signal);
    return state;
  }

  sendMessage(studio: Studio, runId: string, rawInput: unknown): LlmRunState {
    const input = llmRunMessageSchema.parse(rawInput);
    const existing = this.getRun(studio, runId);
    if (existing.mode !== 'chat') throw new StudioError('자유 대화(chat) 실행에만 후속 메시지를 보낼 수 있어요.', 400);
    if (existing.status === 'running') throw new StudioError('이미 응답을 생성 중입니다. 완료되거나 중단한 뒤 이어서 보내 주세요.', 409);

    const profiles = studio.store.listLlmProfiles();
    const baseProfile = (input.profileId ? profiles.find(p => p.id === input.profileId) : undefined)
      ?? profiles.find(p => p.id === existing.profileId)
      ?? profiles.find(p => p.isDefault)
      ?? profiles[0];
    if (!baseProfile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    assertSafeLlmBaseUrl(baseProfile.baseUrl, this.selfPort);
    const profile: LlmProfile = {
      ...baseProfile,
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.topP !== undefined ? { topP: input.topP } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.frequencyPenalty !== undefined ? { frequencyPenalty: input.frequencyPenalty } : {}),
      ...(input.presencePenalty !== undefined ? { presencePenalty: input.presencePenalty } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.geminiSafetyThreshold !== undefined ? { geminiSafetyThreshold: input.geminiSafetyThreshold } : {}),
    };
    const apiKey = studio.store.llmApiKey(profile.id);

    const ts = now();
    const prevMessages = existing.messages?.length
      ? [...existing.messages]
      : [
          { role: 'user' as const, content: existing.instruction, at: existing.startedAt },
          ...(existing.reply ? [{ role: 'assistant' as const, content: existing.reply, at: existing.completedAt ?? ts }] : []),
        ];
    prevMessages.push({ role: 'user', content: input.message, at: ts });

    const abort = new AbortController();
    const state: LlmRunState = {
      ...existing,
      steps: [...(existing.steps ?? [])],
      usage: { ...existing.usage },
      completedProjectIds: [...(existing.completedProjectIds ?? [])],
      mode: 'chat',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      completedAt: undefined,
      error: undefined,
      instruction: input.message,
      allowQueueGeneration: input.allowQueueGeneration ?? existing.allowQueueGeneration,
      messages: prevMessages,
      resumable: false,
    };
    this.pushStep(state, { kind: 'info', summary: `후속 지시 전송 (${profile.name} · ${profile.model})` });
    this.runs.set(runId, { state, abort });
    this.pruneMemoryRuns(runId);
    this.persist(studio, state);

    void this.executeChatTurn(studio, profile, apiKey, state, abort.signal);
    return state;
  }

  private async executeChatTurn(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    state: LlmRunState,
    signal: AbortSignal,
  ) {
    try {
      const baseSystemPrompt = buildChatSystemPrompt(studio, { folderId: state.folderId, projectId: state.projectId });
      const tools = buildAgentTools(studio, state.allowQueueGeneration, 'chat');
      const allowedTools = new Set(tools.map(t => t.name));
      const history = state.messages ?? [{ role: 'user' as const, content: state.instruction, at: state.startedAt }];
      const { systemPrompt, messages, afterChatMessages } = buildStructuredMessagesWithRisu(
        profile.provider,
        studio,
        baseSystemPrompt,
        history.map(m => ({ role: m.role, content: m.content })),
        state.externalMcp === true,
      );

      let finalReply = '';
      let lastTurnText = '';
      let lastFinishReason: string | undefined;
      let nudgedAfterEmpty = false;
      let executedAnyTool = false;
      const maxTurns = Math.min(30, Math.max(1, Math.trunc(profile.maxTurns || 8)));

      for (let turn = 0; ; turn++) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        if (turn >= maxTurns) {
          throw new StudioError(`최대 도구 호출 턴 수(${maxTurns}회)에 도달해 대화를 마쳤어요. 요청을 나누거나 LLM 설정의 최대 턴 수를 늘려 주세요.`, 400);
        }
        const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
        const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, undefined, systemPrompt, turnMessages, tools, state, signal);
        lastFinishReason = res.finishReason;
        state.usage.inputTokens += res.usage.inputTokens;
        state.usage.outputTokens += res.usage.outputTokens;
        state.usage.totalTokens += res.usage.totalTokens;
        messages.push(res.rawAssistantMessage);

        lastTurnText = res.text.trim();
        if (lastTurnText) finalReply = lastTurnText;
        if (!res.toolCalls.length) {
          if (isAbnormalFinishReason(res.finishReason)) {
            this.pushStep(state, { kind: 'error', summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
            break;
          }
          // If model stopped with empty text right after a tool call, nudge once (~15 tokens) so it completes the task instead of stopping silently
          if (!res.text.trim() && executedAnyTool && !nudgedAfterEmpty) {
            nudgedAfterEmpty = true;
            this.pushStep(state, { kind: 'info', summary: '도구 조회 후 빈 응답이 와서 1회 자동 이어서 진행해요…' });
            const nudge = '도구 결과를 확인했습니다. 요청받은 다음 단계(예: apply_character_plan 저장 또는 결과 답변)를 이어서 진행해 주세요.';
            if (profile.provider === 'gemini') {
              const lastMsg = messages[messages.length - 1] as { role?: string; parts?: unknown } | undefined;
              const emptyGeminiModel = lastMsg?.role === 'model' && Array.isArray(lastMsg.parts) && lastMsg.parts.length === 0;
              if (emptyGeminiModel) {
                messages.pop();
                const prevUser = messages[messages.length - 1] as { role?: string; parts?: unknown } | undefined;
                if (prevUser?.role === 'user' && Array.isArray(prevUser.parts)) {
                  messages[messages.length - 1] = { role: 'user', parts: [...prevUser.parts, { text: nudge }] };
                } else {
                  messages.push({ role: 'user', parts: [{ text: nudge }] });
                }
              } else {
                messages.push({ role: 'user', parts: [{ text: nudge }] });
              }
            } else if (profile.provider === 'anthropic') {
              const lastMsg = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
              const emptyAnthropicAssistant = lastMsg?.role === 'assistant' && Array.isArray(lastMsg.content) && lastMsg.content.length === 0;
              if (emptyAnthropicAssistant) {
                messages.pop();
                const prevUser = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
                if (prevUser?.role === 'user' && Array.isArray(prevUser.content)) {
                  messages[messages.length - 1] = { role: 'user', content: [...prevUser.content, { type: 'text', text: nudge }] };
                } else if (prevUser?.role === 'user' && typeof prevUser.content === 'string') {
                  messages[messages.length - 1] = { role: 'user', content: `${prevUser.content}\n\n${nudge}` };
                } else {
                  messages.push({ role: 'user', content: nudge });
                }
              } else {
                messages.push({ role: 'user', content: nudge });
              }
            } else {
              messages.push({ role: 'user', content: nudge });
            }
            continue;
          }
          break;
        }
        executedAnyTool = true;

        const geminiResponses: unknown[] = [];
        const anthropicResponses: unknown[] = [];
        for (const tc of res.toolCalls) {
          if (signal.aborted) throw new Error('작업이 중단되었습니다.');
          this.pushStep(state, { kind: 'tool_call', tool: tc.name, summary: `${tc.name} 호출` });
          this.persist(studio, state);
          const result = tc.parseError
            ? { ok: false, body: { error: tc.parseError } }
            : await executeAgentTool(studio, tc.name, tc.args, state.allowQueueGeneration, allowedTools);
          const resultJson = JSON.stringify(result.body);
          this.pushStep(state, {
            kind: result.ok ? 'tool_result' : 'error',
            tool: tc.name,
            summary: result.ok ? `${tc.name} 완료` : `${tc.name} 오류: ${String((result.body as { error?: string }).error ?? '')}`,
          });
          this.persist(studio, state);
          if (profile.provider === 'openai-compatible') {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: resultJson });
          } else if (profile.provider === 'gemini') {
            geminiResponses.push({ functionResponse: { name: tc.name, response: result.ok ? { result: result.body } : result.body } });
          } else {
            anthropicResponses.push({ type: 'tool_result', tool_use_id: tc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
          }
        }
        if (profile.provider === 'gemini') messages.push({ role: 'user', parts: geminiResponses });
        if (profile.provider === 'anthropic') messages.push({ role: 'user', content: anthropicResponses });
      }

      if (signal.aborted) {
        state.status = 'cancelled';
      } else {
        const abnormal = isAbnormalFinishReason(lastFinishReason);
        const stopMessage = `모델이 응답을 중단했습니다 (사유: ${lastFinishReason}).`;
        const replyText = abnormal
          ? (lastTurnText || stopMessage)
          : (finalReply || '모델이 추가 텍스트 응답 없이 종료했습니다.');
        state.reply = replyText;
        state.messages = [...(state.messages ?? []), { role: 'assistant', content: replyText, at: now() }];
        state.status = abnormal ? 'failed' : 'completed';
        if (state.status === 'failed') state.error = stopMessage;
        this.pushStep(state, { kind: state.status === 'failed' ? 'error' : 'assistant', summary: replyText.slice(0, 140) });
      }
    } catch (error) {
      if (signal.aborted) {
        state.status = 'cancelled';
      } else {
        state.status = 'failed';
        state.error = sanitizeMessage(error instanceof Error ? error.message : '에이전트 실행 실패', apiKey);
        this.pushStep(state, { kind: 'error', summary: state.error });
      }
    } finally {
      state.completedAt = now();
      this.persist(studio, state);
    }
  }

  resumeRun(studio: Studio, runId: string): LlmRunState {
    const existing = this.getRun(studio, runId);
    if (existing.status === 'running') return existing;

    const completedIds = existing.completedProjectIds ?? [];
    const remainingIds = (existing.targetProjectIds ?? []).filter(pid => !completedIds.includes(pid));
    const remainingTargets: Project[] = [];
    const deletedIds = new Set<string>();
    for (const pid of remainingIds) {
      try { remainingTargets.push(studio.project(pid)); } catch { deletedIds.add(pid); }
    }
    const prunedTargetIds = (existing.targetProjectIds ?? []).filter(pid => !deletedIds.has(pid));
    const prunedFailedIds = (existing.failedProjectIds ?? []).filter(pid => !deletedIds.has(pid));

    if (!remainingTargets.length) {
      if (deletedIds.size > 0 || existing.resumable) {
        const nextStatus: LlmRunState['status'] = completedIds.length > 0 ? 'completed' : 'cancelled';
        const cleaned: LlmRunState = {
          ...existing,
          status: nextStatus,
          completedAt: existing.completedAt ?? now(),
          error: undefined,
          targetProjectIds: prunedTargetIds,
          failedProjectIds: prunedFailedIds,
          totalProjects: prunedTargetIds.length,
          resumable: false,
        };
        const activeEntry = this.runs.get(runId);
        if (activeEntry) activeEntry.state = cleaned;
        this.persist(studio, cleaned);
      }
      throw new StudioError(
        completedIds.length === 0 && deletedIds.size > 0
          ? '남은 대상 캐릭터가 모두 삭제되어 이어서 진행할 수 없어요.'
          : '이미 모든 캐릭터 작업이 완료되었어요.',
      );
    }

    const profiles = studio.store.listLlmProfiles();
    const profile = profiles.find(p => p.id === existing.profileId) ?? profiles.find(p => p.isDefault) ?? profiles[0];
    if (!profile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    assertSafeLlmBaseUrl(profile.baseUrl, this.selfPort);
    const apiKey = studio.store.llmApiKey(profile.id);

    const abort = new AbortController();
    const state: LlmRunState = {
      ...existing,
      steps: [...(existing.steps ?? [])],
      usage: { ...existing.usage },
      completedProjectIds: [...(existing.completedProjectIds ?? [])],
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      completedAt: undefined,
      error: undefined,
      targetProjectIds: prunedTargetIds,
      totalProjects: prunedTargetIds.length,
      failedProjectIds: prunedFailedIds.filter(pid => !remainingIds.includes(pid)),
      resumable: false,
    };
    this.pushStep(state, { kind: 'info', summary: `남은 ${remainingTargets.length}명 캐릭터부터 이어서 진행해요.` });
    this.runs.set(runId, { state, abort });
    this.pruneMemoryRuns(runId);
    this.persist(studio, state);

    void this.executeRun(studio, profile, apiKey, remainingTargets, state, abort.signal);
    return state;
  }

  async waitForRun(studio: Studio, runId: string, timeoutMs = 110_000): Promise<LlmRunState> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = this.getRun(studio, runId);
      if (current.status !== 'running') return current;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return this.getRun(studio, runId);
  }

  private pushStep(state: LlmRunState, step: Omit<LlmRunStep, 'at'>) {
    state.steps.push({ at: now(), ...step });
    if (state.steps.length > 300) state.steps.splice(0, state.steps.length - 300);
  }

  private async callTurnWithSleepRetry(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    project: { id: string; name: string } | undefined,
    systemPrompt: string,
    messages: unknown[],
    tools: ToolDef[],
    state: LlmRunState,
    signal: AbortSignal,
  ): Promise<ProviderTurnResult> {
    let retryIndex = 0;
    let sleepRecoveries = 0;
    const maxSleepRecoveries = 4;

    while (true) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      // Real OS sleep detector: a 1s heartbeat only jumps by >= sleepDetectGapMs when the OS actually suspended timers (sleep/lid close),
      // NEVER during a normal slow 20~60s LLM API response.
      let sleptDuringRequest = false;
      let lastTick = Date.now();
      const heartbeat = setInterval(() => {
        const current = Date.now();
        if (current - lastTick >= this.sleepDetectGapMs) sleptDuringRequest = true;
        lastTick = current;
      }, 1000);
      heartbeat.unref?.();
      try {
        return await callProviderTurn(
          profile.provider, profile.baseUrl, profile.model, apiKey, systemPrompt, messages, tools, signal,
          extractTuning(profile),
          this.selfPort,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (Date.now() - lastTick >= this.sleepDetectGapMs) sleptDuringRequest = true;
        // Non-retryable client errors (e.g. 400 Bad Request, 401 Invalid Key, 403, 404, 422) MUST fail immediately with the real error!
        if (!isRetryableProviderError(error, signal)) throw error;

        const reason = sanitizeMessage(error instanceof Error ? error.message : '연결 끊김', apiKey);
        let delayMs: number;
        if (sleptDuringRequest && sleepRecoveries < maxSleepRecoveries) {
          sleepRecoveries++;
          delayMs = this.retryDelaysMs[0] ?? 3000;
          this.pushStep(state, {
            kind: 'info',
            ...(project ? { projectId: project.id, projectName: project.name } : {}),
            summary: `절전 모드 복귀가 감지되었어요. 네트워크 복구를 기다린 뒤 이어서 진행해요 (${Math.max(1, Math.round(delayMs / 1000))}초 후 재시도)…`,
          });
          this.persist(studio, state);
          await sleepAbortable(delayMs, signal);
          continue;
        }

        if (retryIndex >= this.retryDelaysMs.length) throw error;
        delayMs = this.retryDelaysMs[retryIndex]!;
        retryIndex++;
        this.pushStep(state, {
          kind: 'info',
          ...(project ? { projectId: project.id, projectName: project.name } : {}),
          summary: `일시 오류·연결 복구 중 (${retryIndex}/${this.retryDelaysMs.length} · ${Math.max(1, Math.round(delayMs / 1000))}초 후 재시도): ${reason.slice(0, 140)}`,
        });
        this.persist(studio, state);
        await sleepAbortable(delayMs, signal);
      } finally {
        clearInterval(heartbeat);
      }
    }
  }

  private async runForProject(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    project: Project,
    instruction: string,
    allowQueueGeneration: boolean,
    state: LlmRunState,
    signal: AbortSignal,
  ): Promise<string> {
    const freshProject = studio.project(project.id);
    const { systemPrompt: baseSystemPrompt, compactBrief } = buildCompactBriefForAgent(studio, freshProject);
    const tools = buildAgentTools(studio, allowQueueGeneration);
    const allowedTools = new Set(tools.map(t => t.name));
    const userText = `사용자 지시:\n${instruction}\n\n대상 캐릭터 작업 브리프(JSON):\n${JSON.stringify(compactBrief)}`;
    const { systemPrompt, messages, afterChatMessages } = buildStructuredMessagesWithRisu(
      profile.provider,
      studio,
      baseSystemPrompt,
      [{ role: 'user', content: userText }],
      state.externalMcp === true,
    );

    let finalReply = '';
    let planSaved = false;
    const maxTurns = Math.min(30, Math.max(1, Math.trunc(profile.maxTurns || 8)));
    for (let turn = 0; turn < maxTurns; turn++) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
      const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, project, systemPrompt, turnMessages, tools, state, signal);
      state.usage.inputTokens += res.usage.inputTokens;
      state.usage.outputTokens += res.usage.outputTokens;
      state.usage.totalTokens += res.usage.totalTokens;
      messages.push(res.rawAssistantMessage);

      const turnText = res.text.trim();
      if (turnText) finalReply = turnText;
      if (!res.toolCalls.length) {
        if (isAbnormalFinishReason(res.finishReason)) {
          const msg = `모델이 응답을 중단했습니다 (사유: ${res.finishReason}).`;
          this.pushStep(state, { kind: 'error', projectId: project.id, projectName: project.name, summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
          throw new Error(msg);
        }
        this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: finalReply || '응답을 마쳤어요.' });
        return finalReply;
      }

      const geminiResponses: unknown[] = [];
      const anthropicResponses: unknown[] = [];
      for (const tc of res.toolCalls) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        this.pushStep(state, { kind: 'tool_call', projectId: project.id, projectName: project.name, tool: tc.name, summary: `${tc.name} 호출` });
        const result = tc.parseError
          ? { ok: false, body: { error: tc.parseError } }
          : await executeAgentTool(studio, tc.name, tc.args, allowQueueGeneration, allowedTools);
        if (tc.name === 'apply_character_plan' && result.ok) planSaved = true;
        const resultJson = JSON.stringify(result.body);
        this.pushStep(state, {
          kind: result.ok ? 'tool_result' : 'error',
          projectId: project.id,
          projectName: project.name,
          tool: tc.name,
          summary: result.ok ? `${tc.name} 완료` : `${tc.name} 오류: ${String((result.body as { error?: string }).error ?? '')}`,
        });
        if (profile.provider === 'openai-compatible') {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: resultJson });
        } else if (profile.provider === 'gemini') {
          geminiResponses.push({ functionResponse: { name: tc.name, response: result.ok ? { result: result.body } : result.body } });
        } else {
          anthropicResponses.push({ type: 'tool_result', tool_use_id: tc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
        }
      }
      if (profile.provider === 'gemini') messages.push({ role: 'user', parts: geminiResponses });
      if (profile.provider === 'anthropic') messages.push({ role: 'user', content: anthropicResponses });
    }
    if (planSaved) {
      const doneMsg = finalReply || `설계안을 저장한 뒤 최대 턴 수(${maxTurns}회)에 도달해 마쳤어요.`;
      this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: doneMsg });
      return doneMsg;
    }
    throw new StudioError(`최대 도구 호출 턴 수(${maxTurns}회) 내에 캐릭터 설계안(apply_character_plan)을 완성하지 못했어요.`, 400);
  }

  private async executeRun(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    targets: Project[],
    state: LlmRunState,
    signal: AbortSignal,
  ) {
    const queue = [...targets];
    const replies: string[] = state.reply ? [state.reply] : [];
    const worker = async () => {
      while (queue.length > 0 && !signal.aborted) {
        const proj = queue.shift()!;
        this.pushStep(state, { kind: 'info', projectId: proj.id, projectName: proj.name, summary: `‘${proj.name}’ 설계 시작` });
        this.persist(studio, state);
        try {
          const r = await this.runForProject(studio, profile, apiKey, proj, state.instruction, state.allowQueueGeneration, state, signal);
          if (signal.aborted) return;
          if (!state.completedProjectIds.includes(proj.id)) state.completedProjectIds.push(proj.id);
          state.failedProjectIds = state.failedProjectIds.filter(pid => pid !== proj.id);
          if (r) replies.push(state.totalProjects > 1 ? `[${proj.name}]\n${r}` : r);
          state.reply = replies.join('\n\n');
          this.persist(studio, state);
        } catch (error) {
          if (signal.aborted) return;
          if (!state.failedProjectIds.includes(proj.id)) state.failedProjectIds.push(proj.id);
          const msg = sanitizeMessage(error instanceof Error ? error.message : '알 수 없는 오류', apiKey);
          this.pushStep(state, { kind: 'error', projectId: proj.id, projectName: proj.name, summary: `‘${proj.name}’ 실패: ${msg}` });
          if (state.totalProjects === 1) state.error = msg;
          this.persist(studio, state);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(state.concurrency, targets.length) }, () => worker()));
      if (signal.aborted) {
        state.status = 'cancelled';
      } else if (state.completedProjectIds.length === 0 && state.failedProjectIds.length > 0) {
        state.status = 'failed';
      } else {
        state.status = 'completed';
      }
      state.reply = replies.join('\n\n');
    } catch (error) {
      state.status = signal.aborted ? 'cancelled' : 'failed';
      state.error = sanitizeMessage(error instanceof Error ? error.message : '에이전트 실행 실패', apiKey);
    } finally {
      state.completedAt = now();
      this.persist(studio, state);
    }
  }
}
