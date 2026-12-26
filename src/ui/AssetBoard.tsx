import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownToLine, Check, Circle, CircleCheck, Copy, ExternalLink, History, ImagePlus, ListChecks, LoaderCircle, Paintbrush, Play, SlidersHorizontal, Trash2, X, ZoomIn } from 'lucide-react';
import type { Asset, Preset, Project, StudioState } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, useTask } from './components';
import { makeCodexRepairRequest } from '../shared/codex-request';
import { isOutdatedAsset } from './DesignPanel';
import { jobLabels } from './StudioDialogs';
import { clickSelection, intersectingIds, marqueeSelection, selectionRect, type SelectionRect } from './assetSelection';
import type { GeneratePayload, RequestGenerateFn } from './App';
import { HistoryModal, LightboxModal } from './HistoryModal';

type QuickMenu = { x: number; y: number; presetIds: string[]; assetIds: string[] };
type Drag = { pointerId: number; start: { x: number; y: number }; client: { x: number; y: number }; base: Set<string>; mode: 'replace' | 'add' | 'toggle'; moved: boolean };
type Props = {
  project: Project; presets: Preset[]; state: StudioState; inspectedId: string;
  tileSize?: 'sm' | 'md' | 'lg';
  unseenAssetIds?: Set<string>;
  onMarkAssetSeen?: (assetId: string) => void;
  syncedPresetIds?: string[] | null;
  onPresetSelectionChange?: (presetIds: string[]) => void;
  onRequestGenerate: RequestGenerateFn;
  onInspect: (id: string) => void; onEdit: (asset: Asset) => void; onExport: (assetIds: string[]) => void;
  onAssetSelectionChange: (assetIds: string[]) => void; refresh: () => Promise<void>;
};

export function AssetBoard({ project, presets, state, inspectedId, tileSize = 'md', unseenAssetIds, onMarkAssetSeen, syncedPresetIds, onPresetSelectionChange, onRequestGenerate, onInspect, onEdit, onExport, onAssetSelectionChange, refresh }: Props) {
  const grid = useRef<HTMLDivElement>(null), selection = useRef(new Set<string>()), anchor = useRef<string | null>(null);
  const drag = useRef<Drag | null>(null), suppressClickUntil = useRef(0);
  const [selected, setSelected] = useState<Set<string>>(new Set()), [marquee, setMarquee] = useState<SelectionRect | null>(null), [menu, setMenu] = useState<QuickMenu | null>(null);
  const [historyPresetId, setHistoryPresetId] = useState<string | null>(null);
  const [lightboxPresetId, setLightboxPresetId] = useState<string | null>(null);
  const [notice, setNotice] = useState(''); const task = useTask(refresh);
  const [confirmDeletePresets, setConfirmDeletePresets] = useState<string[] | null>(null);
  const [copyFallback, setCopyFallback] = useState<string | null>(null), [copying, setCopying] = useState(false), [generating, setGenerating] = useState(false);
  const onSelection = useRef(onAssetSelectionChange); onSelection.current = onAssetSelectionChange;
  const onPresetSel = useRef(onPresetSelectionChange); onPresetSel.current = onPresetSelectionChange;
  const displayedIds = presets.map(preset => preset.id), displayedKey = displayedIds.join(',');
  const assetMap = new Map(state.assets.map(asset => [asset.id, asset]));
  const selectedPresets = presets.filter(preset => selected.has(preset.id));
  const selectedAssetIds = selectedPresets.flatMap(preset => preset.resultAssetId && assetMap.has(preset.resultAssetId) ? [preset.resultAssetId] : []);
  const assetSelectionKey = selectedAssetIds.join(',');
  const generatable = (ids: string[]) => ids.length > 0 && ids.every(id => {
    const preset = project.presets.find(item => item.id === id); return preset?.enabled && !!preset.prompt.trim() && (preset.detachCharacterDesign || !!project.characterTags.trim());
  });
  function updateSelection(next: Set<string>) { selection.current = next; setSelected(next); onPresetSel.current?.([...next]); }
  useEffect(() => {
    if (!syncedPresetIds) return;
    const next = new Set(syncedPresetIds.filter(id => displayedIds.includes(id)));
    selection.current = next;
    setSelected(next);
  }, [syncedPresetIds, displayedKey]);
  useEffect(() => { onSelection.current(assetSelectionKey ? assetSelectionKey.split(',') : []); }, [assetSelectionKey]);
  useEffect(() => () => { onSelection.current([]); onPresetSel.current?.([]); }, []);
  useEffect(() => {
    const allowed = new Set(displayedIds), next = new Set([...selection.current].filter(id => allowed.has(id)));
    if (next.size !== selection.current.size) updateSelection(next);
    setMenu(null);
  }, [displayedKey]);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse' || event.button !== 0 || task.busy) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, label, a, textarea, select') || (target.closest('button') && !target.closest('.asset-image'))) return;
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = { pointerId: event.pointerId, start: { x: event.clientX - rect.left, y: event.clientY - rect.top }, client: { x: event.clientX, y: event.clientY }, base: new Set(selection.current), mode: event.ctrlKey || event.metaKey ? 'toggle' : event.shiftKey ? 'add' : 'replace', moved: false };
    setMenu(null);
    if (target === event.currentTarget) event.currentTarget.focus({ preventScroll: true });
  }
  useEffect(() => {
    function move(event: globalThis.PointerEvent) {
      const pending = drag.current, element = grid.current;
      if (!pending || !element || event.pointerId !== pending.pointerId) return;
      if (!pending.moved && Math.hypot(event.clientX - pending.client.x, event.clientY - pending.client.y) < 6) return;
      if (!pending.moved) { pending.moved = true; element.focus({ preventScroll: true }); }
      event.preventDefault();
      const box = element.getBoundingClientRect();
      const end = { x: Math.max(0, Math.min(box.width, event.clientX - box.left)), y: Math.max(0, Math.min(box.height, event.clientY - box.top)) };
      const rectangle = selectionRect(pending.start, end);
      const tiles = [...element.querySelectorAll<HTMLElement>('[data-preset-id]')].map(tile => { const bounds = tile.getBoundingClientRect(); return { id: tile.dataset.presetId!, rect: { x: bounds.left - box.left, y: bounds.top - box.top, width: bounds.width, height: bounds.height } }; });
      updateSelection(marqueeSelection(pending.base, intersectingIds(rectangle, tiles), pending.mode)); setMarquee(rectangle);
    }
    function end(event: globalThis.PointerEvent) {
      if (!drag.current || event.pointerId !== drag.current.pointerId) return;
      if (drag.current.moved) { suppressClickUntil.current = Date.now() + 250; anchor.current = [...selection.current][0] ?? null; }
      drag.current = null; setMarquee(null);
    }
    function cancel() { drag.current = null; setMarquee(null); setMenu(null); }
    window.addEventListener('pointermove', move, { passive: false }); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end); window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); window.removeEventListener('blur', cancel); };
  }, []);
  function inspect(event: MouseEvent<HTMLButtonElement>, preset: Preset) {
    if (Date.now() < suppressClickUntil.current) return;
    if (preset.resultAssetId) onMarkAssetSeen?.(preset.resultAssetId);
    const toggle = event.ctrlKey || event.metaKey;
    updateSelection(clickSelection(displayedIds, selection.current, preset.id, anchor.current, toggle, event.shiftKey));
    if (!event.shiftKey) anchor.current = preset.id;
    if (!toggle && !event.shiftKey) onInspect(preset.id);
  }
  function showMenu(x: number, y: number, presetId?: string) {
    let next = selection.current;
    if (presetId && !next.has(presetId)) { next = new Set([presetId]); updateSelection(next); anchor.current = presetId; }
    const ids = presets.filter(preset => next.has(preset.id)).map(preset => preset.id);
    const assets = presets.filter(preset => next.has(preset.id)).flatMap(preset => preset.resultAssetId && assetMap.has(preset.resultAssetId) ? [preset.resultAssetId] : []);
    setMenu({ x, y, presetIds: ids, assetIds: assets });
  }
  function contextMenu(event: MouseEvent<HTMLDivElement>) {
    event.preventDefault(); const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-preset-id]');
    showMenu(event.clientX, event.clientY, tile?.dataset.presetId);
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('input:not([type="checkbox"]), textarea, select, [contenteditable=true]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); updateSelection(new Set(displayedIds)); return; }
    if (event.key === 'Escape') { event.preventDefault(); setMenu(null); drag.current = null; setMarquee(null); updateSelection(new Set()); return; }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-preset-id]') ?? grid.current?.querySelector<HTMLElement>(`[data-preset-id="${selectedPresets[0]?.id ?? inspectedId}"]`);
      const box = (tile ?? grid.current)!.getBoundingClientRect(); showMenu(box.left + 20, box.top + 24, tile?.dataset.presetId); return;
    }
    if (event.key === 'Delete' && selectedAssetIds.length && !task.busy) { event.preventDefault(); void removeImages(selectedAssetIds); }
  }
  async function generate(ids: string[]) {
    if (generating || task.busy) return;
    setMenu(null); setNotice(''); setGenerating(true);
    try {
      await onRequestGenerate({ projectIds: [project.id], presetIds: ids, force: true }, result => {
        setNotice(`${result.queued}개 프리셋을 생성 대기열에 추가했어요.`);
      });
    } finally {
      setGenerating(false);
    }
  }
  async function addToReferences(ids: string[]) {
    setMenu(null); setNotice(''); if (!ids.length) return;
    await task.run(async () => {
      const result = await api<{ added: number }>(`/api/projects/${project.id}/references/from-assets`, 'POST', { assetIds: ids });
      setNotice(`${result.added}개 이미지를 레퍼런스에 추가했어요! 상단 ‘레퍼런스’ 버튼에서 유형·강도를 조절할 수 있어요.`);
    });
  }
  async function removeImages(ids: string[]) {
    setMenu(null); setNotice(''); if (!ids.length) return;
    await task.run(async () => { const result = await api<{ count: number }>('/api/assets/delete', 'POST', { assetIds: ids }); setNotice(`${result.count}개 이미지를 삭제했어요. 감정 프리셋은 유지돼요.`); });
  }
  async function removePresets(ids: string[]) {
    setMenu(null); setNotice(''); setConfirmDeletePresets(null); if (!ids.length) return;
    await task.run(async () => {
      const result = await api<{ deleted: number }>(`/api/projects/${project.id}/presets/delete`, 'POST', { presetIds: ids });
      updateSelection(new Set());
      setNotice(`프리셋 ${result.deleted}개를 삭제했어요. 실수했다면 상단 ‘롤백’에서 바로 되돌릴 수 있어요.`);
    });
  }
  function exportImages(ids: string[]) { setMenu(null); onExport(ids); }
  function editImage(assetId: string) { const asset = assetMap.get(assetId); setMenu(null); if (asset) { onMarkAssetSeen?.(asset.id); onEdit(asset); } }
  async function requestCodex(ids: string[]) {
    setMenu(null); setNotice(''); setCopying(true);
    try {
      const request = makeCodexRepairRequest(project, state.assets, ids);
      try {
        await navigator.clipboard.writeText(request.text);
        setNotice(`이미지 ${request.count}개의 수정 요청을 복사했어요. Codex 채팅에 붙여넣어 보내세요.`);
      } catch { setCopyFallback(request.text); }
    } catch (error) { task.setError(error instanceof Error ? error.message : '수정 요청문을 만들지 못했어요.'); }
    finally { setCopying(false); }
  }
  return <div className="asset-board">
    {selected.size > 0 && <div className="selection-actions" role="toolbar" aria-label="선택한 에셋 작업">
      <div className="selection-summary">
        <strong>{selected.size}개 선택됨</strong>
        {selectedAssetIds.length !== selected.size && <span className="muted">이미지 {selectedAssetIds.length}개</span>}
        <button className="selection-clear" onClick={() => updateSelection(new Set())}><X size={13} />해제</button>
      </div>
      <div className="selection-buttons">
        <Button variant="ghost" busy={task.busy || generating} disabled={!generatable([...selected])} onClick={() => void generate([...selected])}><Play size={14} />선택 생성</Button>
        <Button variant="ghost" busy={task.busy} disabled={!selectedAssetIds.length} onClick={() => void addToReferences(selectedAssetIds)}><ImagePlus size={14} />레퍼런스에 추가</Button>
        <Button variant="ghost" disabled={!selectedAssetIds.length} onClick={() => exportImages(selectedAssetIds)}><ArrowDownToLine size={14} />WebP 내보내기</Button>
        <Button variant="ghost" busy={copying} disabled={!selectedAssetIds.length || task.busy} title="선택한 이미지의 수정 요청문을 복사해요. Codex 채팅에 붙여넣어 보내세요." onClick={() => void requestCodex(selectedAssetIds)}><Copy size={14} />Codex 수정</Button>
        <Button variant="danger" busy={task.busy} disabled={!selectedAssetIds.length} onClick={() => void removeImages(selectedAssetIds)}><Trash2 size={14} />이미지 삭제</Button>
        <Button variant="danger" busy={task.busy} disabled={!selected.size} onClick={() => setConfirmDeletePresets([...selected])}><Trash2 size={14} />선택 프리셋 삭제 ({selected.size})</Button>
      </div>
    </div>}
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />{notice && <p className="selection-notice" role="status">{notice}</p>}
    <div ref={grid} className={`asset-grid size-${tileSize} ${marquee ? 'marquee-active' : ''}`} tabIndex={0} aria-label="감정 프리셋 선택 영역" onPointerDown={startDrag} onDragStart={event => event.preventDefault()} onContextMenu={contextMenu} onKeyDown={keyDown} onClickCapture={event => { if (Date.now() < suppressClickUntil.current) { event.preventDefault(); event.stopPropagation(); } }} onClick={event => { if (event.target === event.currentTarget && Date.now() >= suppressClickUntil.current) updateSelection(new Set()); }}>
      {presets.map(preset => { const asset = preset.resultAssetId ? assetMap.get(preset.resultAssetId) : undefined; const isNewImage = Boolean(asset && unseenAssetIds?.has(asset.id)); const job = state.jobs.find(current => current.projectId === project.id && current.presetId === preset.id && ['queued', 'running', 'waiting'].includes(current.status)); return <article data-preset-id={preset.id} className={`asset-tile ${inspectedId === preset.id ? 'selected' : ''} ${selected.has(preset.id) ? 'multi-selected' : ''} ${!preset.enabled ? 'disabled-preset' : ''}`} key={preset.id}>
        <button className={`asset-image ${asset ? 'has-image' : ''}`} aria-label={`${preset.label} 프리셋 편집 (더블클릭: 이전 이미지 보기)`} onClick={event => inspect(event, preset)} onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); if (preset.resultAssetId) onMarkAssetSeen?.(preset.resultAssetId); setHistoryPresetId(preset.id); }}>{asset ? <img draggable={false} src={asset.url} alt={`${project.name} ${preset.label}`} width={asset.width} height={asset.height} loading="lazy" /> : <span className="asset-placeholder"><span className="slot-number">{String(project.presets.indexOf(preset) + 1).padStart(2, '0')}</span><ImagePlus size={23} strokeWidth={1.2} /><span>{job ? jobLabels[job.status] : preset.suppressed ? '직접 생성 대기' : !preset.prompt.trim() ? '감정 설계 대기' : (!preset.detachCharacterDesign && !project.characterTags.trim()) ? '외형 설계 대기' : '아직 이미지가 없어요'}</span></span>}{asset && isOutdatedAsset(asset, project, preset) && <span className="tile-design-old">이전 디자인 결과</span>}{job && asset && <span className="tile-job"><LoaderCircle size={12} className={state.paused ? '' : 'spin'} />{jobLabels[job.status]}</span>}</button>
        {isNewImage && <span className="asset-new-dot" aria-label="새로 출력된 이미지" title="새로 출력된 이미지" />}
        {asset && <button type="button" className="asset-zoom-btn" aria-label={`${preset.label} 크게 보기`} title="크게 보기" onClick={event => { event.stopPropagation(); onMarkAssetSeen?.(asset.id); setLightboxPresetId(preset.id); }}><ZoomIn size={14} /></button>}
        <label className="asset-select" title="프리셋 선택"><input type="checkbox" checked={selected.has(preset.id)} onChange={event => { const next = new Set(selection.current); if (event.target.checked) next.add(preset.id); else next.delete(preset.id); anchor.current = preset.id; updateSelection(next); }} aria-label={`${preset.label} 프리셋 선택`} /><span><Check size={12} /></span></label>
        <div className="asset-caption"><button onClick={event => inspect(event, preset)} onDoubleClick={() => setHistoryPresetId(preset.id)}><strong>{preset.label}</strong><span>{preset.key}{preset.detachCharacterDesign ? ' · 독립' : ''}{preset.width && preset.height ? ` · ${preset.width}×${preset.height}` : ''}{preset.seed != null ? ' · 🔒' : ''}</span></button><span className={`asset-state ${asset ? 'complete' : ''}`}>{asset ? <CircleCheck size={14} /> : job ? <LoaderCircle size={14} className={state.paused ? '' : 'spin'} /> : <Circle size={12} />}<span className="visually-hidden">{asset ? '생성 완료' : job ? jobLabels[job.status] : '미생성'}</span></span></div>
      </article>; })}{marquee && <div className="asset-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} aria-hidden="true" />}
    </div>
    {menu && <AssetQuickMenu menu={menu} onClose={() => setMenu(null)} onEscape={() => grid.current?.focus({ preventScroll: true })}>
      <div className="quick-menu-title">프리셋 {menu.presetIds.length}개 · 이미지 {menu.assetIds.length}개</div>
      {menu.presetIds.length === 1 && menu.assetIds.length === 1 && <button role="menuitem" onClick={() => { if (menu.assetIds[0]) onMarkAssetSeen?.(menu.assetIds[0]); setLightboxPresetId(menu.presetIds[0]!); setMenu(null); }}><ZoomIn size={16} />이미지 크게 보기</button>}
      {menu.presetIds.length === 1 && <button role="menuitem" onClick={() => { if (menu.assetIds[0]) onMarkAssetSeen?.(menu.assetIds[0]); setHistoryPresetId(menu.presetIds[0]!); setMenu(null); }}><History size={16} />이전 이미지 기록 보기</button>}
      <button role="menuitem" disabled={task.busy || !menu.assetIds.length} onClick={() => void addToReferences(menu.assetIds)}><ImagePlus size={16} />{menu.assetIds.length > 1 ? `선택 이미지 ${menu.assetIds.length}개를 레퍼런스에 추가` : '이 이미지를 레퍼런스에 추가'}</button>
      <button role="menuitem" disabled={copying || task.busy || !menu.assetIds.length} onClick={() => void requestCodex(menu.assetIds)}><Copy size={16} />Codex에 수정 요청 복사</button>
      <button role="menuitem" disabled={task.busy || !generatable(menu.presetIds)} onClick={() => void generate(menu.presetIds)}><Play size={16} />선택 프리셋 생성·재생성</button>
      {menu.presetIds.length > 0 && !generatable(menu.presetIds) && <p className="quick-menu-hint">외형·감정 태그가 있고 활성화된 프리셋만 생성할 수 있어요.</p>}
      <button role="menuitem" disabled={menu.presetIds.length !== 1} onClick={() => { onInspect(menu.presetIds[0]!); setMenu(null); }}><SlidersHorizontal size={16} />프리셋 편집</button>
      <button role="menuitem" disabled={menu.presetIds.length !== 1 || menu.assetIds.length !== 1} onClick={() => editImage(menu.assetIds[0]!)}><Paintbrush size={16} />이미지 편집</button>
      {menu.presetIds.length === 1 && menu.assetIds.length === 1 && <a role="menuitem" href={assetMap.get(menu.assetIds[0]!)?.url} target="_blank" rel="noreferrer" onClick={() => setMenu(null)}><ExternalLink size={16} />원본 열기</a>}
      <button role="menuitem" disabled={!menu.assetIds.length} onClick={() => exportImages(menu.assetIds)}><ArrowDownToLine size={16} />선택 이미지 WebP 내보내기</button>
      <div className="quick-menu-rule" />
      <button role="menuitem" onClick={() => { updateSelection(new Set(displayedIds)); setMenu(null); }}><ListChecks size={16} />현재 목록 전체 선택</button>
      <button role="menuitem" disabled={!menu.presetIds.length} onClick={() => { updateSelection(new Set()); setMenu(null); }}><X size={16} />선택 해제</button>
      <div className="quick-menu-rule" />
      <button role="menuitem" className="danger" disabled={task.busy || !menu.assetIds.length} onClick={() => void removeImages(menu.assetIds)}><Trash2 size={16} />이미지 {menu.assetIds.length}개 삭제 <kbd>Del</kbd></button>
      <p className="quick-menu-hint">이미지만 삭제하고 감정 프리셋은 유지해요.</p>
      <button role="menuitem" className="danger" disabled={task.busy || !menu.presetIds.length} onClick={() => { const ids = [...menu.presetIds]; setMenu(null); setConfirmDeletePresets(ids); }}><Trash2 size={16} />프리셋 슬롯 {menu.presetIds.length}개 삭제</button>
    </AssetQuickMenu>}
    {confirmDeletePresets && <Dialog title="프리셋 슬롯 삭제" subtitle={`선택한 프리셋 ${confirmDeletePresets.length}개의 슬롯과 프롬프트를 삭제할까요?`} onClose={() => setConfirmDeletePresets(null)} footer={<><Button onClick={() => setConfirmDeletePresets(null)}>취소</Button><Button variant="danger" busy={task.busy} onClick={() => void removePresets(confirmDeletePresets)}><Trash2 size={15} />프리셋 {confirmDeletePresets.length}개 삭제</Button></>}>
      <p className="field-hint">삭제 직전 상태는 자동으로 롤백 스냅샷에 저장되므로, 실수해도 상단 ‘롤백’ 버튼에서 언제든 복원할 수 있어요.</p>
    </Dialog>}
    {copyFallback !== null && <Dialog title="Codex에 요청" subtitle="클립보드에 접근할 수 없어 요청문을 표시했어요. 복사해서 Codex 채팅에 붙여넣어 보내세요." onClose={() => setCopyFallback(null)} footer={<><Button onClick={() => setCopyFallback(null)}>닫기</Button></>}>
      <label className="field"><span className="field-label">이미지 수정 요청문 · Ctrl/⌘+A 후 복사</span><textarea aria-label="Codex 이미지 수정 요청문" readOnly rows={14} value={copyFallback} onFocus={event => event.currentTarget.select()} /></label>
    </Dialog>}
    {historyPresetId && project.presets.some(p => p.id === historyPresetId) && (
      <HistoryModal
        project={project}
        preset={project.presets.find(p => p.id === historyPresetId)!}
        assets={state.assets}
        onClose={() => setHistoryPresetId(null)}
        onEdit={onEdit}
        refresh={refresh}
      />
    )}
    {lightboxPresetId && (() => {
      const lp = project.presets.find(p => p.id === lightboxPresetId);
      const la = lp?.resultAssetId ? assetMap.get(lp.resultAssetId) : undefined;
      return lp && la ? (
        <LightboxModal
          project={project}
          preset={lp}
          asset={la}
          onClose={() => setLightboxPresetId(null)}
          onOpenHistory={() => setHistoryPresetId(lp.id)}
        />
      ) : null;
    })()}
  </div>;
}

function AssetQuickMenu({ menu, children, onClose, onEscape }: { menu: QuickMenu; children: ReactNode; onClose: () => void; onEscape: () => void }) {
  const element = useRef<HTMLDivElement>(null); const [position, setPosition] = useState({ x: menu.x, y: menu.y });
  useLayoutEffect(() => { const box = element.current!.getBoundingClientRect(); setPosition({ x: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), y: Math.max(8, Math.min(menu.y, window.innerHeight - box.height - 8)) }); element.current?.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true }); }, [menu]);
  useEffect(() => {
    const closeOutside = (event: globalThis.PointerEvent) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    const closeScroll = (event: Event) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', closeOutside); window.addEventListener('resize', onClose); document.addEventListener('scroll', closeScroll, true);
    return () => { document.removeEventListener('pointerdown', closeOutside); window.removeEventListener('resize', onClose); document.removeEventListener('scroll', closeScroll, true); };
  }, [onClose]);
  return createPortal(<div ref={element} role="menu" aria-label="에셋 빠른 도구" className="asset-quick-menu" style={{ left: position.x, top: position.y }} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); onEscape(); }
    else if (event.key === 'Tab') onClose();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const items = [...element.current!.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')]; const current = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[next]?.focus();
    }
  }}>{children}</div>, document.body);
}
