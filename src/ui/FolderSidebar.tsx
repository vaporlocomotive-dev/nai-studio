import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, LoaderCircle, MoreHorizontal, UserRound } from 'lucide-react';
import type { ProjectFolder, StudioState } from '../shared/types';
import type { ProjectMenuPosition } from './ProjectContextMenu';

export function FolderSidebar({ state, search, selectedFolderId, selectedProjectId, unseenProjectIds, projectMenu, onFolder, onProject, onManage, onProjectMenu }: {
  state: StudioState; search: string; selectedFolderId: string | null | undefined; selectedProjectId: string;
  unseenProjectIds?: Set<string>;
  projectMenu: ProjectMenuPosition | null; onFolder: (id: string | null) => void; onProject: (id: string) => void;
  onManage: (folder: ProjectFolder) => void; onProjectMenu: (menu: ProjectMenuPosition) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('nai-studio-collapsed-folders') || '[]') as string[]); } catch { return new Set(); }
  });
  const prevSelectedRef = useRef(selectedFolderId);
  const manuallyToggledRef = useRef(new Set<string>());
  useEffect(() => {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selectedFolderId;
    if (selectedFolderId === undefined || prev === selectedFolderId) return;
    const key = selectedFolderId ?? 'unfiled';
    setCollapsed(current => {
      if (!current.has(key)) return current;
      if (prev === undefined && manuallyToggledRef.current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, [selectedFolderId]);
  const query = search.trim().toLocaleLowerCase();
  const groups = [...(state.folders ?? []).map(folder => ({ id: folder.id as string | null, name: folder.name, folder })), { id: null, name: '미분류', folder: undefined }];
  function toggle(key: string) {
    manuallyToggledRef.current.add(key);
    setCollapsed(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); try { localStorage.setItem('nai-studio-collapsed-folders', JSON.stringify([...next])); } catch { /* ignore quota */ } return next; });
  }
  let shown = 0;
  return <div className="project-list" aria-label="캐릭터 폴더 목록">{groups.map(group => {
    const children = state.projects.filter(project => (project.folderId ?? null) === group.id);
    const visible = query && !group.name.toLocaleLowerCase().includes(query) ? children.filter(project => project.name.toLocaleLowerCase().includes(query)) : children;
    if (query && !visible.length && !group.name.toLocaleLowerCase().includes(query)) return null;
    shown++;
    const key = group.id ?? 'unfiled', expanded = !!query || !collapsed.has(key), selected = selectedFolderId === group.id;
    const folderHasUnseen = children.some(child => unseenProjectIds?.has(child.id));
    return <section className={`folder-group ${selected ? 'active-folder' : ''}`} data-folder-id={key} key={key}>
      <div className="folder-heading" onContextMenu={event => { if (group.folder) { event.preventDefault(); onManage(group.folder); } }}>
        <button className="folder-toggle" aria-label={`${group.name} 폴더 ${expanded ? '접기' : '펼치기'}`} aria-expanded={expanded} disabled={!!query} onClick={() => toggle(key)}>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
        <button className="folder-name" aria-label={`${group.name} 폴더 선택`} aria-current={selected ? 'true' : undefined} onClick={() => { onFolder(group.id); setCollapsed(current => { const next = new Set(current); next.delete(key); return next; }); }}>{expanded ? <FolderOpen size={16} /> : <Folder size={16} />}<span title={group.name}>{group.name}</span>{!expanded && folderHasUnseen && <span className="project-new-dot" aria-label="새로 출력된 이미지 있음" title="새로 출력된 이미지 있음" />}<small>{children.length}</small></button>
        {group.folder && <button className="folder-manage" aria-label={`${group.name} 폴더 관리`} onClick={() => onManage(group.folder!)}><MoreHorizontal size={16} /></button>}
      </div>
      {expanded && <div className="folder-children">{visible.map(item => {
        const thumbnail = state.assets.find(asset => item.presets.some(slot => slot.resultAssetId === asset.id));
        const count = item.presets.filter(slot => slot.resultAssetId).length;
        const active = state.jobs.some(job => job.projectId === item.id && ['queued', 'running', 'waiting'].includes(job.status));
        const hasNewImage = Boolean(unseenProjectIds?.has(item.id));
        return <button data-project-id={item.id} className={`project-item ${item.id === selectedProjectId ? 'active' : ''}`} key={item.id} aria-haspopup="menu" aria-expanded={projectMenu?.projectId === item.id} onClick={() => onProject(item.id)} onContextMenu={event => { event.preventDefault(); onProjectMenu({ projectId: item.id, x: event.clientX, y: event.clientY, trigger: event.currentTarget }); }} onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect(); onProjectMenu({ projectId: item.id, x: bounds.left + 20, y: bounds.top + 24, trigger: event.currentTarget }); } }}><span className="project-avatar">{thumbnail ? <img src={thumbnail.url} width={40} height={40} alt="" loading="lazy" /> : <UserRound size={19} />}</span><span className="project-item-text"><strong>{item.name}</strong><small>{count} / {item.presets.length} 에셋</small></span>{hasNewImage && <span className="project-new-dot" aria-label="새로 출력된 이미지 있음" title="새로 출력된 이미지 있음" />}{active ? <LoaderCircle size={14} className={state.paused ? '' : 'spin'} /> : item.id === selectedProjectId ? <ChevronRight size={15} /> : null}</button>;
      })}{!visible.length && <p className="folder-empty">아직 캐릭터가 없어요.</p>}</div>}
    </section>;
  })}{!shown && <p className="sidebar-empty">일치하는 폴더나 캐릭터가 없어요.</p>}</div>;
}
