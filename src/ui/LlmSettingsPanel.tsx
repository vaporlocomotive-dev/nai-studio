import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, Check, Pencil, PlugZap, Plus, ShieldCheck, Star, Trash2, X } from 'lucide-react';
import type { GeminiSafetyThreshold, LlmProfile, LlmProviderKind, LlmReasoningEffort, LlmServiceTier, StudioState } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { RisuPresetPanel } from './RisuPresetPanel';

export const SERVICE_TIER_OPTIONS: Array<[LlmServiceTier, string]> = [
  ['auto', '기본 (Standard)'],
  ['flex', 'Flex (50% 반값·저속)'],
];

export const REASONING_EFFORT_OPTIONS: Array<[LlmReasoningEffort, string]> = [
  ['default', '모델 기본'],
  ['none', '끄기'],
  ['low', '낮음 (Low)'],
  ['medium', '중간 (Medium)'],
  ['high', '높음 (High)'],
];

export const TEMPERATURE_PRESETS: Array<[number | null, string]> = [
  [null, '모델 기본'],
  [0.2, '0.2 (정확)'],
  [0.5, '0.5 (균형)'],
  [0.7, '0.7 (자연)'],
  [1.0, '1.0 (창의)'],
];

interface QuickPreset {
  label: string;
  name: string;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
  warnTos?: boolean;
}

const PROVIDER_PRESETS: QuickPreset[] = [
  { label: 'OpenAI', name: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  { label: 'OpenRouter', name: 'OpenRouter', provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { label: 'Google Gemini', name: 'Gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro' },
  { label: 'Anthropic Claude', name: 'Claude', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  { label: 'GitHub / 프록시', name: 'GitHub', provider: 'openai-compatible', baseUrl: 'https://models.github.ai/inference', model: 'openai/gpt-4.1', warnTos: true },
  { label: 'DeepSeek', name: 'DeepSeek', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: '로컬/프록시', name: '로컬 LLM', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
];

const PROVIDER_LABELS: Record<LlmProviderKind, string> = {
  'openai-compatible': 'OpenAI 호환',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic Claude',
};

export function LlmSettingsPanel({ state, refresh }: { state: StudioState; refresh: () => Promise<void> }) {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<LlmProviderKind>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [serviceTier, setServiceTier] = useState<LlmServiceTier>('auto');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [topP, setTopP] = useState<number | null>(null);
  const [maxTokens, setMaxTokens] = useState<number | null>(null);
  const [frequencyPenalty, setFrequencyPenalty] = useState<number | null>(null);
  const [presencePenalty, setPresencePenalty] = useState<number | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<LlmReasoningEffort>('default');
  const [geminiSafetyThreshold, setGeminiSafetyThreshold] = useState<GeminiSafetyThreshold>('default');
  const [isDefault, setIsDefault] = useState(false);
  const [showTosWarning, setShowTosWarning] = useState(false);
  const [topSystemPrompt, setTopSystemPrompt] = useState(() => state.settings.agentSystemPrompt ?? '');
  const [topPromptDirty, setTopPromptDirty] = useState(false);
  const [topPromptSaved, setTopPromptSaved] = useState(false);
  const topPromptRef = useRef(topSystemPrompt); topPromptRef.current = topSystemPrompt;
  const profilesRef = useRef<LlmProfile[]>(profiles); profilesRef.current = profiles;
  const editingIdRef = useRef<string | null>(editingId); editingIdRef.current = editingId;
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set());
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const task = useTask(refresh);
  const allowMcpAgentCall = Boolean(state.settings.allowMcpAgentCall);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => { if (!topPromptDirty) setTopSystemPrompt(state.settings.agentSystemPrompt ?? ''); }, [state.settings.agentSystemPrompt, topPromptDirty]);

  const loadProfiles = async (): Promise<LlmProfile[] | undefined> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const list = await api<LlmProfile[]>('/api/llm/profiles');
      if (!mountedRef.current || seq !== loadSeqRef.current) return undefined;
      profilesRef.current = list;
      setProfiles(list);
      return list;
    } catch (error) {
      if (mountedRef.current && seq === loadSeqRef.current) task.setError(errorMessage(error));
      return undefined;
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadProfiles().then(list => { if (mountedRef.current && list && !editingIdRef.current) setIsDefault(list.length === 0); });
  }, []);

  const resetForm = (profileCount = profilesRef.current.length) => {
    setEditingId(null);
    setName('');
    setProvider('openai-compatible');
    setBaseUrl('https://api.openai.com/v1');
    setModel('');
    setApiKey('');
    setServiceTier('auto');
    setTemperature(null);
    setTopP(null);
    setMaxTokens(null);
    setFrequencyPenalty(null);
    setPresencePenalty(null);
    setReasoningEffort('default');
    setGeminiSafetyThreshold('default');
    setIsDefault(profileCount === 0);
    setShowTosWarning(false);
  };

  const applyPreset = (preset: QuickPreset) => {
    const isAutoPresetName = !name.trim() || PROVIDER_PRESETS.some(p => p.name === name.trim());
    if (!editingId && isAutoPresetName) setName(preset.name);
    setProvider(preset.provider);
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    setShowTosWarning(Boolean(preset.warnTos));
  };

  const startEdit = (profile: LlmProfile) => {
    setEditingId(profile.id);
    setName(profile.name);
    setProvider(profile.provider);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setApiKey('');
    setServiceTier(profile.serviceTier ?? 'auto');
    setTemperature(profile.temperature ?? null);
    setTopP(profile.topP ?? null);
    setMaxTokens(profile.maxTokens ?? null);
    setFrequencyPenalty(profile.frequencyPenalty ?? null);
    setPresencePenalty(profile.presencePenalty ?? null);
    setReasoningEffort(profile.reasoningEffort ?? 'default');
    setGeminiSafetyThreshold(profile.geminiSafetyThreshold ?? 'default');
    setIsDefault(profile.isDefault);
    setShowTosWarning(/github|copilot/i.test(profile.baseUrl));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (task.busy) return;
    await task.run(async () => {
      const sharedTuning = {
        serviceTier,
        temperature,
        topP,
        maxTokens,
        frequencyPenalty,
        presencePenalty,
        reasoningEffort,
        geminiSafetyThreshold,
        isDefault,
      };
      if (editingId) {
        const body: Record<string, unknown> = {
          name: name.trim(),
          provider,
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          ...sharedTuning,
        };
        if (apiKey.trim()) body.apiKey = apiKey.trim();
        await api(`/api/llm/profiles/${editingId}`, 'PATCH', body);
      } else {
        await api('/api/llm/profiles', 'POST', {
          name: name.trim(),
          provider,
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          apiKey: apiKey.trim(),
          ...sharedTuning,
        });
      }
      const list = await loadProfiles();
      if (mountedRef.current && list) resetForm(list.length);
    });
  };

  const testProfile = async (profileId: string) => {
    if (testingIds.has(profileId)) return;
    setTestingIds(prev => { const next = new Set(prev); next.add(profileId); return next; });
    try {
      const res = await api<{ ok: boolean; reply: string; usage: { totalTokens: number } }>(`/api/llm/profiles/${profileId}/test`, 'POST', {});
      if (mountedRef.current && profilesRef.current.some(p => p.id === profileId)) {
        setTestResults(prev => ({
          ...prev,
          [profileId]: { ok: true, text: `연결 성공 (“${res.reply.slice(0, 40)}” · ${res.usage.totalTokens.toLocaleString()} 토큰)` },
        }));
      }
    } catch (error) {
      if (mountedRef.current && profilesRef.current.some(p => p.id === profileId)) {
        setTestResults(prev => ({
          ...prev,
          [profileId]: { ok: false, text: errorMessage(error) },
        }));
      }
    } finally {
      if (mountedRef.current) {
        setTestingIds(prev => {
          if (!prev.has(profileId)) return prev;
          const next = new Set(prev);
          next.delete(profileId);
          return next;
        });
      }
    }
  };

  const isTosWarnTarget = showTosWarning || /github|copilot/i.test(baseUrl);

  return <div className="settings-content">
    <div className={`ai-style-permission-box ${allowMcpAgentCall ? 'unlocked' : ''}`}>
      <div className="inline-note">
        {allowMcpAgentCall ? <AlertTriangle size={20} /> : <ShieldCheck size={20} />}
        <p>
          {allowMcpAgentCall ? (
            <>
              <strong>⚠️ 외부 AI(MCP)의 내장 AI API 대리 호출이 열려 있어요 (책임 안 짐니당~!)</strong> — RisuAI·Codex 등 외부 MCP AI가 <code>run_studio_agent</code> 도구로 내장 AI API를 호출해 토큰·크레딧을 소모할 수 있으며, 일부 API의 제3자 재호출 제한 약관에 저촉될 수 있어요. 크레딧 소모 및 약관 위반에 대한 모든 책임은 사용자에게 있습니다. <strong>(책임 안 짐니당~!)</strong> 단, 켜더라도 API 키 원문 조회·프로필 수정은 절대 불가능해요.
            </>
          ) : (
            <>
              <strong>외부 AI(MCP) 완전 격리 &amp; 크레딧 보호 중</strong> — 등록한 API 키는 PC 내부에서 암호화(DPAPI + AES-256-GCM) 저장되며, 기본 상태에서는 RisuAI·Codex 등 외부 AI가 이 API를 조회·수정·호출할 수 없어요.
            </>
          )}
        </p>
      </div>
      <Toggle
        label="외부 AI(MCP)가 내장 AI 에이전트를 호출할 수 있게 허용 (책임 안 짐니당~)"
        hint="체크하면 외부 MCP AI가 run_studio_agent 도구로 캐릭터 설계를 위임할 수 있어요. 크레딧 소모·약관 책임은 전적으로 사용자에게 있어요."
        checked={allowMcpAgentCall}
        disabled={task.busy}
        onChange={value => void task.run(async () => {
          await api('/api/settings', 'POST', { allowMcpAgentCall: value });
        })}
      />
    </div>

    <section className="form-section">
      <h3>최상단 시스템 프롬프트 (모든 API 호출 맨 위에 포함)</h3>
      <Field
        label="내장 AI 에이전트 최상단 지시문"
        hint="여기에 적은 내용은 자유 대화·일괄 설계 등 모든 내장 API 호출의 시스템 프롬프트 맨 위에 최우선으로 전달돼요."
      >
        <textarea
          rows={4}
          value={topSystemPrompt}
          onChange={event => { setTopPromptSaved(false); setTopPromptDirty(true); setTopSystemPrompt(event.target.value); }}
          placeholder="예: 모든 캐릭터는 애니메이션풍 성인 체형으로 일관되게 설계하고, 한국어로 작업 결과를 간결하게 보고해 줘."
        />
      </Field>
      <div className="button-row">
        <Button
          variant="primary"
          busy={task.busy}
          onClick={() => void task.run(async () => {
            const submitted = topSystemPrompt;
            await api('/api/settings', 'POST', { agentSystemPrompt: submitted });
            await refresh();
            if (mountedRef.current && topPromptRef.current === submitted) {
              setTopPromptDirty(false);
              setTopPromptSaved(true);
            }
          })}
        >
          <Check size={15} />최상단 프롬프트 저장
        </Button>
        {topPromptSaved && <span className="llm-test-ok">저장됨</span>}
      </div>
    </section>

    <RisuPresetPanel locked={allowMcpAgentCall} />

    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {!loading && profiles.length === 0 && (
      <EmptyState icon={<Bot size={28} />} title="등록된 내장 AI API가 없어요">
        아래에서 OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API를 등록하면 상단 ‘AI 에이전트’ 버튼으로 빠르고 적은 토큰으로 캐릭터를 설계할 수 있어요.
      </EmptyState>
    )}

    {profiles.length > 0 && <div className="accounts-list">
      {profiles.map(profile => {
        const result = testResults[profile.id];
        return <div className="account-row" key={profile.id}>
          <div className="account-heading">
            <div>
              <strong>{profile.name}</strong>
              {profile.isDefault && <span className="tag accent">기본 사용</span>}
              <span className="tag">{PROVIDER_LABELS[profile.provider]}</span>
            </div>
            <span className="llm-model-badge">{profile.model}</span>
          </div>
          <div className="account-summary">
            <span>키: {profile.keyHint}</span>
            {profile.serviceTier === 'flex' && <span className="tag accent">Flex</span>}
            {profile.reasoningEffort && profile.reasoningEffort !== 'default' && <span>추론: {profile.reasoningEffort}</span>}
            {profile.temperature != null && <span>온도: {profile.temperature}</span>}
            <span title={profile.baseUrl}>{profile.baseUrl}</span>
          </div>
          {result && <p className={result.ok ? 'llm-test-ok' : 'error-text'}>{result.text}</p>}
          <div className="button-row">
            <Button busy={testingIds.has(profile.id)} onClick={() => void testProfile(profile.id)}>
              <PlugZap size={15} />연결 테스트
            </Button>
            {!profile.isDefault && (
              <Button disabled={task.busy} onClick={() => void task.run(async () => {
                await api(`/api/llm/profiles/${profile.id}`, 'PATCH', { isDefault: true });
                await loadProfiles();
              })}>
                <Star size={15} />기본으로
              </Button>
            )}
            <Button disabled={task.busy} onClick={() => startEdit(profile)}>
              <Pencil size={15} />수정
            </Button>
            <IconButton label={`${profile.name} API 프로필 삭제`} disabled={task.busy || testingIds.has(profile.id)} onClick={() => void task.run(async () => {
              await api(`/api/llm/profiles/${profile.id}`, 'DELETE');
              if (mountedRef.current) {
                setTestResults(prev => {
                  if (!(profile.id in prev)) return prev;
                  const next = { ...prev };
                  delete next[profile.id];
                  return next;
                });
              }
              const list = await loadProfiles();
              if (!mountedRef.current) return;
              if (editingIdRef.current === profile.id) resetForm(list ? list.length : profilesRef.current.length);
              else if (list && list.length === 0) setIsDefault(true);
            })}>
              <Trash2 size={16} />
            </IconButton>
          </div>
        </div>;
      })}
    </div>}

    <form className="form-section" onSubmit={event => void handleSubmit(event)}>
      <div className="section-heading">
        <h3>{editingId ? 'AI API 프로필 수정' : '새 AI API 프로필 추가'}</h3>
        {editingId && <Button variant="ghost" disabled={task.busy} onClick={() => resetForm()}><X size={14} />수정 취소</Button>}
      </div>

      <div className="llm-preset-chips" role="group" aria-label="빠른 API 프리셋">
        {PROVIDER_PRESETS.map(preset => (
          <button type="button" key={preset.label} className="llm-preset-chip" onClick={() => applyPreset(preset)}>
            {preset.label}
          </button>
        ))}
      </div>

      {isTosWarnTarget && (
        <div className="error-notice" role="alert">
          <AlertTriangle size={17} aria-hidden="true" />
          <span>
            <strong>⚠️ 이용약관(ToS) 위반 및 계정 정지 경고:</strong> 비공식 우회 프록시나 약관상 외부 앱 호출이 제한된 토큰을 연결해 사용할 경우 해당 서비스의 이용약관 위반으로 계정이 정지될 수 있어요. 스튜디오는 표준 OpenAI 호환 요청만 전송하며, 사용으로 인한 불이익에 대해 일절 책임지지 않습니다. <strong>(책임 안 짐니당~!)</strong>
          </span>
        </div>
      )}

      <div className="form-grid">
        <Field label="프로필 이름">
          <input value={name} onChange={event => setName(event.target.value)} placeholder="예: 내 Gemini Pro" required autoComplete="off" />
        </Field>
        <Field label="API 형식">
          <select value={provider} onChange={event => setProvider(event.target.value as LlmProviderKind)}>
            <option value="openai-compatible">OpenAI 호환 (OpenAI · OpenRouter · DeepSeek · Ollama 등)</option>
            <option value="gemini">Google Gemini (generativelanguage)</option>
            <option value="anthropic">Anthropic Claude (/v1/messages)</option>
          </select>
        </Field>
      </div>

      <div className="form-grid">
        <Field label="API Base URL" hint="예: https://api.openai.com/v1">
          <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.openai.com/v1" required spellCheck={false} />
        </Field>
        <Field label="모델 ID" hint="예: gpt-4.1, gemini-2.5-pro, claude-sonnet-4-20250514">
          <input value={model} onChange={event => setModel(event.target.value)} placeholder="사용할 모델 이름" required spellCheck={false} />
        </Field>
      </div>

      <Field
        label="API 키"
        hint={editingId ? '비워 두면 기존에 암호화 저장된 키를 그대로 유지해요.' : '로컬 서버(Ollama 등)는 비워 둘 수 있어요.'}
      >
        <input type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={editingId ? '변경할 때만 새 키 입력' : 'sk-... 또는 API 키'} autoComplete="new-password" spellCheck={false} />
      </Field>

      <div className="field">
        <span className="field-label">처리 모드 (Flex / 기본)</span>
        <div className="llm-preset-chips" role="group" aria-label="처리 모드">
          {SERVICE_TIER_OPTIONS.map(([val, lbl]) => (
            <button type="button" key={val} className={`llm-preset-chip ${serviceTier === val ? 'active' : ''}`} onClick={() => setServiceTier(val)}>
              {lbl}
            </button>
          ))}
        </div>
        <span className="field-hint">OpenAI 지원 모델에서 Flex를 켜면 속도는 느려지는 대신 요금이 약 50% 할인돼요.</span>
      </div>

      <div className="field">
        <span className="field-label">추론 설정 (Reasoning Effort)</span>
        <div className="llm-preset-chips" role="group" aria-label="추론 강도">
          {REASONING_EFFORT_OPTIONS.map(([val, lbl]) => (
            <button type="button" key={val} className={`llm-preset-chip ${reasoningEffort === val ? 'active' : ''}`} onClick={() => setReasoningEffort(val)}>
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="field-label">온도 (Temperature)</span>
        <div className="llm-preset-chips" role="group" aria-label="온도 선택">
          {TEMPERATURE_PRESETS.map(([val, lbl]) => (
            <button type="button" key={lbl} className={`llm-preset-chip ${temperature === val ? 'active' : ''}`} onClick={() => setTemperature(val)}>
              {lbl}
            </button>
          ))}
          <input
            type="number"
            min={0}
            max={2}
            step="any"
            aria-label="온도 직접 입력"
            className="llm-temp-input"
            placeholder="직접 입력"
            value={temperature ?? ''}
            onChange={event => setTemperature(event.target.value === '' ? null : Number(event.target.value))}
          />
        </div>
      </div>

      <details className="risu-group">
        <summary>고급 API 공식 파라미터 (Top-P · 최대 출력 토큰 · 패널티 · Gemini Safety 설정)</summary>
        <div className="risu-controls-grid">
          <Field label="Top-P (0 ~ 1)" hint="비워 두면 모델 기본값 사용">
            <input type="number" min={0} max={1} step="any" placeholder="모델 기본" value={topP ?? ''} onChange={e => setTopP(e.target.value === '' ? null : Number(e.target.value))} />
          </Field>
          <Field label="최대 출력 토큰 (max_tokens)" hint="256 ~ 65536 · 비워 두면 기본값">
            <input type="number" min={256} max={65536} step={1} placeholder="모델 기본" value={maxTokens ?? ''} onChange={e => setMaxTokens(e.target.value === '' ? null : Number(e.target.value))} />
          </Field>
          <Field label="Frequency Penalty (-2 ~ 2)" hint="OpenAI 호환 API 표준">
            <input type="number" min={-2} max={2} step="any" placeholder="모델 기본" value={frequencyPenalty ?? ''} onChange={e => setFrequencyPenalty(e.target.value === '' ? null : Number(e.target.value))} />
          </Field>
          <Field label="Presence Penalty (-2 ~ 2)" hint="OpenAI 호환 API 표준">
            <input type="number" min={-2} max={2} step="any" placeholder="모델 기본" value={presencePenalty ?? ''} onChange={e => setPresencePenalty(e.target.value === '' ? null : Number(e.target.value))} />
          </Field>
          {provider === 'gemini' && (
            <Field label="Gemini 공식 Safety Settings 임계값" hint="Google Gemini API 공식 safetySettings 파라미터">
              <select value={geminiSafetyThreshold} onChange={e => setGeminiSafetyThreshold(e.target.value as GeminiSafetyThreshold)}>
                <option value="default">API 기본값 (미지정)</option>
                <option value="BLOCK_MEDIUM_AND_ABOVE">BLOCK_MEDIUM_AND_ABOVE</option>
                <option value="BLOCK_ONLY_HIGH">BLOCK_ONLY_HIGH</option>
                <option value="BLOCK_NONE">BLOCK_NONE</option>
                <option value="OFF">OFF</option>
              </select>
            </Field>
          )}
        </div>
      </details>

      <Toggle label="기본 AI API 프로필로 사용" checked={isDefault} onChange={setIsDefault} />

      <div className="button-row">
        <Button type="submit" variant="primary" busy={task.busy}>
          {editingId ? <><Check size={16} />프로필 저장</> : <><Plus size={16} />프로필 추가</>}
        </Button>
      </div>
    </form>
  </div>;
}
