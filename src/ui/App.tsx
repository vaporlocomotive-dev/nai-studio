import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, BellOff, BookOpen, Bot, ChevronRight, ExternalLink, FolderInput, FolderPlus, Images, Layers2, ListOrdered, LoaderCircle, LockKeyhole, Menu, Palette, PanelRightClose, PanelRightOpen, Pause, Play, Plus, RotateCcw, Search, SlidersHorizontal, Sparkles, Trash2, Trophy, X } from 'lucide-react';
import type { Asset, Preset, Project, ProjectFolder, Settings, StudioState, UpdateCheckResult } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, useTask } from './components';
import { SettingsDialog } from './SettingsDialog';
import { ExportDialog, ImportDialog, jobLabels, NewProjectDialog, QueueDialog } from './StudioDialogs';
import { ImageEditor } from './ImageEditor';
import { Inspector } from './Inspector';
import { useDesignState } from './DesignPanel';
import { AssetBoard } from './AssetBoard';
import { ProjectContextMenu, type ProjectMenuPosition } from './ProjectContextMenu';
import { FolderSidebar } from './FolderSidebar';
import { FolderDialog, MoveProjectDialog } from './FolderDialogs';
import { ReviewWorldcupModal } from './ReviewWorldcupModal';
import { isSkipReferenceAnlasConfirm, ReferenceAnlasConfirmDialog, ReferenceDialog, setSkipReferenceAnlasConfirm } from './ReferenceDialog';
import { RollbackDialog, type RollbackTab } from './RollbackDialog';
import { AgentDialog } from './AgentDialog';
import { applyThemeToDocument, getInitialTheme, type ThemeId } from './ThemePicker';

type Modal = 'new-project' | 'import' | 'export' | 'settings' | 'modules' | 'llm' | 'accounts' | 'integration' | 'backup' | 'queue' | 'new-preset' | 'worldcup' | 'references' | 'rollback' | 'agent' | null;
export type GeneratePayload = { projectIds?: string[]; presetIds?: string[]; force?: boolean };
export type RequestGenerateFn = (payload: GeneratePayload, onQueued?: (result: { queued: number; batchId: string | null }) => void) => Promise<boolean | void>;

function parseStateVersion(raw: string): { bootId: string; num: number } | null {
  const sep = raw.lastIndexOf(':');
  if (sep <= 0) return null;
  const num = Number(raw.slice(sep + 1));
  if (!Number.isFinite(num)) return null;
  return { bootId: raw.slice(0, sep), num };
}

function isOlderVersion(candidate: string, current: string): boolean {
  const cand = parseStateVersion(candidate);
  const cur = parseStateVersion(current);
  if (!cand || !cur) return false;
  return cand.bootId === cur.bootId && cand.num < cur.num;
}

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStorage(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore storage errors */ }
}

export function App() {
  const [state, setState] = useState<StudioState | null>(null); const [connectionError, setConnectionError] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => readStorage('nai-studio-project') || '');
  const [selectedFolderId, setSelectedFolderId] = useState<string | null | undefined>(() => { const saved = readStorage('nai-studio-folder'); return saved === null ? undefined : saved === 'unfiled' ? null : saved; });
  const [folderEditor, setFolderEditor] = useState<ProjectFolder | 'new' | null>(null);
  const [movingProject, setMovingProject] = useState<{ project: Project; wasSelected: boolean } | null>(null);
  const [exportScope, setExportScope] = useState<'current' | 'folder' | 'selected'>('current');
  const [selectedPresetId, setSelectedPresetId] = useState<string>(''); const [selectedAssets, setSelectedAssets] = useState<Set<string>>(new Set());
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [syncedPresetIds, setSyncedPresetIds] = useState<string[] | null>(null);
  const [tileSize, setTileSize] = useState<'sm' | 'md' | 'lg'>(() => { const saved = readStorage('nai-studio-tile-size'); return saved === 'sm' || saved === 'lg' ? saved : 'md'; });
  const [theme, setTheme] = useState<ThemeId>(getInitialTheme);
  useEffect(() => { applyThemeToDocument(theme); }, [theme]);
  const [updateAlert, setUpdateAlert] = useState<(UpdateCheckResult & { zipAssetUrl?: string | null }) | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateDone, setUpdateDone] = useState<string | null>(null);
  const [modal, setModal] = useState<Modal>(null); const [editingAsset, setEditingAsset] = useState<Asset | null>(null);
  const [pendingGenerate, setPendingGenerate] = useState<{ payload: GeneratePayload; activeRefCount: number; onQueued?: (result: { queued: number; batchId: string | null }) => void } | null>(null);
  const [projectMenu, setProjectMenu] = useState<ProjectMenuPosition | null>(null);
  const [search, setSearch] = useState(''); const [filter, setFilter] = useState<'all' | 'ready' | 'empty' | 'new'>('all');
  const [sidebarOpen, setSidebarOpen] = useState(false); const [inspectorOpen, setInspectorOpen] = useState(() => window.matchMedia('(min-width: 80rem)').matches);
  const sidebarRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!sidebarOpen) return;
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    const firstFocusable = () => sidebar.querySelector<HTMLElement>('.sidebar-close')
      ?? [...sidebar.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .find(element => element.getClientRects().length > 0);
    firstFocusable()?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') { event.preventDefault(); setSidebarOpen(false); return; }
      if (event.key !== 'Tab') return;
      const focusables = [...sidebar.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(element => element.getClientRects().length > 0);
      if (!focusables.length) return;
      const first = focusables[0]!; const last = focusables[focusables.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || !sidebar.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const menuButton = document.querySelector<HTMLButtonElement>('.mobile-menu');
      if (menuButton && menuButton.getClientRects().length > 0) menuButton.focus({ preventScroll: true });
    };
  }, [sidebarOpen]);
  const stateVersionRef = useRef('');
  const refreshInFlightRef = useRef(0);
  const refresh = useCallback(async () => {
    refreshInFlightRef.current += 1;
    try {
      const verParam = stateVersionRef.current ? `?since=${encodeURIComponent(stateVersionRef.current)}` : '';
      const response = await fetch(`/api/state${verParam}`);
      if (!response.ok) throw new Error(`요청을 완료하지 못했어요. (${response.status})`);
      if (response.status !== 204) {
        const ver = response.headers.get('x-studio-state-version') || '';
        const next = await response.json() as StudioState;
        if (ver && stateVersionRef.current && isOlderVersion(ver, stateVersionRef.current)) return;
        if (ver) stateVersionRef.current = ver;
        setState(next);
      }
      setConnectionError(null);
    } finally {
      refreshInFlightRef.current = Math.max(0, refreshInFlightRef.current - 1);
    }
  }, []);
  useEffect(() => {
    let disposed = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const url = stateVersionRef.current ? `/api/state?since=${encodeURIComponent(stateVersionRef.current)}` : '/api/state';
        const response = await fetch(url);
        if (!response.ok) throw new Error(`요청을 완료하지 못했어요. (${response.status})`);
        if (disposed || refreshInFlightRef.current > 0) return;
        if (response.status !== 204) {
          const ver = response.headers.get('x-studio-state-version') || '';
          const next = await response.json() as StudioState;
          if (disposed || refreshInFlightRef.current > 0) return;
          if (ver && stateVersionRef.current) {
            const cand = parseStateVersion(ver);
            const cur = parseStateVersion(stateVersionRef.current);
            if (cand && cur && cand.bootId === cur.bootId && cand.num <= cur.num) return;
          }
          if (ver) stateVersionRef.current = ver;
          setState(next);
          setConnectionError(null);
        } else {
          setConnectionError(null);
        }
      } catch (error) { if (!disposed && refreshInFlightRef.current === 0) setConnectionError(errorMessage(error)); }
      finally { if (!disposed) timer = setTimeout(poll, 2000); }
    };
    void poll(); return () => { disposed = true; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!state) return;
    if (selectedFolderId === undefined) {
      const selected = state.projects.find(item => item.id === selectedProjectId) ?? state.projects[0];
      setSelectedFolderId(selected ? selected.folderId ?? null : state.folders?.[0]?.id ?? null);
      return;
    }
    if (selectedFolderId !== null && !(state.folders ?? []).some(folder => folder.id === selectedFolderId)) { setSelectedFolderId(null); return; }
    const scoped = state.projects.filter(item => (item.folderId ?? null) === selectedFolderId);
    if (!scoped.some(item => item.id === selectedProjectId)) setSelectedProjectId(scoped[0]?.id ?? '');
  }, [state, selectedProjectId, selectedFolderId]);
  useEffect(() => { if (selectedFolderId !== undefined) writeStorage('nai-studio-folder', selectedFolderId ?? 'unfiled'); }, [selectedFolderId]);
  useEffect(() => {
    void api<UpdateCheckResult>('/api/update-check').then(info => { if (info.updateAvailable) setUpdateAlert(info); }).catch(() => {});
  }, []);
  useEffect(() => { writeStorage('nai-studio-tile-size', tileSize); }, [tileSize]);
  useEffect(() => { if (selectedProjectId) writeStorage('nai-studio-project', selectedProjectId); setSelectedPresetId(''); setSelectedAssets(new Set()); setSelectedPresetIds([]); setSyncedPresetIds(null); }, [selectedProjectId]);
  const project = state?.projects.find(item => item.id === selectedProjectId && (selectedFolderId === undefined || (item.folderId ?? null) === selectedFolderId));
  const projectStyle = project?.stylePresetId ? state?.styles.find(s => s.id === project.stylePresetId) ?? null : null;
  const effectiveSettings: Settings | undefined = state ? (projectStyle ? { ...state.settings, ...(projectStyle.generation ?? {}), stylePrompt: projectStyle.stylePrompt, qualityPrompt: projectStyle.qualityPrompt, suffixPrompt: projectStyle.suffixPrompt, negativePrompt: projectStyle.negativePrompt } : state.settings) : undefined;
  const designStatus = useDesignState(project, effectiveSettings?.model); const [designFocus, setDesignFocus] = useState(0);
  const [rollbackTab, setRollbackTab] = useState<RollbackTab>('character');
  const [rollbackSeq, setRollbackSeq] = useState(0);
  const [confirmClearPresets, setConfirmClearPresets] = useState(false);
  useEffect(() => { setConfirmClearPresets(false); }, [selectedProjectId]);
  const openRollback = (tab: RollbackTab, target?: { folderId?: string | null; projectId?: string }) => {
    if (target && state) {
      if (target.projectId) {
        const targetProj = state.projects.find(p => p.id === target.projectId);
        if (targetProj) {
          setSelectedFolderId(targetProj.folderId ?? null);
          setSelectedProjectId(targetProj.id);
        }
      } else if (target.folderId !== undefined) {
        const validFolder = target.folderId === null || (state.folders ?? []).some(f => f.id === target.folderId);
        if (validFolder) {
          setSelectedFolderId(target.folderId);
          setSelectedProjectId(state.projects.find(p => (p.folderId ?? null) === target.folderId)?.id ?? '');
        }
      }
    }
    setRollbackTab(tab);
    setModal('rollback');
  };
  const prepared = (item: Project) => item.presets.filter(slot => slot.enabled && !slot.resultAssetId && !slot.suppressed && slot.prompt.trim() && (slot.detachCharacterDesign || item.characterTags.trim()));
  const preparedCount = project ? prepared(project).length : 0;
  const activeRefCount = project?.references.filter(r => r.enabled).length ?? 0;
  const folderProjects = state?.projects.filter(item => (item.folderId ?? null) === selectedFolderId) ?? [];
  const folderName = selectedFolderId ? state?.folders?.find(folder => folder.id === selectedFolderId)?.name ?? '폴더' : '미분류';
  const allPreparedCount = folderProjects.reduce((sum, item) => sum + prepared(item).length, 0);
  const folderHasAssets = folderProjects.some(item => item.presets.some(preset => preset.resultAssetId));
  const showDesign = () => { setInspectorOpen(true); setDesignFocus(value => value + 1); };
  useEffect(() => { if (project && !project.presets.some(preset => preset.id === selectedPresetId)) setSelectedPresetId(project.presets[0]?.id || ''); }, [project, selectedPresetId]);
  const preset = project?.presets.find(item => item.id === selectedPresetId);
  const assetMap = useMemo(() => new Map(state?.assets.map(asset => [asset.id, asset]) || []), [state?.assets]);
  const [seenAssetIds, setSeenAssetIds] = useState<Set<string> | null>(() => {
    try {
      const raw = localStorage.getItem('nai-studio-seen-assets');
      if (raw === null) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : null;
    } catch { return null; }
  });
  useEffect(() => {
    if (!state || seenAssetIds !== null) return;
    const initial = new Set<string>();
    for (const p of state.projects) {
      for (const s of p.presets) if (s.resultAssetId) initial.add(s.resultAssetId);
    }
    setSeenAssetIds(initial);
    try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...initial])); } catch { /* ignore quota */ }
  }, [state, seenAssetIds]);
  useEffect(() => {
    if (!state || seenAssetIds === null || seenAssetIds.size === 0) return;
    let changed = false;
    const pruned = new Set<string>();
    for (const id of seenAssetIds) {
      if (assetMap.has(id)) pruned.add(id);
      else changed = true;
    }
    if (!changed) return;
    setSeenAssetIds(pruned);
    try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...pruned])); } catch { /* ignore quota */ }
  }, [state, assetMap, seenAssetIds]);
  const markAssetSeen = useCallback((assetId: string) => {
    if (!assetId) return;
    setSeenAssetIds(prev => {
      const base = prev ?? new Set<string>();
      if (base.has(assetId)) return prev;
      const next = new Set(base);
      next.add(assetId);
      try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...next])); } catch { /* ignore quota */ }
      return next;
    });
  }, []);
  const unseenAssetIds = useMemo(() => {
    const set = new Set<string>();
    if (!state || seenAssetIds === null) return set;
    for (const p of state.projects) {
      for (const s of p.presets) {
        if (s.resultAssetId && assetMap.has(s.resultAssetId) && !seenAssetIds.has(s.resultAssetId)) {
          set.add(s.resultAssetId);
        }
      }
    }
    return set;
  }, [state, assetMap, seenAssetIds]);
  const unseenProjectIds = useMemo(() => {
    const set = new Set<string>();
    if (!state || !unseenAssetIds.size) return set;
    for (const p of state.projects) {
      if (p.presets.some(s => s.resultAssetId && unseenAssetIds.has(s.resultAssetId))) set.add(p.id);
    }
    return set;
  }, [state, unseenAssetIds]);
  const [pinnedNewPresetIds, setPinnedNewPresetIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setPinnedNewPresetIds(new Set());
  }, [selectedProjectId, filter]);
  useEffect(() => {
    if (filter !== 'new' || !project) return;
    const incoming = project.presets.filter(item => item.resultAssetId && unseenAssetIds.has(item.resultAssetId)).map(item => item.id);
    if (!incoming.length) return;
    setPinnedNewPresetIds(prev => {
      if (incoming.every(id => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of incoming) next.add(id);
      return next;
    });
  }, [filter, project, unseenAssetIds]);
  const markAllAssetsSeen = useCallback(() => {
    setPinnedNewPresetIds(new Set());
    if (!unseenAssetIds.size) return;
    setSeenAssetIds(prev => {
      const next = new Set(prev ?? []);
      for (const id of unseenAssetIds) next.add(id);
      try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...next])); } catch { /* ignore quota */ }
      return next;
    });
  }, [unseenAssetIds]);
  const task = useTask(refresh);
  const activeJobs = state?.jobs.filter(job => ['queued', 'running', 'waiting'].includes(job.status)) || [];
  const runningJob = activeJobs.find(job => job.status === 'running') || activeJobs[0];
  const connectedAccount = state?.accounts.find(account => account.id === state.activeAccountId);
  const readyCount = project?.presets.filter(item => item.resultAssetId && assetMap.has(item.resultAssetId)).length || 0;
  const newCount = project?.presets.filter(item => item.resultAssetId && unseenAssetIds.has(item.resultAssetId)).length || 0;
  const displayedPresets = project?.presets.filter(item => filter === 'all' || (filter === 'ready' ? !!item.resultAssetId : filter === 'empty' ? !item.resultAssetId : Boolean(item.resultAssetId && (unseenAssetIds.has(item.resultAssetId) || pinnedNewPresetIds.has(item.id))))) || [];
  const menuProject = state?.projects.find(item => item.id === projectMenu?.projectId);
  const chooseProject = (id: string, folderId?: string | null) => { const next = state?.projects.find(item => item.id === id); setSelectedFolderId(folderId === undefined ? next?.folderId ?? null : folderId); setSelectedProjectId(id); setSidebarOpen(false); setProjectMenu(null); };
  const chooseFolder = (id: string | null) => { setSelectedFolderId(id); setSelectedProjectId(state?.projects.find(item => (item.folderId ?? null) === id)?.id ?? ''); setProjectMenu(null); };
  const openExport = (scope: 'current' | 'folder' | 'selected' = 'current') => { setExportScope(scope); setModal('export'); };
  const deleteProject = (id: string) => {
    setProjectMenu(null);
    void task.run(async () => { await api(`/api/projects/${id}`, 'DELETE'); setSelectedProjectId(current => current === id ? '' : current); });
  };
  const requestGenerate: RequestGenerateFn = async (payload, onQueued) => {
    if (!state || task.busy) return false;
    const targets = payload.projectIds ? state.projects.filter(p => payload.projectIds!.includes(p.id)) : state.projects;
    const refsCount = targets.reduce((sum, p) => sum + p.references.filter(r => r.enabled).length, 0);
    if (refsCount > 0 && !isSkipReferenceAnlasConfirm()) {
      setPendingGenerate({ payload, activeRefCount: refsCount, onQueued });
      return true;
    }
    const result = await task.run(async () => {
      const res = await api<{ queued: number; batchId: string | null }>('/api/generate', 'POST', { ...payload, ...(refsCount > 0 ? { confirmReferenceAnlas: true } : {}) });
      onQueued?.(res);
      return res;
    });
    return result !== undefined;
  };
  const generate = (all = false) => {
    const projects = (all ? folderProjects : [project!]).filter(item => item && prepared(item).length);
    if (!projects.length) return;
    void requestGenerate({ projectIds: projects.map(item => item.id), presetIds: projects.flatMap(item => prepared(item).map(slot => slot.id)) });
  };
  if (!state) return <div className="boot-screen"><div className="brand"><span className="brand-mark"><Layers2 size={20} /></span><span>Nyoru <strong>STUDIO</strong></span></div><div className="boot-skeleton"><div /><div /><div /></div><p className="muted">작업실을 불러오는 중…</p><ErrorNotice message={connectionError} />{connectionError && <Button onClick={() => void task.run(refresh)}>다시 연결</Button>}</div>;
  return <div className={`studio ${inspectorOpen && project ? 'with-inspector' : ''}`}>
    {sidebarOpen && <button className="sidebar-backdrop" aria-label="캐릭터 목록 닫기" onClick={() => setSidebarOpen(false)} />}
    <aside ref={sidebarRef} className={`sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="캐릭터 작업실">
      <div className="brand"><span className="brand-mark"><Layers2 size={20} /></span><span>Nyoru <strong>STUDIO</strong></span><IconButton className="sidebar-close" label="목록 닫기" onClick={() => setSidebarOpen(false)}><X size={18} /></IconButton></div>
      <div className="sidebar-intro"><span>캐릭터 작업실 <span className="count">{state.projects.length}</span></span><IconButton label="폴더 만들기" onClick={() => setFolderEditor('new')}><FolderPlus size={17} /></IconButton></div>
      <div className="sidebar-search"><Search size={15} /><input aria-label="캐릭터 검색" value={search} onChange={event => setSearch(event.target.value)} placeholder="모든 폴더에서 찾기" /></div>
      <FolderSidebar state={state} search={search} selectedFolderId={selectedFolderId} selectedProjectId={selectedProjectId} unseenProjectIds={unseenProjectIds} projectMenu={projectMenu} onFolder={chooseFolder} onProject={chooseProject} onManage={setFolderEditor} onProjectMenu={setProjectMenu} />
      <Button className="add-character" onClick={() => setModal('new-project')}><Plus size={17} />캐릭터 추가</Button>
      <div className="sidebar-bottom"><button className="account-indicator" onClick={() => setModal('accounts')}><span className={`connection-dot ${connectedAccount?.status === 'ready' ? 'ready' : ''}`} /><span><strong>{connectedAccount?.name || '계정 연결하기'}</strong><small>{connectedAccount?.quota != null ? `무료 생성량 ${connectedAccount.quota}%` : 'NovelAI API'}</small></span><ChevronRight size={14} /></button></div>
    </aside>
    <main className="main-workspace" aria-hidden={sidebarOpen ? true : undefined} inert={sidebarOpen ? true : undefined}><header className="topbar"><div className="topbar-left"><IconButton className="mobile-menu" label="캐릭터 목록 열기" onClick={() => { if (!window.matchMedia('(min-width: 80rem)').matches) setInspectorOpen(false); setSidebarOpen(true); }}><Menu size={20} /></IconButton></div><div className="topbar-actions"><button className="topbar-btn" aria-label="파일 가져오기" title="파일 가져오기" onClick={() => setModal('import')}><FolderInput size={15} /><span>파일 가져오기</span></button><span className="topbar-divider" aria-hidden="true" /><button className={`topbar-btn ${activeRefCount > 0 ? 'has-refs' : ''}`} disabled={!project} aria-label="레퍼런스 관리 열기" onClick={() => setModal('references')}><Images size={15} /><span>레퍼런스</span>{activeRefCount > 0 && <span className="count">{activeRefCount}</span>}</button><button className="topbar-btn agent-btn" aria-label="내장 AI 에이전트 열기" onClick={() => setModal('agent')}><Bot size={15} /><span>AI 에이전트</span></button><button className="topbar-btn" aria-label="가이드 모듈 열기" onClick={() => setModal('modules')}><BookOpen size={15} /><span>모듈</span></button><button className="topbar-btn" aria-label="스튜디오 설정 열기" onClick={() => setModal('settings')}><SlidersHorizontal size={15} /><span>설정</span></button></div></header>
      <div className="workspace-scroll"><ErrorNotice message={connectionError} /><ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
        {updateDone ? <div className="update-banner" role="status">
          <Sparkles size={16} />
          <span><strong>v{updateDone}</strong> 파일 업데이트가 완료되었어요! 내 캐릭터·이미지 데이터는 그대로 보존됩니다. 서버 또는 컨테이너를 재시작(Windows: Stop-Nyoru-Studio.cmd → Nyoru-Studio.cmd)하면 완전 적용돼요.</span>
        </div> : updateAlert?.updateAvailable && !updateDismissed && <div className="update-banner" role="status">
          <Sparkles size={16} />
          <span>새 업데이트 <strong>v{updateAlert.latestVersion}</strong>이 출시되었어요! (현재 v{updateAlert.currentVersion})</span>
          {updateAlert.zipAssetUrl && <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { const res = await api<{ updatedTo: string }>('/api/update-apply', 'POST', {}); setUpdateDone(res.updatedTo); })}>지금 자동 업데이트</Button>}
          {updateAlert.releaseUrl && <a className="button" href={updateAlert.releaseUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />릴리즈 보기</a>}
          <IconButton label="알림 닫기" onClick={() => setUpdateDismissed(true)}><X size={15} /></IconButton>
        </div>}
        {project && effectiveSettings ? <>
          <div className="workspace-heading">
            <div className="workspace-title-row">
              <h1>{project.name}</h1>
              <div className="workspace-title-chips">
                <button className={`design-chip ${designStatus === 'ready' ? 'ready' : ''}`} onClick={showDesign}><Sparkles size={13} /><span>{designStatus === 'ready' ? '디자인 보기' : designStatus === 'outdated' ? '모델 디자인 업데이트' : '디자인 미작성'}</span></button>
                <Button variant="ghost" onClick={() => openRollback('character')}><RotateCcw size={14} /><span>롤백</span></Button>
              </div>
            </div>
            <button className="generation-strip" onClick={() => setModal('settings')}>
              {projectStyle && <span className="style-preset-badge"><Palette size={12} />화풍: {projectStyle.name}</span>}
              <span className="model-token">{effectiveSettings.model.replace('v', 'V').replace('-', ' ')}</span>
              <span>추천 {effectiveSettings.width} × {effectiveSettings.height}</span>
              <span>CFG {effectiveSettings.guidance}{effectiveSettings.cfgRescale ? ` · Rescale ${effectiveSettings.cfgRescale}` : ''}</span>
              <span>{effectiveSettings.background === 'transparent' ? '투명 배경' : effectiveSettings.background === 'custom' ? `배경: ${effectiveSettings.backgroundPrompt?.trim() ? effectiveSettings.backgroundPrompt.trim().slice(0, 22) : '사용자 지정'}` : effectiveSettings.background === 'ai' ? '배경: AI 지정' : '흰 배경'}</span>
              <span className="protected-label">{state.settings.allowAiStyleEdit ? <><Sparkles size={12} />AI 화풍 편집 허용</> : <><LockKeyhole size={12} />공통 화풍 고정</>}</span>
              <SlidersHorizontal size={14} />
            </button>
          </div>

          <div className="asset-toolbar"><div className="asset-view-tabs" role="tablist" aria-label="에셋 상태">{([['all', '전체', project.presets.length], ['ready', '완성', readyCount], ['empty', '미생성', project.presets.length - readyCount], ['new', '알림', newCount]] as const).map(([value, label, count]) => <button role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)} key={value}>{label}<span>{count}</span></button>)}</div><div className="asset-toolbar-actions"><div className="size-switcher" role="group" aria-label="타일 크기">{([['sm', 'S'], ['md', 'M'], ['lg', 'L']] as const).map(([val, lbl]) => <button type="button" key={val} className={tileSize === val ? 'active' : ''} aria-pressed={tileSize === val} onClick={() => setTileSize(val)}>{lbl}</button>)}</div><Button variant="ghost" disabled={unseenAssetIds.size === 0} onClick={markAllAssetsSeen} title="모든 새 이미지 알림 점을 한 번에 해제해요"><BellOff size={15} /><span>알림 모두 끄기{unseenAssetIds.size > 0 ? ` (${unseenAssetIds.size})` : ''}</span></Button><Button variant="ghost" disabled={!readyCount} onClick={() => setModal('worldcup')}><Trophy size={15} /><span>검수 월드컵</span></Button><Button variant="ghost" onClick={() => setModal('new-preset')}><Plus size={15} /><span>프리셋 추가</span></Button>{project.presets.length > 0 && (!confirmClearPresets ? <Button variant="ghost" disabled={task.busy} onClick={() => setConfirmClearPresets(true)}><Trash2 size={15} /><span>프리셋 전체 삭제</span></Button> : <><Button variant="danger" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/projects/${project.id}/presets/delete`, 'POST', { all: true }); setConfirmClearPresets(false); setSelectedPresetId(''); setSelectedPresetIds([]); })}><Trash2 size={15} /><span>정말 {project.presets.length}개 전체 삭제</span></Button><IconButton label="전체 삭제 취소" onClick={() => setConfirmClearPresets(false)}><X size={15} /></IconButton></>)}<IconButton label={inspectorOpen ? '편집 패널 닫기' : '편집 패널 열기'} onClick={() => setInspectorOpen(value => !value)}>{inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}</IconButton></div></div>
          {displayedPresets.length ? <AssetBoard key={project.id} project={project} presets={displayedPresets} state={state} inspectedId={selectedPresetId} tileSize={tileSize} unseenAssetIds={unseenAssetIds} onMarkAssetSeen={markAssetSeen} syncedPresetIds={syncedPresetIds} onPresetSelectionChange={ids => { setSelectedPresetIds(ids); setSyncedPresetIds(null); }} onRequestGenerate={requestGenerate} refresh={refresh} onInspect={id => { setSelectedPresetId(id); setInspectorOpen(true); setDesignFocus(0); }} onEdit={asset => setEditingAsset(asset)} onExport={ids => { setSelectedAssets(new Set(ids)); setExportScope('selected'); setModal('export'); }} onAssetSelectionChange={ids => setSelectedAssets(new Set(ids))} /> : <EmptyState icon={<Images size={30} />} title={filter === 'ready' ? '완성된 에셋이 아직 없어요' : filter === 'empty' ? '모든 프리셋에 이미지가 있어요' : filter === 'new' ? '확인하지 않은 새 이미지가 없어요' : '감정 프리셋을 추가하세요'} action={<Button onClick={() => filter !== 'all' ? setFilter('all') : setModal('new-preset')}>{filter !== 'all' ? '전체 보기' : '프리셋 추가'}</Button>} />}
        </> : <div className="welcome folder-welcome"><div className="welcome-title"><span className="welcome-line" /><h1>{folderName}</h1><p>이 폴더에 아직 캐릭터가 없어요.<br />새 캐릭터를 만들거나 파일을 가져오세요.</p></div><div className="welcome-actions"><Button variant="primary" onClick={() => setModal('import')}><FolderInput size={17} />이 폴더로 가져오기</Button><Button onClick={() => setModal('new-project')}><Plus size={17} />캐릭터 만들기</Button></div></div>}
      </div>
      <footer className="workspace-bottom-bar">
        <div className="workspace-bottom-meta">
          {project ? <>
            <span><strong>{readyCount}</strong> / {project.presets.length} 완성</span>
            <button className="bottom-delete-btn" disabled={task.busy} onClick={() => deleteProject(project.id)}><Trash2 size={13} />캐릭터 삭제</button>
          </> : <span>{folderName} · 캐릭터 {folderProjects.length}명</span>}
        </div>
        <div className="workspace-bottom-actions">
          {project && selectedPresetIds.length > 0 && <Button variant="primary" busy={task.busy} onClick={() => void requestGenerate({ projectIds: [project.id], presetIds: selectedPresetIds, force: true })}><Play size={15} />선택 재생성 ({selectedPresetIds.length})</Button>}
          <Button disabled={!folderHasAssets && folderProjects.length === 0} onClick={() => openExport('folder')}><ArrowDownToLine size={15} />폴더 내보내기</Button>
          {project && <Button onClick={() => openExport('current')} disabled={!readyCount}><ArrowDownToLine size={15} />캐릭터 내보내기</Button>}
          <button className={`queue-shortcut ${runningJob ? 'has-jobs' : ''}`} onClick={() => setModal('queue')}>{state.paused ? <Pause size={15} /> : runningJob ? <LoaderCircle size={15} className="spin" /> : <ListOrdered size={15} />}<span>대기열</span><span className="count">{activeJobs.length}</span></button>
          <Button title={`${folderName} 폴더의 작성된 프리셋만 생성`} busy={task.busy} disabled={!allPreparedCount} onClick={() => generate(true)}><Play size={15} />현재 폴더 생성{allPreparedCount > 0 ? ` (${allPreparedCount})` : ''}</Button>
          {project && <Button variant={selectedPresetIds.length > 0 ? 'default' : 'primary'} busy={task.busy} disabled={!preparedCount} onClick={() => generate()}><Play size={15} />작성된 프리셋 생성{preparedCount > 0 ? ` (${preparedCount})` : ''}</Button>}
        </div>
      </footer>
      {runningJob && <button className="queue-dock" onClick={() => setModal('queue')}><span className="queue-dock-icon">{state.paused ? <Pause size={17} /> : <LoaderCircle size={17} className="spin" />}</span><span className="grow"><strong>{state.paused ? '생성을 잠시 멈췄어요' : `${runningJob.projectName} · ${runningJob.presetLabel}`}</strong><small>{state.paused ? '대기열에서 이어서 생성할 수 있어요.' : `${jobLabels[runningJob.status]} · 남은 작업 ${activeJobs.length}개`}</small></span><span>대기열 보기</span><ChevronRight size={16} /></button>}
    </main>
    {project && inspectorOpen && <><button className="inspector-backdrop" aria-label="편집 패널 바깥 클릭으로 닫기" onClick={() => setInspectorOpen(false)} /><Inspector key={`${project.id}:${rollbackSeq}`} designFocus={designFocus} project={project} preset={preset} state={state} effectiveSettings={effectiveSettings} refresh={refresh} onRequestGenerate={requestGenerate} onOpenReferences={() => setModal('references')} onOpenRollback={openRollback} onEdit={asset => setEditingAsset(asset)} onPresetDeleted={() => setSelectedPresetId('')} onClose={() => setInspectorOpen(false)} /></>}
    {modal === 'new-project' && <NewProjectDialog folders={state.folders ?? []} defaultFolderId={selectedFolderId ?? null} onClose={() => setModal(null)} refresh={refresh} onCreated={created => { chooseProject(created.id, created.folderId ?? null); setModal(null); }} />}
    {modal === 'import' && <ImportDialog folders={state.folders ?? []} defaultFolderId={selectedFolderId ?? null} onClose={() => setModal(null)} refresh={refresh} onImported={(id, folderId) => { if (id) chooseProject(id, folderId); }} />}
    {modal === 'export' && <ExportDialog state={state} project={project} folderId={selectedFolderId ?? null} folderProjectIds={folderProjects.map(item => item.id)} folderName={folderName} initialScope={exportScope} selectedAssetIds={[...selectedAssets]} onOpenBackup={() => setModal('backup')} onClose={() => setModal(null)} />}
    {(modal === 'settings' || modal === 'modules' || modal === 'llm' || modal === 'accounts' || modal === 'integration' || modal === 'backup') && <SettingsDialog state={state} theme={theme} onSelectTheme={setTheme} refresh={refresh} onClose={() => setModal(null)} initialTab={modal === 'modules' ? 'modules' : modal === 'llm' ? 'llm' : modal === 'accounts' ? 'accounts' : modal === 'integration' ? 'integration' : modal === 'backup' ? 'backup' : 'prompts'} />}
    {modal === 'agent' && <AgentDialog state={state} project={project} folderId={selectedFolderId ?? null} folderProjects={folderProjects} folderName={folderName} onOpenLlmSettings={() => setModal('llm')} onOpenRollback={(tab, target) => openRollback(tab, target)} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'queue' && <QueueDialog state={state} currentProjectId={project?.id} currentFolderId={selectedFolderId ?? null} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'new-preset' && project && <NewPresetDialog project={project} refresh={refresh} onClose={() => setModal(null)} onCreated={item => { setSelectedPresetId(item.id); setInspectorOpen(true); setDesignFocus(0); setModal(null); }} />}
    {modal === 'worldcup' && project && <ReviewWorldcupModal project={project} assets={state.assets} initialRejectedIds={selectedPresetIds} onSyncRejected={ids => { setSelectedPresetIds(ids); setSyncedPresetIds([...ids]); }} onMarkAssetSeen={markAssetSeen} onRequestGenerate={requestGenerate} onClose={() => setModal(null)} refresh={refresh} />}
    {modal === 'references' && project && <ReferenceDialog project={project} state={state} effectiveSettings={effectiveSettings} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'rollback' && <RollbackDialog state={state} project={project} preset={preset} folderId={selectedFolderId ?? null} folderName={folderName} initialTab={rollbackTab} onRolledBack={() => setRollbackSeq(s => s + 1)} refresh={refresh} onClose={() => setModal(null)} />}
    {pendingGenerate && <ReferenceAnlasConfirmDialog
      activeRefCount={pendingGenerate.activeRefCount}
      busy={task.busy}
      onCancel={() => setPendingGenerate(null)}
      onConfirm={dontAskAgain => {
        if (dontAskAgain) setSkipReferenceAnlasConfirm(true);
        const current = pendingGenerate;
        setPendingGenerate(null);
        void task.run(async () => {
          const res = await api<{ queued: number; batchId: string | null }>('/api/generate', 'POST', { ...current.payload, confirmReferenceAnlas: true });
          current.onQueued?.(res);
        });
      }}
    />}
    {editingAsset && <ImageEditor asset={editingAsset} presetId={editingAsset.presetId || preset?.id} onClose={() => setEditingAsset(null)} onSaved={refresh} />}
    {folderEditor && <FolderDialog folder={folderEditor === 'new' ? undefined : folderEditor} count={folderEditor === 'new' ? 0 : state.projects.filter(item => item.folderId === folderEditor.id).length} styles={state.styles} onOpenRollback={folderEditor === 'new' ? undefined : () => { setSelectedFolderId(folderEditor.id); setFolderEditor(null); openRollback('folder'); }} refresh={refresh} onClose={() => setFolderEditor(null)} onSaved={folder => { if (folderEditor === 'new') { setSelectedFolderId(folder.id); setSelectedProjectId(''); } setFolderEditor(null); }} onRemoved={id => { if (selectedFolderId === id) setSelectedFolderId(null); setFolderEditor(null); }} />}
    {movingProject && <MoveProjectDialog project={movingProject.project} folders={state.folders ?? []} refresh={refresh} onClose={() => setMovingProject(null)} onMoved={folderId => { if (movingProject.wasSelected) { setSelectedFolderId(folderId); setSelectedProjectId(movingProject.project.id); } setMovingProject(null); }} />}
    {projectMenu && menuProject && <ProjectContextMenu target={projectMenu} name={menuProject.name} busy={task.busy} onClose={() => setProjectMenu(null)} onDelete={deleteProject} onMove={id => { const target = state.projects.find(item => item.id === id); setMovingProject(target ? { project: target, wasSelected: selectedProjectId === id } : null); setProjectMenu(null); }} />}
  </div>;
}

function NewPresetDialog({ project, onClose, onCreated, refresh }: { project: Project; onClose: () => void; onCreated: (preset: Preset) => void; refresh: () => Promise<void> }) {
  const [label, setLabel] = useState(''); const [key, setKey] = useState(''); const [prompt, setPrompt] = useState(''); const task = useTask();
  return <Dialog title="감정 프리셋 추가" subtitle="기본 16개 외에 필요한 표정과 행동을 추가하세요." onClose={onClose}><form className="stack" onSubmit={event => { event.preventDefault(); void task.run(async () => { const result = await api<Preset>(`/api/projects/${project.id}/presets`, 'POST', { key: key.trim(), label: label.trim(), prompt, enabled: true }); await refresh(); onCreated(result); }); }}><div className="form-grid"><Field label="프리셋 이름"><input required value={label} onChange={event => setLabel(event.target.value)} placeholder="예: 생각 중" /></Field><Field label="파일명 키"><input required value={key} onChange={event => setKey(event.target.value)} placeholder="예: thinking" spellCheck={false} /></Field></div><Field label="감정·행동 태그"><textarea rows={5} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="예: thinking, hand on chin" spellCheck={false} /></Field><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy}><Plus size={16} />프리셋 추가</Button></div></form></Dialog>;
}
