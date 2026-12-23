import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, History, Play, RotateCcw, Trophy, Undo2, X } from 'lucide-react';
import type { Asset, Preset, Project } from '../shared/types';
import { api } from './api';
import type { RequestGenerateFn } from './App';
import { Button, Dialog, EmptyState, ErrorNotice, useTask } from './components';

export function ReviewWorldcupModal({ project, assets, initialRejectedIds, onSyncRejected, onMarkAssetSeen, onRequestGenerate, onClose, refresh }: {
  project: Project;
  assets: Asset[];
  initialRejectedIds: string[];
  onSyncRejected: (presetIds: string[]) => void;
  onMarkAssetSeen?: (assetId: string) => void;
  onRequestGenerate: RequestGenerateFn;
  onClose: () => void;
  refresh: () => Promise<void>;
}) {
  const assetMap = useMemo(() => new Map(assets.map(a => [a.id, a])), [assets]);
  const items = useMemo(() => project.presets.flatMap(preset => {
    const asset = preset.resultAssetId ? assetMap.get(preset.resultAssetId) : undefined;
    return asset ? [{ preset, asset }] : [];
  }), [project.presets, assetMap]);

  const [index, setIndex] = useState(0);
  const [finished, setFinished] = useState(false);
  const [compareMode, setCompareMode] = useState<'prev-preset' | 'prev-history'>('prev-preset');
  const [rejected, setRejected] = useState<Set<string>>(() => new Set(initialRejectedIds.filter(id => items.some(item => item.preset.id === id))));
  const [approved, setApproved] = useState<Set<string>>(new Set());
  const [undoStack, setUndoStack] = useState<Array<{ index: number; finished: boolean; rejected: string[]; approved: string[] }>>([]);
  const task = useTask(refresh);

  useEffect(() => {
    if (index >= items.length && items.length > 0) setIndex(items.length - 1);
  }, [items.length, index]);

  useEffect(() => {
    const validIds = new Set(items.map(i => i.preset.id));
    setApproved(prev => {
      const next = new Set([...prev].filter(id => validIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
    const nextRejected = [...rejected].filter(id => validIds.has(id));
    if (nextRejected.length !== rejected.size) {
      setRejected(new Set(nextRejected));
      onSyncRejected(nextRejected);
    }
  }, [items]);

  const current = items[index];
  useEffect(() => {
    if (current?.asset.id) onMarkAssetSeen?.(current.asset.id);
  }, [current?.asset.id, onMarkAssetSeen]);
  const prevPresetItem = useMemo(() => {
    for (let i = index - 1; i >= 0; i--) {
      const candidate = items[i];
      if (candidate && !rejected.has(candidate.preset.id)) return candidate;
    }
    return items.find((item, i) => i !== index && !rejected.has(item.preset.id));
  }, [items, index, rejected]);
  const prevHistoryAsset = useMemo(() => {
    if (!current) return undefined;
    return assets
      .filter(a => a.projectId === project.id && a.presetId === current.preset.id && a.id !== current.asset.id && a.kind !== 'reference')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }, [assets, project.id, current]);

  function updateRejected(next: Set<string>) {
    setRejected(next);
    onSyncRejected([...next]);
  }

  function undoLastDecision() {
    if (!undoStack.length) return;
    const prev = undoStack[undoStack.length - 1]!;
    setUndoStack(stack => stack.slice(0, -1));
    setApproved(new Set(prev.approved));
    updateRejected(new Set(prev.rejected));
    setIndex(prev.index);
    setFinished(prev.finished);
  }

  function decide(accept: boolean) {
    if (!current) return;
    setUndoStack(stack => [...stack.slice(-99), { index, finished, rejected: [...rejected], approved: [...approved] }]);
    const id = current.preset.id;
    const nextRejected = new Set(rejected);
    const nextApproved = new Set(approved);
    if (accept) {
      nextRejected.delete(id);
      nextApproved.add(id);
    } else {
      nextApproved.delete(id);
      nextRejected.add(id);
    }
    setApproved(nextApproved);
    updateRejected(nextRejected);
    if (index + 1 < items.length) {
      setIndex(index + 1);
    } else {
      setFinished(true);
    }
  }

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const onInteractive = Boolean(target?.closest('button, a, summary'));
      if (event.key.toLowerCase() === 'z') {
        if (undoStack.length) { event.preventDefault(); undoLastDecision(); return; }
      }
      if (finished || !current) return;
      if (event.key === 'ArrowLeft') { event.preventDefault(); setIndex(i => Math.max(0, i - 1)); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); setIndex(i => Math.min(items.length - 1, i + 1)); }
      else if ((event.key === ' ' || event.key === 'Enter') && !onInteractive) { event.preventDefault(); decide(true); }
      else if (event.key.toLowerCase() === 'o') { event.preventDefault(); decide(true); }
      else if (event.key === 'Backspace' || event.key.toLowerCase() === 'x') { event.preventDefault(); decide(false); }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  async function regenerateRejected() {
    const ids = [...rejected];
    if (!ids.length) return;
    await task.run(async () => {
      const ok = await onRequestGenerate({ projectIds: [project.id], presetIds: ids, force: true });
      if (ok !== false) onClose();
    });
  }

  if (!items.length) {
    return <Dialog title="승낙·거절 월드컵" onClose={onClose} footer={<Button onClick={onClose}>닫기</Button>}>
      <EmptyState icon={<Trophy size={28} />} title="검수할 완성 이미지가 아직 없어요">먼저 프리셋 이미지를 생성한 뒤 월드컵 검수를 시작해 보세요.</EmptyState>
    </Dialog>;
  }

  const showHistoryOnLeft = compareMode === 'prev-history' && !!prevHistoryAsset;

  return <Dialog
    className="worldcup-dialog"
    title={`${project.name} · 에셋 검수 월드컵`}
    subtitle={`그림체 통일감과 손·구도 찐빠를 큰 화면으로 비교하세요. 거절한 프리셋은 자동으로 선택되어 바로 재생성할 수 있어요. (${finished ? '검수 완료' : `${index + 1} / ${items.length}`} · 승낙 ${approved.size} · 거절 ${rejected.size})`}
    onClose={onClose}
    footer={<>
      <span className="worldcup-shortcuts muted">단축키: ←/→ 이동 · Space/O 승낙 · Backspace/X 거절 · Z 뒤로가기</span>
      <Button variant="ghost" disabled={undoStack.length === 0} onClick={undoLastDecision}><Undo2 size={15} />뒤로가기</Button>
      <Button onClick={onClose}>{rejected.size > 0 ? `거절 ${rejected.size}개 선택 유지하고 닫기` : '닫기'}</Button>
      <Button variant="primary" busy={task.busy} disabled={rejected.size === 0} onClick={() => void regenerateRejected()}><Play size={15} />거절한 {rejected.size}개 바로 재생성</Button>
    </>}
  >
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {finished ? <div className="worldcup-summary">
      <Trophy size={36} className="worldcup-trophy" />
      <h2>검수를 모두 마쳤어요!</h2>
      <p>전체 {items.length}개 중 <strong>승낙 {approved.size}개</strong> · <strong>거절 {rejected.size}개</strong></p>
      {rejected.size > 0 ? <>
        <div className="worldcup-rejected-chips">
          {items.filter(item => rejected.has(item.preset.id)).map(item => (
            <button key={item.preset.id} className="design-chip" onClick={() => { setIndex(items.indexOf(item)); setFinished(false); }}>
              <span>{item.preset.label}</span><X size={12} />
            </button>
          ))}
        </div>
        <p className="muted">거절한 프리셋들이 에셋 보드에 자동 선택되었어요. 아래 ‘거절한 {rejected.size}개 바로 재생성’을 누르거나 닫아서 수정할 수 있어요.</p>
      </> : <p className="muted">모든 이미지가 통일감 있게 잘 나왔어요!</p>}
      <div className="button-row">
        {undoStack.length > 0 && <Button onClick={undoLastDecision}><Undo2 size={15} />직전 선택 뒤로가기</Button>}
        <Button onClick={() => { setIndex(0); setFinished(false); }}><RotateCcw size={15} />처음부터 다시 보기</Button>
      </div>
    </div> : current && <>
      <div className="worldcup-topbar">
        <div className="worldcup-nav">
          <Button variant="ghost" disabled={undoStack.length === 0} onClick={undoLastDecision}><Undo2 size={15} />뒤로가기</Button>
          <Button variant="ghost" disabled={index === 0} onClick={() => setIndex(i => Math.max(0, i - 1))}><ChevronLeft size={16} />이전</Button>
          <span className="mono">{index + 1} / {items.length}</span>
          <Button variant="ghost" disabled={index >= items.length - 1} onClick={() => setIndex(i => Math.min(items.length - 1, i + 1))}>다음<ChevronRight size={16} /></Button>
        </div>
        {prevHistoryAsset && <div className="worldcup-compare-switch">
          <button className={compareMode === 'prev-preset' ? 'active' : ''} onClick={() => setCompareMode('prev-preset')}>직전 감정과 통일감 비교</button>
          <button className={compareMode === 'prev-history' ? 'active' : ''} onClick={() => setCompareMode('prev-history')}><History size={13} />이 감정의 이전 생성본 비교</button>
        </div>}
      </div>

      <div className="worldcup-stage">
        <div className="worldcup-pane reference-pane">
          <div className="worldcup-pane-header">
            <span className="tag">{showHistoryOnLeft ? '이 프리셋의 이전 생성본' : '통일감 기준 프리셋'}</span>
            <strong>{showHistoryOnLeft ? `${current.preset.label} (이전 버전)` : prevPresetItem ? `${prevPresetItem.preset.label} (${prevPresetItem.preset.key})` : '비교 대상 없음'}</strong>
          </div>
          <div className="worldcup-image-box">
            {showHistoryOnLeft && prevHistoryAsset ? (
              <img src={prevHistoryAsset.url} alt="이전 생성본" width={prevHistoryAsset.width} height={prevHistoryAsset.height} />
            ) : prevPresetItem ? (
              <img src={prevPresetItem.asset.url} alt={prevPresetItem.preset.label} width={prevPresetItem.asset.width} height={prevPresetItem.asset.height} />
            ) : <span className="muted">비교할 이전 이미지가 없어요</span>}
          </div>
          {showHistoryOnLeft && prevHistoryAsset && <div className="worldcup-pane-foot">
            <Button busy={task.busy} onClick={() => void task.run(() => api(`/api/assets/${prevHistoryAsset.id}/select`, 'POST'))}><Check size={14} />이 이전 버전으로 바로 교체</Button>
          </div>}
        </div>

        <div className={`worldcup-pane current-pane ${rejected.has(current.preset.id) ? 'is-rejected' : approved.has(current.preset.id) ? 'is-approved' : ''}`}>
          <div className="worldcup-pane-header">
            <span className="tag accent">현재 검수 중</span>
            <strong>{current.preset.label} <span className="mono muted">({current.preset.key})</span></strong>
            <span className="mono muted">{current.asset.width}×{current.asset.height}{current.preset.framing ? ` · ${current.preset.framing}` : ''}</span>
          </div>
          <div className="worldcup-image-box">
            <img src={current.asset.url} alt={current.preset.label} width={current.asset.width} height={current.asset.height} />
          </div>
          <div className="worldcup-decision-bar">
            <Button className="worldcup-reject-btn" variant="danger" onClick={() => decide(false)}><X size={18} />거절 (재생성 선택)</Button>
            <Button className="worldcup-accept-btn" variant="primary" onClick={() => decide(true)}><Check size={18} />승낙 (통과)</Button>
          </div>
        </div>
      </div>
    </>}
  </Dialog>;
}
