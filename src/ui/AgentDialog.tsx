import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Check, CheckCircle2, ChevronDown, ChevronUp, FolderKanban, LoaderCircle, MessageSquare, OctagonX, Play, Plus, RotateCcw, Send, Settings2, ShieldCheck, Sparkles, Trash2, Wrench, X, XCircle } from 'lucide-react';
import type { LlmProfile, LlmReasoningEffort, LlmRunState, LlmServiceTier, Project, StudioState } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { REASONING_EFFORT_OPTIONS, SERVICE_TIER_OPTIONS, TEMPERATURE_PRESETS } from './LlmSettingsPanel';
import { RisuPresetPanel } from './RisuPresetPanel';

const CHAT_QUICK_PROMPTS = [
  {
    label: '현재 캐릭터 시트 읽고 전 감정 설계',
    text: '지금 선택된 캐릭터의 시트를 get_design_brief로 읽고, 외형·눈매·의상·성격과 모든 활성 감정 프리셋(구도·배경·해상도 포함)을 설계해서 저장해 줘.',
  },
  {
    label: '새 폴더 + 캐릭터 A to Z 제작',
    text: '새 폴더를 만들고 그 안에 캐릭터를 생성한 뒤, 시트와 16개 감정 프리셋을 A to Z로 전부 설계해서 저장해 줘. (캐릭터 컨셉: )',
  },
  {
    label: 'ON 모듈 참고해서 현재 캐릭터 보완',
    text: 'list_modules로 ON 모듈을 확인하고 어울리는 모듈을 read_module로 읽은 뒤, 지금 선택된 캐릭터의 디자인과 감정 프리셋을 보완해 저장해 줘.',
  },
];

const FOLDER_QUICK_PROMPT = '캐릭터 시트를 꼼꼼히 읽고 외형·눈매·의상·성격과 모든 활성 감정 프리셋(장면별 구도·배경·해상도 포함)을 빠짐없이 설계해서 저장해 줘.';

export function AgentDialog({
  state,
  project,
  folderId,
  folderProjects,
  folderName,
  onOpenLlmSettings,
  onOpenRollback,
  refresh,
  onClose,
}: {
  state: StudioState;
  project?: Project;
  folderId: string | null;
  folderProjects: Project[];
  folderName: string;
  onOpenLlmSettings: () => void;
  onOpenRollback: (tab: 'character' | 'folder', target?: { folderId?: string | null; projectId?: string }) => void;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [profileId, setProfileId] = useState('');
  const [mode, setMode] = useState<'chat' | 'folder'>('chat');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id),
  );
  const [concurrency, setConcurrency] = useState(2);
  const [chatInput, setChatInput] = useState('');
  const [folderInstruction, setFolderInstruction] = useState(FOLDER_QUICK_PROMPT);
  const [allowQueueGeneration, setAllowQueueGeneration] = useState(false);
  const [serviceTier, setServiceTier] = useState<LlmServiceTier>('auto');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<LlmReasoningEffort>('default');
  const [topPromptOpen, setTopPromptOpen] = useState(false);
  const [risuPanelOpen, setRisuPanelOpen] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [activeRisuInfo, setActiveRisuInfo] = useState<{ name: string; builtin?: boolean } | null>(null);
  const [topPromptDraft, setTopPromptDraft] = useState(() => state.settings.agentSystemPrompt ?? '');
  const [topPromptSaved, setTopPromptSaved] = useState(false);
  const [activeRun, setActiveRun] = useState<LlmRunState | null>(null);
  const [recentRuns, setRecentRuns] = useState<LlmRunState[]>([]);
  const task = useTask();
  const recentRunsRef = useRef<LlmRunState[]>([]);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const syncingRef = useRef(false);

  useEffect(() => { recentRunsRef.current = recentRuns; }, [recentRuns]);

  const enabledModules = useMemo(() => (state.modules ?? []).filter(m => m.enabled), [state.modules]);

  useEffect(() => { setTopPromptDraft(state.settings.agentSystemPrompt ?? ''); }, [state.settings.agentSystemPrompt]);

  const applyProfileTuning = (prof?: LlmProfile) => {
    if (!prof) return;
    setServiceTier(prof.serviceTier ?? 'auto');
    setTemperature(prof.temperature ?? null);
    setReasoningEffort(prof.reasoningEffort ?? 'default');
  };

  const refreshActiveRisu = async () => {
    try {
      const list = await api<Array<{ name: string; enabled: boolean; builtin?: boolean }>>('/api/llm/risu-presets');
      const active = list.find(p => p.enabled && (!state.settings.allowMcpAgentCall || p.builtin));
      setActiveRisuInfo(active ? { name: active.name, builtin: active.builtin } : null);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        const [loadedProfiles, loadedRuns] = await Promise.all([
          api<LlmProfile[]>('/api/llm/profiles'),
          api<LlmRunState[]>('/api/llm/runs'),
        ]);
        void refreshActiveRisu();
        if (cancelled) return;
        setProfiles(loadedProfiles);
        const def = loadedProfiles.find(p => p.isDefault) ?? loadedProfiles[0];
        if (def) {
          setProfileId(def.id);
          applyProfileTuning(def);
        }
        setRecentRuns(loadedRuns);
        const ongoing = loadedRuns.find(r => r.status === 'running') ?? loadedRuns[0] ?? null;
        if (ongoing) {
          setActiveRun(ongoing);
          setMode(ongoing.mode === 'folder' ? 'folder' : 'chat');
        }
      } catch (error) {
        if (!cancelled) task.setError(errorMessage(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const valid = new Set(folderProjects.map(p => p.id));
    setSelectedIds(prev => {
      const next = prev.filter(id => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [folderProjects]);

  const runningRun = recentRuns.find(r => r.status === 'running') ?? (activeRun?.status === 'running' ? activeRun : null);
  const isRunning = Boolean(runningRun);
  const remainingCount = activeRun ? Math.max(0, activeRun.totalProjects - activeRun.completedProjects) : 0;

  useEffect(() => {
    if (!runningRun) return;
    let disposed = false;
    let wasRunning = true;
    const targetId = runningRun.id;
    const syncRun = () => {
      if (syncingRef.current) return;
      syncingRef.current = true;
      void api<LlmRunState>(`/api/llm/runs/${targetId}`).then(next => {
        if (disposed) return;
        setActiveRun(cur => cur?.id === next.id ? next : cur);
        setRecentRuns(prev => [next, ...prev.filter(r => r.id !== next.id)].slice(0, 15));
        if (wasRunning && next.status !== 'running') {
          wasRunning = false;
          void refresh();
        }
      }).catch(() => {}).finally(() => { syncingRef.current = false; });
    };
    const timer = setInterval(syncRun, 550);
    const onWake = () => { if (document.visibilityState === 'visible') syncRun(); };
    window.addEventListener('online', syncRun);
    window.addEventListener('focus', syncRun);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener('online', syncRun);
      window.removeEventListener('focus', syncRun);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [runningRun?.id, runningRun?.status, refresh]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [activeRun?.messages?.length, activeRun?.steps.length]);

  const sendChat = async () => {
    const text = chatInput.trim();
    if (!text || isRunning || task.busy) return;
    const tuning = { serviceTier, temperature, reasoningEffort };
    await task.run(async () => {
      let next: LlmRunState;
      if (activeRun && activeRun.mode === 'chat') {
        next = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/message`, 'POST', {
          message: text,
          profileId: profileId || undefined,
          allowQueueGeneration,
          ...tuning,
        });
      } else {
        next = await api<LlmRunState>('/api/llm/runs', 'POST', {
          profileId: profileId || undefined,
          mode: 'chat' as const,
          folderId,
          projectId: project?.id,
          instruction: text,
          allowQueueGeneration,
          ...tuning,
        });
      }
      setChatInput(current => current.trim() === text ? '' : current);
      setActiveRun(next);
      setRecentRuns(prev => [next, ...prev.filter(r => r.id !== next.id)].slice(0, 15));
    });
  };

  const startFolderBatch = async () => {
    if (!folderInstruction.trim() || !selectedIds.length || isRunning || task.busy) return;
    await task.run(async () => {
      const started = await api<LlmRunState>('/api/llm/runs', 'POST', {
        profileId: profileId || undefined,
        mode: 'folder' as const,
        folderId,
        projectIds: selectedIds,
        instruction: folderInstruction.trim(),
        allowQueueGeneration,
        concurrency,
        serviceTier,
        temperature,
        reasoningEffort,
      });
      setActiveRun(started);
      setRecentRuns(prev => [started, ...prev.filter(r => r.id !== started.id)].slice(0, 15));
    });
  };

  const resumeRun = async () => {
    if (!activeRun) return;
    await task.run(async () => {
      const resumed = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/resume`, 'POST', {});
      setActiveRun(resumed);
      setRecentRuns(prev => [resumed, ...prev.filter(r => r.id !== resumed.id)].slice(0, 15));
    });
  };

  const cancelRun = async () => {
    const target = runningRun ?? activeRun;
    if (!target) return;
    await task.run(async () => {
      const cancelled = await api<LlmRunState>(`/api/llm/runs/${target.id}/cancel`, 'POST', {});
      setActiveRun(cur => cur?.id === cancelled.id ? cancelled : cur);
      setRecentRuns(prev => [cancelled, ...prev.filter(r => r.id !== cancelled.id)].slice(0, 15));
      await refresh();
    });
  };

  const deleteRun = async (runId: string) => {
    await task.run(async () => {
      await api(`/api/llm/runs/${runId}`, 'DELETE');
      const nextList = recentRunsRef.current.filter(r => r.id !== runId);
      recentRunsRef.current = nextList;
      setRecentRuns(prev => prev.filter(r => r.id !== runId));
      if (activeRun?.id === runId) {
        const fallback = nextList[0] ?? null;
        setActiveRun(cur => cur?.id === runId ? fallback : cur);
        if (fallback) {
          setMode(fallback.mode === 'folder' && folderProjects.length > 0 ? 'folder' : 'chat');
        }
      }
    });
  };

  const clearFinishedRuns = async () => {
    await task.run(async () => {
      await api('/api/llm/runs', 'DELETE');
      const runningOnly = recentRunsRef.current.filter(r => r.status === 'running');
      recentRunsRef.current = runningOnly;
      setRecentRuns(prev => prev.filter(r => r.status === 'running'));
      if (activeRun && activeRun.status !== 'running') {
        const fallback = runningOnly[0] ?? null;
        setActiveRun(cur => cur && cur.status !== 'running' ? fallback : cur);
        if (fallback) {
          setMode(fallback.mode === 'folder' && folderProjects.length > 0 ? 'folder' : 'chat');
        }
      }
    });
  };

  const startNewChat = () => {
    if (isRunning || task.busy) return;
    setMode('chat');
    setActiveRun(null);
    setChatInput('');
  };

  const saveTopPrompt = async () => {
    await task.run(async () => {
      await api('/api/settings', 'POST', { agentSystemPrompt: topPromptDraft });
      await refresh();
      setTopPromptSaved(true);
    });
  };

  const toggleFolderProject = (id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };

  const chatMessages = activeRun?.mode === 'chat'
    ? (activeRun.messages ?? (activeRun.instruction ? [{ role: 'user' as const, content: activeRun.instruction, at: activeRun.startedAt }] : []))
    : [];

  const tierLabel = SERVICE_TIER_OPTIONS.find(([v]) => v === serviceTier)?.[1] ?? '기본';
  const effortLabel = REASONING_EFFORT_OPTIONS.find(([v]) => v === reasoningEffort)?.[1] ?? '기본';
  const tempLabel = TEMPERATURE_PRESETS.find(([v]) => v === temperature)?.[1] ?? (temperature != null ? String(temperature) : '기본');

  return <Dialog
    className="agent-dialog agent-dialog-wide"
    title="내장 AI 에이전트"
    onClose={onClose}
    footer={<>
      {activeRun && !isRunning && (
        <>
          <Button variant="ghost" onClick={() => onOpenRollback(
            activeRun.mode === 'folder' ? 'folder' : 'character',
            activeRun.mode === 'folder'
              ? { folderId: activeRun.folderId !== undefined ? activeRun.folderId : state.projects.find(p => p.id === activeRun.targetProjectIds[0])?.folderId }
              : { projectId: activeRun.projectId ?? activeRun.targetProjectIds[0] },
          )}>
            <RotateCcw size={15} />결과 롤백
          </Button>
          <Button variant="ghost" busy={task.busy} onClick={() => void deleteRun(activeRun.id)}>
            <Trash2 size={15} />이 기록 삭제
          </Button>
        </>
      )}
      {activeRun && activeRun.resumable && !isRunning && (
        <Button busy={task.busy} onClick={() => void resumeRun()}>
          <Play size={15} />이어서 진행 (남은 {remainingCount}명)
        </Button>
      )}
      <Button onClick={onClose}>닫기</Button>
      {isRunning ? (
        <Button variant="danger" busy={task.busy} onClick={() => void cancelRun()}>
          <OctagonX size={15} />즉시 중단
        </Button>
      ) : mode === 'folder' ? (
        <Button variant="primary" disabled={profiles.length === 0 || !selectedIds.length || !folderInstruction.trim()} busy={task.busy} onClick={() => void startFolderBatch()}>
          <Play size={15} />선택 {selectedIds.length}명 일괄 실행
        </Button>
      ) : (!activeRun || activeRun.mode === 'chat') ? (
        <Button variant="primary" disabled={profiles.length === 0 || !chatInput.trim()} busy={task.busy} onClick={() => void sendChat()}>
          <Send size={15} />전송
        </Button>
      ) : null}
    </>}
  >
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {loading ? (
      <p className="muted">내장 AI API 설정을 불러오는 중…</p>
    ) : profiles.length === 0 ? (
      <EmptyState
        icon={<Bot size={30} />}
        title="먼저 내장 AI API를 등록해 주세요"
        action={<Button variant="primary" onClick={onOpenLlmSettings}><Settings2 size={15} />설정 → 내장 AI API 열기</Button>}
      >
        OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API 키를 등록하면 스튜디오 안에서 바로 A to Z 대화형 에이전트를 쓸 수 있어요.
      </EmptyState>
    ) : (
      <div className="agent-workspace">
        <aside className="agent-sidebar" aria-label="채팅방 및 실행 목록">
          <Button variant="primary" className="agent-new-chat-btn" disabled={isRunning || task.busy} onClick={startNewChat}>
            <Plus size={15} />새 채팅
          </Button>
          <div className="agent-session-list">
            {recentRuns.length === 0 ? (
              <p className="agent-sidebar-empty">아직 대화 기록이 없어요.</p>
            ) : recentRuns.map(run => {
              const isSelected = activeRun?.id === run.id;
              const statusText = run.status === 'running' ? '진행 중' : run.status === 'completed' ? '완료' : run.status === 'interrupted' ? '절전·중단' : run.status === 'cancelled' ? '중단됨' : '오류';
              const msgCount = run.mode === 'chat' ? (run.messages?.length ?? 1) : run.totalProjects;
              return (
                <div key={run.id} className={`agent-session-card ${isSelected ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="agent-session-card-btn"
                    disabled={task.busy}
                    onClick={() => {
                      if (task.busy) return;
                      setActiveRun(run);
                      setMode(run.mode === 'folder' && folderProjects.length > 0 ? 'folder' : 'chat');
                    }}
                  >
                    <span className="agent-session-card-title">
                      {run.mode === 'chat' ? <MessageSquare size={13} /> : <FolderKanban size={13} />}
                      <strong>{run.title || run.profileName}</strong>
                    </span>
                    <small>
                      {run.status === 'running' && <LoaderCircle size={11} className="spin" />}
                      {statusText} · {run.mode === 'chat' ? `${msgCount}메시지` : `${run.completedProjects}/${run.totalProjects}명`}
                    </small>
                  </button>
                  {run.status !== 'running' && (
                    <IconButton className="agent-session-del" label="이 채팅 삭제" onClick={() => void deleteRun(run.id)}>
                      <X size={12} />
                    </IconButton>
                  )}
                </div>
              );
            })}
          </div>
          {recentRuns.some(r => r.status !== 'running') && (
            <Button variant="ghost" className="agent-clear-runs-btn" busy={task.busy} onClick={() => void clearFinishedRuns()}>
              <Trash2 size={13} />완료된 기록 비우기
            </Button>
          )}
        </aside>

        <div className="agent-main">
          <div className="agent-top-bar">
            <div className="settings-tabs agent-mode-tabs" role="tablist" aria-label="에이전트 모드">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'chat'}
                className={mode === 'chat' ? 'active' : ''}
                disabled={isRunning}
                onClick={() => { setMode('chat'); if (activeRun?.mode === 'folder') setActiveRun(recentRuns.find(r => r.mode === 'chat') ?? null); }}
              >
                <MessageSquare size={14} />자유 대화
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'folder'}
                className={mode === 'folder' ? 'active' : ''}
                disabled={folderProjects.length === 0 || isRunning}
                onClick={() => setMode('folder')}
              >
                <FolderKanban size={14} />폴더 일괄 ({folderName} · {folderProjects.length})
              </button>
            </div>
            <div className="agent-profile-picker">
              <select aria-label="사용할 AI API 프로필" value={profileId} disabled={isRunning} onChange={event => {
                const id = event.target.value;
                setProfileId(id);
                applyProfileTuning(profiles.find(p => p.id === id));
              }}>
                {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
              </select>
              <Button variant="ghost" onClick={onOpenLlmSettings}><Settings2 size={14} />API</Button>
            </div>
          </div>

          <div className="agent-context-strip">
            <span><ShieldCheck size={13} />MCP {state.settings.allowMcpAgentCall ? '허용' : '격리'}</span>
            <span><Sparkles size={13} />모듈 {enabledModules.length}</span>
            <span>{folderName}{project ? ` · ${project.name}` : ''}</span>
            {runningRun && activeRun?.id !== runningRun.id && (
              <button
                type="button"
                className="agent-top-prompt-toggle active"
                onClick={() => {
                  setActiveRun(runningRun);
                  setMode(runningRun.mode === 'folder' && folderProjects.length > 0 ? 'folder' : 'chat');
                }}
              >
                <LoaderCircle size={12} className="spin" />진행 중인 실행 보기
              </button>
            )}
            <div className="agent-strip-toggles">
              <button type="button" className={`agent-top-prompt-toggle ${tuningOpen ? 'active' : ''}`} onClick={() => setTuningOpen(v => !v)}>
                세부 설정 ({tierLabel} · {effortLabel} · {tempLabel})
                {tuningOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              <button type="button" className={`agent-top-prompt-toggle ${risuPanelOpen ? 'active' : ''}`} onClick={() => setRisuPanelOpen(v => !v)}>
                프리셋 {activeRisuInfo ? `(${activeRisuInfo.name})` : state.settings.allowMcpAgentCall ? '(외부 잠김)' : '(미적용)'}
                {risuPanelOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              <button type="button" className={`agent-top-prompt-toggle ${topPromptOpen ? 'active' : ''}`} onClick={() => setTopPromptOpen(v => !v)}>
                최상단 프롬프트 {state.settings.agentSystemPrompt?.trim() ? '(ON)' : ''}
                {topPromptOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>
          </div>

          {tuningOpen && (
            <div className="agent-tuning-bar">
              <div className="agent-tuning-group">
                <small>모드:</small>
                {SERVICE_TIER_OPTIONS.map(([val, lbl]) => (
                  <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${serviceTier === val ? 'active' : ''}`} onClick={() => setServiceTier(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="agent-tuning-group">
                <small>추론:</small>
                {REASONING_EFFORT_OPTIONS.map(([val, lbl]) => (
                  <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${reasoningEffort === val ? 'active' : ''}`} onClick={() => setReasoningEffort(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="agent-tuning-group">
                <small>온도:</small>
                {TEMPERATURE_PRESETS.map(([val, lbl]) => (
                  <button key={lbl} type="button" disabled={isRunning} className={`llm-preset-chip ${temperature === val ? 'active' : ''}`} onClick={() => setTemperature(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <Toggle
                label="자동 생성 큐 등록·제어 허용 (기본 꺼짐 · 크레딧 보호)"
                checked={allowQueueGeneration}
                disabled={isRunning}
                onChange={setAllowQueueGeneration}
              />
            </div>
          )}

          {risuPanelOpen && (
            <div className="agent-top-prompt-box">
              <RisuPresetPanel compact locked={Boolean(state.settings.allowMcpAgentCall)} onChanged={() => void refreshActiveRisu()} />
            </div>
          )}

          {topPromptOpen && (
            <div className="agent-top-prompt-box">
              <Field label="최상단 시스템 프롬프트 (모든 API 호출 맨 위에 최우선 전송)">
                <textarea
                  rows={3}
                  value={topPromptDraft}
                  onChange={event => { setTopPromptSaved(false); setTopPromptDraft(event.target.value); }}
                  placeholder="모든 API 호출 최상단에 고정으로 보낼 지시문을 입력하세요."
                />
              </Field>
              <div className="button-row">
                <Button variant="primary" busy={task.busy} onClick={() => void saveTopPrompt()}><Check size={14} />저장</Button>
                {topPromptSaved && <span className="llm-test-ok">저장됨</span>}
              </div>
            </div>
          )}

        {mode === 'chat' && (!activeRun || activeRun.mode === 'chat') ? (
          <div className="agent-chat-area">
            <div className="agent-chat-thread" ref={chatScrollRef}>
              {chatMessages.length === 0 ? (
                <div className="agent-chat-empty">
                  <p>폴더 만들기, 캐릭터 생성·수정, 시트·감정 16개 설계, 모듈 열람, 화풍 조정, 내보내기까지 <strong>A to Z 무엇이든</strong> 말로 부탁해 보세요.</p>
                  <div className="llm-preset-chips">
                    {CHAT_QUICK_PROMPTS.map(chip => (
                      <button key={chip.label} type="button" className="llm-preset-chip" onClick={() => setChatInput(chip.text)}>
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                chatMessages.map((msg, idx) => (
                  <div key={`${msg.at}-${idx}`} className={`agent-bubble role-${msg.role}`}>
                    <div className="agent-bubble-head">
                      <strong>{msg.role === 'user' ? '나' : `${activeRun?.profileName || 'AI'} (${activeRun?.model || ''})`}</strong>
                    </div>
                    <pre>{msg.content}</pre>
                  </div>
                ))
              )}

              {activeRun && activeRun.mode === 'chat' && (
                <div className={`agent-run-panel status-${activeRun.status}`} aria-live="polite">
                  <div className="agent-run-head">
                    <div className="agent-run-status">
                      {activeRun.status === 'running' ? <LoaderCircle size={15} className="spin" /> : activeRun.status === 'completed' ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                      <strong>
                        {activeRun.status === 'running' ? '도구 실행 및 응답 생성 중…' : activeRun.status === 'completed' ? '응답 완료' : activeRun.status === 'cancelled' ? '중단됨 (아래에서 이어서 말하거나 삭제할 수 있어요)' : activeRun.status === 'interrupted' ? '절전·재시작으로 중단됨' : '오류 발생'}
                      </strong>
                    </div>
                    <div className="agent-usage">
                      <span>입력 {activeRun.usage.inputTokens.toLocaleString()}</span>
                      <span>출력 {activeRun.usage.outputTokens.toLocaleString()}</span>
                      <strong>합계 {activeRun.usage.totalTokens.toLocaleString()} 토큰</strong>
                    </div>
                  </div>
                  {activeRun.error && <p className="error-text">{activeRun.error}</p>}
                  <ol className="agent-steps">
                    {activeRun.steps.slice(-20).map((step, index) => (
                      <li key={`${step.at}-${index}`} className={`agent-step kind-${step.kind}`}>
                        <span className="agent-step-icon">
                          {step.kind === 'tool_call' || step.kind === 'tool_result' ? <Wrench size={12} /> : step.kind === 'error' ? <XCircle size={12} /> : <Sparkles size={12} />}
                        </span>
                        {step.tool && <code>{step.tool}</code>}
                        <span className="agent-step-text">{step.summary}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </div>

            <Field label={activeRun?.mode === 'chat' ? '이어서 지시하기 (Ctrl+Enter 전송)' : '에이전트에게 A to Z 부탁하기 (Ctrl+Enter 전송)'}>
              <textarea
                rows={3}
                value={chatInput}
                disabled={isRunning}
                onChange={event => setChatInput(event.target.value)}
                onKeyDown={event => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void sendChat();
                  }
                }}
                placeholder="예: 새 폴더 ‘판타지’ 만들고, 은발 마법사 캐릭터 추가해서 시트와 16개 감정 프리셋을 전부 설계해 줘."
              />
            </Field>
          </div>
        ) : (
          <>
            {mode === 'folder' && <>
            <section className="agent-folder-box">
              <div className="agent-folder-head">
                <strong>{folderName} 폴더 대상 선택 ({selectedIds.length} / {folderProjects.length})</strong>
                <div className="button-row">
                  <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.map(p => p.id))}>전체 선택</Button>
                  <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id))}>미설계만</Button>
                  <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds([])}>해제</Button>
                  <select aria-label="동시 실행 수" value={concurrency} disabled={isRunning} onChange={event => setConcurrency(Number(event.target.value))}>
                    <option value={1}>동시 1명 (안전)</option>
                    <option value={2}>동시 2명 (추천)</option>
                    <option value={3}>동시 3명 (빠름)</option>
                  </select>
                </div>
              </div>
              <div className="agent-folder-list">
                {folderProjects.map(item => {
                  const checked = selectedIds.includes(item.id);
                  const designed = Boolean(item.characterTags.trim() && item.design);
                  return <label key={item.id} className={`agent-folder-item ${checked ? 'checked' : ''}`}>
                    <input type="checkbox" checked={checked} disabled={isRunning} onChange={() => toggleFolderProject(item.id)} />
                    <span className="grow">{item.name}</span>
                    <span className={`tag ${designed ? 'accent' : ''}`}>{designed ? '설계됨' : '미설계'}</span>
                  </label>;
                })}
              </div>
            </section>

            <Field label="폴더 공통 지시문">
              <textarea rows={3} value={folderInstruction} disabled={isRunning} onChange={event => setFolderInstruction(event.target.value)} />
            </Field>
            </>}

            {activeRun && activeRun.mode !== 'chat' && (
              <section className={`agent-run-panel status-${activeRun.status}`} aria-live="polite">
                <div className="agent-run-head">
                  <div className="agent-run-status">
                    {activeRun.status === 'running' ? <LoaderCircle size={16} className="spin" /> : activeRun.status === 'completed' ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
                    <strong>
                      {activeRun.status === 'running' ? '작업 진행 중…' : activeRun.status === 'completed' ? '설계 완료' : activeRun.status === 'interrupted' ? '절전·재시작으로 중단됨 (이어서 진행 가능)' : activeRun.status === 'cancelled' ? '중단됨 (이어서 진행하거나 삭제할 수 있어요)' : '작업 실패'}
                    </strong>
                    <span>({activeRun.completedProjects} / {activeRun.totalProjects}명 완료{activeRun.failedProjects > 0 ? ` · 실패 ${activeRun.failedProjects}명` : ''})</span>
                  </div>
                  <div className="agent-usage">
                    <span>입력 {activeRun.usage.inputTokens.toLocaleString()}</span>
                    <span>출력 {activeRun.usage.outputTokens.toLocaleString()}</span>
                    <strong>합계 {activeRun.usage.totalTokens.toLocaleString()} 토큰</strong>
                  </div>
                </div>
                {activeRun.error && <p className="error-text">{activeRun.error}</p>}
                <ol className="agent-steps">
                  {activeRun.steps.map((step, index) => (
                    <li key={`${step.at}-${index}`} className={`agent-step kind-${step.kind}`}>
                      <span className="agent-step-icon">
                        {step.kind === 'tool_call' || step.kind === 'tool_result' ? <Wrench size={12} /> : step.kind === 'error' ? <XCircle size={12} /> : <Sparkles size={12} />}
                      </span>
                      {step.projectName && <span className="agent-step-proj">{step.projectName}</span>}
                      {step.tool && <code>{step.tool}</code>}
                      <span className="agent-step-text">{step.summary}</span>
                    </li>
                  ))}
                </ol>
                {activeRun.reply && (
                  <div className="agent-reply">
                    <strong>AI 결과 요약</strong>
                    <pre>{activeRun.reply}</pre>
                  </div>
                )}
              </section>
            )}
          </>
        )}
        </div>
      </div>
    )}
  </Dialog>;
}
