import { useEffect, useRef, useState } from 'react';
import { Archive, Download, FileText, FolderInput, ImagePlus, Pause, Play, Plus, RotateCcw, Trash2, Upload, X } from 'lucide-react';
import type { ExportResult, JobStatus, Project, ProjectFolder, StudioState } from '../shared/types';
import { api, bytes, dateTime } from './api';
import { FolderSelect } from './FolderDialogs';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

export function NewProjectDialog({ folders, defaultFolderId, onClose, onCreated, refresh }: { folders: ProjectFolder[]; defaultFolderId: string | null; onClose: () => void; onCreated: (project: Project) => void; refresh: () => Promise<void> }) {
  const [folderId, setFolderId] = useState<string | null>(defaultFolderId);
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  const [name, setName] = useState(''); const [exportName, setExportName] = useState(''); const [sheet, setSheet] = useState(''); const [characterTags, setCharacterTags] = useState('');
  const task = useTask();
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  return <Dialog title="새 캐릭터" subtitle="캐릭터마다 시트와 감정 에셋을 따로 관리해요." onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); if (!validFolder || task.busy || !name.trim()) return; void task.run(async () => { const project = await api<Project>('/api/projects', 'POST', { name: name.trim(), exportName: exportName.trim() || undefined, sheet, characterTags, folderId }); await refresh(); if (mountedRef.current) onCreated(project); }); }}>
      <div className="form-grid"><Field label="캐릭터 이름"><input required autoFocus value={name} onChange={event => setName(event.target.value)} placeholder="캐릭터 이름" /></Field><Field label="내보내기 이름" hint="비워 두면 캐릭터 이름을 사용해요."><input value={exportName} onChange={event => setExportName(event.target.value)} placeholder="파일명에 사용할 이름" /></Field></div>
      <FolderSelect folders={folders} value={folderId} onChange={setFolderId} />
      <Field label="캐릭터 시트"><textarea rows={10} value={sheet} onChange={event => setSheet(event.target.value)} placeholder="외형, 성격, 배경 등 캐릭터 설명을 붙여 넣으세요." /></Field><Field label="외형 태그 (선택)"><textarea rows={3} value={characterTags} onChange={event => setCharacterTags(event.target.value)} placeholder="이미 정해 둔 NAI 외형 태그" spellCheck={false} /></Field><p className="field-hint">공통 감정 이름 16개가 비어 있는 슬롯으로 만들어져요. Codex에 시트 해석·캐릭터 디자인·감정별 표현 작성을 요청하거나 직접 태그를 입력하세요.</p><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" busy={task.busy} variant="primary" disabled={!validFolder}><Plus size={16} />캐릭터 만들기</Button></div>
    </form>
  </Dialog>;
}

export function ImportDialog({ folders, defaultFolderId, onClose, refresh, onImported }: { folders: ProjectFolder[]; defaultFolderId: string | null; onClose: () => void; refresh: () => Promise<void>; onImported: (id?: string, folderId?: string | null) => void }) {
  const [folderId, setFolderId] = useState<string | null>(defaultFolderId);
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  const [files, setFiles] = useState<File[]>([]); const [drag, setDrag] = useState(false); const [result, setResult] = useState<{ projects: Project[]; styles: unknown[]; warnings: string[] } | null>(null);
  const input = useRef<HTMLInputElement>(null); const task = useTask(refresh);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  function addFiles(newFiles: FileList | null) { if (task.busy || !newFiles) return; setFiles(current => [...current, ...Array.from(newFiles).filter(file => !current.some(old => old.name === file.name && old.size === file.size))]); setResult(null); }
  return <Dialog title="파일 가져오기" subtitle="캐릭터 시트와 프리셋을 여러 개 한 번에 가져올 수 있어요." onClose={onClose} footer={<><span className="muted">{files.length > 0 ? `${files.length}개 · ${bytes(files.reduce((sum, file) => sum + file.size, 0))}` : '다중 파일 지원'}</span><Button onClick={onClose}>{result ? '닫기' : '취소'}</Button><Button variant="primary" disabled={!files.length || !!result || !validFolder} busy={task.busy} onClick={() => void task.run(async () => { if (!validFolder) return; const form = new FormData(); if (folderId) form.append('folderId', folderId); files.forEach(file => form.append('files', file)); const imported = await api<{ projects: Project[]; styles: unknown[]; warnings: string[] }>('/api/import', 'POST', form); if (!mountedRef.current) return; setResult(imported); await refresh(); if (mountedRef.current) onImported(imported.projects[0]?.id, imported.projects[0]?.folderId ?? null); })}><FolderInput size={16} />가져오기</Button></>}>
    <FolderSelect folders={folders} value={folderId} onChange={setFolderId} disabled={task.busy || !!result} />
    <input ref={input} type="file" className="visually-hidden" multiple accept=".png,.charx,.json,.txt,.md,.tar,.zip" onChange={event => { addFiles(event.target.files); event.target.value = ''; }} />
    <button className={`dropzone ${drag ? 'dragging' : ''}`} disabled={task.busy} onClick={() => { if (!task.busy) input.current?.click(); }} onDragOver={event => { event.preventDefault(); if (!task.busy) setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={event => { event.preventDefault(); setDrag(false); if (!task.busy) addFiles(event.dataTransfer.files); }}><Upload size={30} /><strong>파일을 놓거나 선택하세요</strong><span>PNG · CHARX · JSON · TXT · MD · TAR · ZIP</span></button>
    <div className="import-file-list">{files.map((file, index) => <div className="compact-row" key={`${file.name}-${index}`}><FileText size={17} /><span className="grow truncate">{file.name}</span><small>{bytes(file.size)}</small><IconButton label={`${file.name} 목록에서 제외`} disabled={task.busy} onClick={() => setFiles(current => current.filter((_, i) => i !== index))}><X size={15} /></IconButton></div>)}</div>
    <ErrorNotice message={task.error} />{result && <div className="import-result"><strong>캐릭터 {result.projects.length}개 · 화풍 프리셋 {result.styles.length}개를 가져왔어요.</strong>{result.warnings.length > 0 && <ul>{result.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>}<p>캐릭터의 ‘디자인 요청 복사’로 시트 해석과 감정 표현 작성을 Codex에 맡길 수 있어요. 가져온 화풍 프리셋은 설정의 ‘화풍·퀄리티’에서 직접 적용하세요.</p></div>}
  </Dialog>;
}

export function ExportDialog({ state, project: initialProject, folderId, folderProjectIds: initialFolderProjectIds, folderName: initialFolderName, initialScope, selectedAssetIds: initialSelectedAssetIds, onOpenBackup, onClose }: { state: StudioState; folderId: string | null; folderProjectIds: string[]; folderName: string; initialScope?: 'current' | 'folder' | 'selected'; project?: Project; selectedAssetIds: string[]; onOpenBackup?: () => void; onClose: () => void }) {
  const [targets] = useState(() => ({ projectId: initialProject?.id, folderId, folderProjectIds: [...initialFolderProjectIds], folderName: initialFolderName, selectedAssetIds: [...initialSelectedAssetIds] }));
  const project = state.projects.find(item => item.id === targets.projectId);
  const folderName = targets.folderName;
  const folderExists = targets.folderId === null || (state.folders ?? []).some(folder => folder.id === targets.folderId);
  const folderProjectIds = folderExists ? targets.folderProjectIds.filter(id => state.projects.some(item => item.id === id && (item.folderId ?? null) === targets.folderId)) : [];
  const selectedAssetIds = targets.selectedAssetIds;
  const [scope, setScope] = useState<'current' | 'folder' | 'all' | 'selected'>(() => {
    if (initialScope === 'folder') return 'folder';
    if (initialScope === 'selected' && selectedAssetIds.length) return 'selected';
    if (initialScope === 'current' && project) return 'current';
    return selectedAssetIds.length ? 'selected' : project ? 'current' : 'folder';
  });
  const [quality, setQuality] = useState(state.settings.exportQuality); const [maxSide, setMaxSide] = useState(state.settings.exportMaxSide); const [folders, setFolders] = useState(true); const [result, setResult] = useState<ExportResult | null>(null);
  const task = useTask(); const available = state.assets.filter(asset => asset.kind !== 'reference' && state.projects.some(item => item.presets.some(preset => preset.resultAssetId === asset.id)));
  const scopedProjects = scope === 'folder' ? state.projects.filter(p => folderProjectIds.includes(p.id)) : state.projects;
  const exportableSelectedIds = selectedAssetIds.filter(id => available.some(asset => asset.id === id));
  const count = scope === 'selected' ? exportableSelectedIds.length : scope === 'current' ? available.filter(asset => asset.projectId === project?.id && project.presets.some(preset => preset.resultAssetId === asset.id)).length : available.filter(asset => scopedProjects.some(p => p.presets.some(preset => preset.resultAssetId === asset.id))).length;
  const safeName = (project?.exportName || project?.name || '캐릭터').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
  return <Dialog title="에셋 내보내기" subtitle="사용할 이미지를 WebP 파일로 묶어 저장해요." onClose={onClose} footer={<><span className="muted">{count}개 에셋</span><Button onClick={onClose}>닫기</Button><Button busy={task.busy} disabled={count === 0} variant="primary" onClick={() => void task.run(async () => { if (count === 0 || (scope === 'folder' && !folderProjectIds.length)) return; setResult(await api<ExportResult>('/api/export', 'POST', { ...(scope === 'current' ? { projectIds: [project!.id] } : scope === 'selected' ? { assetIds: exportableSelectedIds } : scope === 'folder' ? { projectIds: folderProjectIds } : {}), quality, maxSide, folders })); })}><Archive size={16} />내보내기</Button></>}>
    <div className="stack"><Field label="내보낼 범위"><select disabled={task.busy} value={scope} onChange={event => { setScope(event.target.value as typeof scope); setResult(null); }}><option value="current" disabled={!project}>{project ? '현재 캐릭터' : '캐릭터 없음 또는 삭제됨'}</option><option value="folder" disabled={!folderExists}>폴더 · {folderName}{!folderExists ? ' (삭제됨)' : ''}</option><option value="all">모든 폴더의 캐릭터</option><option value="selected" disabled={!selectedAssetIds.length}>선택한 에셋 ({selectedAssetIds.length})</option></select></Field>{scope === 'folder' && folderExists && folderProjectIds.length > 0 && <div className="inline-note"><Download size={16} /><p className="grow">시트·프리셋 설정·원본 이미지까지 폴더 내용물을 통째로 백업하고 싶다면 오른쪽 버튼으로 바로 받을 수 있어요.</p><a className="button" href={`/api/folders/${targets.folderId ?? 'unfiled'}/export-bundle`} download><Download size={14} />폴더 통째로 백업 (.zip)</a></div>}{scope === 'all' && onOpenBackup && <div className="inline-note"><Archive size={16} /><p className="grow">프로그램 전체 설정·화풍·모듈·AI 프로필과 모든 캐릭터·이미지를 한 번에 백업하거나 복원하려면 전체 백업 화면을 여세요.</p><Button onClick={onOpenBackup}><Archive size={14} />스튜디오 전체 백업·복원 열기</Button></div>}<div className="form-grid"><Field label={`WebP 품질 · ${quality}`}><input type="range" min={1} max={100} disabled={task.busy} value={quality} onChange={event => { setQuality(Number(event.target.value)); setResult(null); }} /></Field><Field label="긴 변 최대 크기 (px)" hint="0은 원본 크기 유지"><input type="number" min={0} max={8192} disabled={task.busy} value={maxSide} onChange={event => { setMaxSide(Number(event.target.value)); setResult(null); }} /></Field></div><Toggle label="캐릭터별 폴더로 나누기" disabled={task.busy} checked={folders} onChange={value => { setFolders(value); setResult(null); }} /><div className="filename-preview"><small>파일명 예시</small><code>{folders ? `${safeName}/` : ''}{safeName}_neutral.webp</code></div><ErrorNotice message={task.error} />{result && <div className="export-result"><div><strong>내보내기 완료</strong><p>{result.files.length}개 파일 · {bytes(result.totalBytes)}</p></div><a className="button primary" href={result.downloadUrl} download><Download size={16} />ZIP 다운로드</a>{result.folderPath && <p className="export-path">{result.folderPath}</p>}<details><summary>포함된 파일 보기</summary><ul>{result.files.map(file => <li key={file.name}><span>{file.name}</span><small>{bytes(file.size)}</small></li>)}</ul></details></div>}</div>
  </Dialog>;
}

export const jobLabels: Record<JobStatus, string> = { queued: '대기', running: '생성 중', completed: '완료', failed: '실패', cancelled: '취소', uncertain: '결과 확인 필요', waiting: '계정 대기' };

export function QueueDialog({ state, currentProjectId, currentFolderId, onClose, refresh }: { state: StudioState; currentProjectId?: string; currentFolderId?: string | null; onClose: () => void; refresh: () => Promise<void> }) {
  const [filter, setFilter] = useState<'active' | 'all' | 'errors'>('active');
  const [targetProjectId, setTargetProjectId] = useState<string>(() => currentProjectId || state.projects[0]?.id || '');
  const [targetFolderKey, setTargetFolderKey] = useState<string>(() => currentFolderId === null || currentFolderId === undefined ? 'unfiled' : currentFolderId);
  const task = useTask(refresh);
  const jobs = [...state.jobs].filter(job => filter === 'all' || (filter === 'errors' ? ['failed', 'uncertain'].includes(job.status) : ['queued', 'running', 'waiting'].includes(job.status))).reverse();
  const active = state.jobs.filter(job => ['queued', 'running', 'waiting'].includes(job.status)).length;
  const historyCount = state.jobs.length - active;
  const effectiveProjectId = state.projects.some(p => p.id === targetProjectId) ? targetProjectId : '';
  const effectiveFolderKey = targetFolderKey === 'unfiled' || (state.folders ?? []).some(f => f.id === targetFolderKey) ? targetFolderKey : 'unfiled';
  const projectJobCount = effectiveProjectId ? state.jobs.filter(j => j.projectId === effectiveProjectId).length : 0;
  const resolvedFolderId = effectiveFolderKey === 'unfiled' ? null : effectiveFolderKey;
  const folderProjectIds = new Set(state.projects.filter(p => (p.folderId ?? null) === resolvedFolderId).map(p => p.id));
  const folderJobCount = state.jobs.filter(j => folderProjectIds.has(j.projectId)).length;
  return <Dialog className="queue-dialog" title="생성 대기열" subtitle={`${active}개 작업이 대기·진행 중이에요 (전체 ${state.jobs.length}개). 완료한 결과는 각 캐릭터에 저장돼요.`} onClose={onClose} footer={<><span className="muted">{state.paused ? '일시정지 상태' : '순서대로 작업 중'}</span>{historyCount > 0 && <Button busy={task.busy} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'history' }))}><Trash2 size={15} />기록 정리 ({historyCount})</Button>}{state.jobs.length > 0 && <Button variant="danger" busy={task.busy} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'all' }))}><Trash2 size={15} />전체 대기열 삭제 ({state.jobs.length})</Button>}<Button busy={task.busy} variant="primary" onClick={() => void task.run(() => api(`/api/queue/${state.paused ? 'resume' : 'pause'}`, 'POST'))}>{state.paused ? <Play size={16} /> : <Pause size={16} />}{state.paused ? '계속 생성' : '일시정지'}</Button></>}>
    <div className="filter-tabs" role="tablist" aria-label="대기열 필터">{([['active', `진행·대기 (${active})`], ['errors', '확인 필요'], ['all', `전체 (${state.jobs.length})`]] as const).map(([value, label]) => <button key={value} role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)}>{label}</button>)}</div>
    {state.jobs.length > 0 && <div className="queue-clear-panel">
      <div className="queue-clear-row">
        <select aria-label="삭제할 캐릭터 선택" value={effectiveProjectId} onChange={e => setTargetProjectId(e.target.value)}><option value="">캐릭터 선택</option>{state.projects.map(p => <option key={p.id} value={p.id}>{p.name} ({state.jobs.filter(j => j.projectId === p.id).length}개)</option>)}</select>
        <Button variant="danger" busy={task.busy} disabled={!effectiveProjectId || projectJobCount === 0} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'project', projectId: effectiveProjectId }))}><Trash2 size={14} />캐릭터 대기열 삭제 ({projectJobCount})</Button>
      </div>
      <div className="queue-clear-row">
        <select aria-label="삭제할 폴더 선택" value={effectiveFolderKey} onChange={e => setTargetFolderKey(e.target.value)}><option value="unfiled">미분류 ({state.jobs.filter(j => state.projects.some(p => p.id === j.projectId && !p.folderId)).length}개)</option>{(state.folders ?? []).map(f => { const fIds = new Set(state.projects.filter(p => p.folderId === f.id).map(p => p.id)); return <option key={f.id} value={f.id}>{f.name} ({state.jobs.filter(j => fIds.has(j.projectId)).length}개)</option>; })}</select>
        <Button variant="danger" busy={task.busy} disabled={folderJobCount === 0} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'folder', folderId: resolvedFolderId }))}><Trash2 size={14} />폴더 대기열 삭제 ({folderJobCount})</Button>
      </div>
    </div>}
    <ErrorNotice message={task.error} />
    {jobs.length === 0 ? <EmptyState icon={<ImagePlus size={28} />} title={filter === 'active' ? '기다리는 생성 작업이 없어요' : '해당 작업이 없어요'}>캐릭터나 프리셋의 생성 버튼으로 작업을 추가할 수 있어요.</EmptyState> : <div className="queue-list">{jobs.map(job => <div className="queue-row" key={job.id}><div className={`job-marker ${job.status}`} /><div className="grow"><strong>{job.projectName}<span className="separator">/</span>{job.presetLabel}</strong><small>{dateTime(job.createdAt)} · {jobLabels[job.status]}</small>{job.error && <p className="error-text">{job.error}</p>}{job.status === 'uncertain' && <p className="field-hint">서버에서 생성됐을 수 있어요. 다시 시도하면 추가 생성량이 사용될 수 있어요.</p>}</div>{['queued', 'waiting', 'running'].includes(job.status) && <IconButton label="작업 취소" disabled={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}/cancel`, 'POST'))}><X size={17} /></IconButton>}{['failed', 'uncertain', 'cancelled'].includes(job.status) && <Button busy={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}/retry`, 'POST'))}><RotateCcw size={15} />다시 시도</Button>}<IconButton label="대기열에서 삭제" disabled={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton></div>)}</div>}
  </Dialog>;
}
