import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, FileUp, LockKeyhole, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { RisuPromptPresetSummary, RisuToggleControl } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

interface ControlSection {
  title: string | null;
  items: Exclude<RisuToggleControl, { kind: 'group' } | { kind: 'groupEnd' }>[];
}

function groupControls(controls: RisuToggleControl[]): ControlSection[] {
  const sections: ControlSection[] = [];
  let current: ControlSection = { title: null, items: [] };
  const flush = () => {
    if (current.title !== null || current.items.length > 0) sections.push(current);
  };
  for (const ctrl of controls) {
    if (ctrl.kind === 'group') {
      flush();
      current = { title: ctrl.label, items: [] };
    } else if (ctrl.kind === 'groupEnd') {
      flush();
      current = { title: null, items: [] };
    } else {
      current.items.push(ctrl);
    }
  }
  flush();
  return sections;
}

export function RisuPresetPanel({ compact = false, locked = false, onChanged }: { compact?: boolean; locked?: boolean; onChanged?: () => void }) {
  const [presets, setPresets] = useState<RisuPromptPresetSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [controllerOpen, setControllerOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const savedVarsRef = useRef(new Map<string, Record<string, string>>());
  const dispatchedVarsRef = useRef(new Map<string, Record<string, string>>());
  const updateSeqByKey = useRef(new Map<string, number>());
  const pendingTextRef = useRef(new Map<string, { presetId: string; varKey: string; value: string }>());
  const task = useTask();

  useEffect(() => () => {
    for (const pending of pendingTextRef.current.values()) {
      const prevDispatched = dispatchedVarsRef.current.get(pending.presetId)?.[pending.varKey]
        ?? savedVarsRef.current.get(pending.presetId)?.[pending.varKey]
        ?? '';
      if (pending.value !== prevDispatched) {
        void api(`/api/llm/risu-presets/${pending.presetId}`, 'PATCH', { variables: { [pending.varKey]: pending.value } }).catch(() => {});
      }
    }
    pendingTextRef.current.clear();
  }, []);

  const loadPresets = async (preferId?: string) => {
    try {
      const list = await api<RisuPromptPresetSummary[]>('/api/llm/risu-presets');
      savedVarsRef.current = new Map(list.map(p => [p.id, { ...p.variables }]));
      dispatchedVarsRef.current = new Map(list.map(p => [p.id, { ...p.variables }]));
      setPresets(list);
      const currentId = selectedIdRef.current;
      const nextSel = preferId && list.some(p => p.id === preferId)
        ? preferId
        : (list.find(p => p.id === currentId)?.id ?? list.find(p => p.enabled)?.id ?? list[0]?.id ?? '');
      selectedIdRef.current = nextSel;
      setSelectedId(nextSel);
    } catch (error) {
      task.setError(errorMessage(error));
    }
  };

  useEffect(() => { void loadPresets(); }, []);

  const selected = useMemo(() => presets.find(p => p.id === selectedId) ?? null, [presets, selectedId]);
  const sections = useMemo(() => (selected ? groupControls(selected.controls) : []), [selected]);
  const controlCount = useMemo(() => (selected ? selected.controls.filter(c => 'key' in c).length : 0), [selected]);

  const handleImport = async (file: File) => {
    await task.run(async () => {
      const form = new FormData();
      form.append('file', file);
      const created = await api<RisuPromptPresetSummary>('/api/llm/risu-presets/import', 'POST', form);
      await loadPresets(created.id);
      onChanged?.();
    });
  };

  const updateVariable = async (varKey: string, value: string) => {
    if (!selected) return;
    const presetId = selected.id;
    const token = `${presetId}:${varKey}`;
    const seq = (updateSeqByKey.current.get(token) ?? 0) + 1;
    updateSeqByKey.current.set(token, seq);
    const prevDispatchedMap = dispatchedVarsRef.current.get(presetId) ?? {};
    dispatchedVarsRef.current.set(presetId, { ...prevDispatchedMap, [varKey]: value });
    // Optimistic update for snappy UI
    setPresets(prev => prev.map(p => p.id === presetId ? { ...p, variables: { ...p.variables, [varKey]: value } } : p));
    try {
      const updated = await api<RisuPromptPresetSummary>(`/api/llm/risu-presets/${presetId}`, 'PATCH', {
        variables: { [varKey]: value },
      });
      if (updateSeqByKey.current.get(token) !== seq) return;
      const prevSaved = savedVarsRef.current.get(updated.id) ?? {};
      const committed = updated.variables[varKey] ?? value;
      savedVarsRef.current.set(updated.id, { ...prevSaved, [varKey]: committed });
      const curDispatched = dispatchedVarsRef.current.get(updated.id) ?? {};
      dispatchedVarsRef.current.set(updated.id, { ...curDispatched, [varKey]: committed });
      setPresets(prev => prev.map(p => p.id === updated.id
        ? { ...p, updatedAt: updated.updatedAt, variables: { ...p.variables, [varKey]: committed } }
        : p));
      onChanged?.();
    } catch (error) {
      if (updateSeqByKey.current.get(token) === seq) {
        task.setError(errorMessage(error));
        const prevVal = savedVarsRef.current.get(presetId)?.[varKey];
        if (prevVal !== undefined) {
          const curDispatched = dispatchedVarsRef.current.get(presetId) ?? {};
          dispatchedVarsRef.current.set(presetId, { ...curDispatched, [varKey]: prevVal });
          setPresets(prev => prev.map(p => p.id === presetId ? { ...p, variables: { ...p.variables, [varKey]: prevVal } } : p));
        } else {
          void loadPresets();
        }
      }
    }
  };

  const toggleEnabled = async (preset: RisuPromptPresetSummary) => {
    await task.run(async () => {
      await api<RisuPromptPresetSummary>(`/api/llm/risu-presets/${preset.id}`, 'PATCH', { enabled: !preset.enabled });
      await loadPresets(preset.id);
      onChanged?.();
    });
  };

  const deletePreset = async (presetId: string) => {
    await task.run(async () => {
      await api(`/api/llm/risu-presets/${presetId}`, 'DELETE');
      await loadPresets();
      onChanged?.();
    });
  };

  return <section className={`form-section risu-preset-section ${compact ? 'compact' : ''}`}>
    <div className="section-heading">
      <h3>RisuAI 프롬프트 프리셋 (.risup) &amp; 변수 컨트롤러</h3>
      <div className="button-row">
        <input
          ref={fileRef}
          className="visually-hidden"
          type="file"
          accept=".risup,.risupreset,.json"
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void handleImport(file);
          }}
        />
        <Button variant="primary" busy={task.busy} disabled={locked} onClick={() => fileRef.current?.click()}>
          {locked ? <><LockKeyhole size={15} />외부 불러오기 잠금</> : <><FileUp size={15} />.risup 불러오기</>}
        </Button>
      </div>
    </div>
    {locked && (
      <div className="error-notice" role="status">
        <LockKeyhole size={16} aria-hidden="true" />
        <span>
          <strong>외부 RisuAI 프리셋 잠금:</strong> ‘외부 AI(MCP)가 내장 AI 에이전트를 호출할 수 있게 허용’이 켜져 있어 라이선스 보호를 위해 외부 <code>.risup</code> 불러오기·적용이 잠겼어요. <strong>기본 내장 프리셋</strong>은 그대로 사용할 수 있어요.
        </span>
      </div>
    )}
    <p className="field-hint">
      기본 내장 프리셋 또는 RisuAI <code>.risup</code> / <code>.risupreset</code> / <code>.json</code> 프리셋을 선택하고 변수·토글을 조절해 내장 AI 에이전트에 적용할 수 있어요.
    </p>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {presets.length > 0 && (
      <div className="risu-preset-list">
        {presets.map(preset => {
          const itemLocked = locked && !preset.builtin;
          return (
            <div key={preset.id} className={`risu-preset-item ${selectedId === preset.id ? 'selected' : ''} ${preset.enabled && !itemLocked ? 'enabled' : ''} ${itemLocked ? 'locked' : ''}`}>
              <button type="button" className="risu-preset-select" disabled={itemLocked} onClick={() => setSelectedId(preset.id)}>
                <strong>
                  {preset.name}
                  {preset.builtin && <span className="tag accent" style={{ marginLeft: '6px' }}>기본 내장</span>}
                  {itemLocked && <span className="tag" style={{ marginLeft: '6px' }}>MCP 허용으로 잠김</span>}
                </strong>
                <small>블록 {preset.blockCount}개 · 컨트롤 {preset.controls.filter(c => 'key' in c).length}개</small>
              </button>
              <Button
                variant={preset.enabled && !itemLocked ? 'primary' : 'default'}
                busy={task.busy}
                disabled={itemLocked}
                onClick={() => void toggleEnabled(preset)}
              >
                {itemLocked ? <><LockKeyhole size={14} />잠금됨</> : preset.enabled ? <><Check size={14} />적용 중</> : '적용하기'}
              </Button>
              {!preset.builtin && (
                <IconButton label={`${preset.name} 삭제`} disabled={itemLocked} onClick={() => void deletePreset(preset.id)}>
                  <Trash2 size={15} />
                </IconButton>
              )}
            </div>
          );
        })}
      </div>
    )}

    {selected && (!locked || selected.builtin) && (
      <div className="risu-controller-box">
        <button
          type="button"
          className="risu-controller-toggle"
          aria-expanded={controllerOpen}
          onClick={() => setControllerOpen(v => !v)}
        >
          <span><SlidersHorizontal size={14} /><strong>{selected.name}</strong> 변수·토글 컨트롤러 ({controlCount}개)</span>
          {controllerOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {controllerOpen && (sections.length === 0 ? (
          <p className="field-hint" style={{ margin: 0 }}>이 프리셋에는 조절 가능한 변수·토글 컨트롤이 없어요.</p>
        ) : (
          <div className="risu-sections">
            {sections.map((sec, sIdx) => {
              const content = (
                <div className="risu-controls-grid">
                  {sec.items.map((ctrl, idx) => {
                    if (ctrl.kind === 'divider') {
                      return <div key={`div-${idx}`} className="risu-divider">{ctrl.label}</div>;
                    }
                    const varKey = `toggle_${ctrl.key}`;
                    const curVal = selected.variables[varKey] ?? (ctrl.kind === 'text' ? '' : '0');
                    if (ctrl.kind === 'boolean') {
                      return (
                        <Toggle
                          key={`${selected.id}:${ctrl.key}`}
                          label={ctrl.label}
                          checked={curVal === '1' || curVal === 'true'}
                          onChange={checked => void updateVariable(varKey, checked ? '1' : '0')}
                        />
                      );
                    }
                    if (ctrl.kind === 'select') {
                      return (
                        <Field key={`${selected.id}:${ctrl.key}`} label={ctrl.label}>
                          <select value={curVal} onChange={event => void updateVariable(varKey, event.target.value)}>
                            {ctrl.options.map((opt, optIdx) => (
                              <option key={`${ctrl.key}-${optIdx}`} value={String(optIdx)}>{opt}</option>
                            ))}
                          </select>
                        </Field>
                      );
                    }
                    return (
                      <Field key={`${selected.id}:${ctrl.key}`} label={ctrl.label}>
                        <input
                          value={curVal}
                          onChange={event => {
                            const value = event.target.value;
                            pendingTextRef.current.set(`${selected.id}:${varKey}`, { presetId: selected.id, varKey, value });
                            setPresets(prev => prev.map(p => p.id === selected.id ? { ...p, variables: { ...p.variables, [varKey]: value } } : p));
                          }}
                          onBlur={event => {
                            pendingTextRef.current.delete(`${selected.id}:${varKey}`);
                            const prevDispatched = dispatchedVarsRef.current.get(selected.id)?.[varKey]
                              ?? savedVarsRef.current.get(selected.id)?.[varKey]
                              ?? '';
                            if (event.target.value !== prevDispatched) void updateVariable(varKey, event.target.value);
                          }}
                          placeholder={ctrl.label}
                        />
                      </Field>
                    );
                  })}
                </div>
              );
              if (sec.title) {
                return (
                  <details key={`sec-${sIdx}`} className="risu-group" open={sIdx <= 1}>
                    <summary>{sec.title}</summary>
                    {content}
                  </details>
                );
              }
              return <div key={`sec-${sIdx}`} className="risu-ungrouped">{content}</div>;
            })}
          </div>
        ))}
      </div>
    )}
  </section>;
}
