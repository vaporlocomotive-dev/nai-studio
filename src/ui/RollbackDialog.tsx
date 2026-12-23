import { useEffect, useState } from 'react';
import { BookmarkPlus, Check, FolderSync, History, RotateCcw, Sparkles, User } from 'lucide-react';
import type { Preset, Project, ProjectSnapshot, SnapshotSource, StudioState } from '../shared/types';
import { api, dateTime } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, Toggle, useTask } from './components';

export type RollbackTab = 'character' | 'preset' | 'folder';

interface FolderRollbackSummary {
  projectCount: number;
  lastAiEligible: Array<{ projectId: string; projectName: string; snapshotId: string; createdAt: string }>;
  batches: Array<{ batchId: string; label: string; source: SnapshotSource; createdAt: string; count: number; projectNames: string[] }>;
}

const sourceBadge: Record<SnapshotSource, string> = {
  'ai-plan': 'AI 디자인 적용 전',
  manual: '수동 수정 전',
  'folder-style': '폴더 화풍 적용 전',
  checkpoint: '수동 백업',
  'pre-rollback': '롤백 직전 백업',
};

export function RollbackDialog({ state, project, preset, folderId, folderName, initialTab = 'character', onRolledBack, refresh, onClose }: {
  state: StudioState;
  project?: Project;
  preset?: Preset;
  folderId: string | null;
  folderName: string;
  initialTab?: RollbackTab;
  onRolledBack?: () => void;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<RollbackTab>(() => {
    if (initialTab === 'preset' && (!project || !preset)) return project ? 'character' : 'folder';
    if (initialTab === 'character' && !project) return 'folder';
    return initialTab;
  });
  const [snapshots, setSnapshots] = useState<ProjectSnapshot[]>([]);
  const [folderSummary, setFolderSummary] = useState<FolderRollbackSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [restoreImages, setRestoreImages] = useState(false);
  const [checkpointLabel, setCheckpointLabel] = useState('');
  const [notice, setNotice] = useState('');
  const task = useTask();
  const isInitialLoading = loading && snapshots.length === 0 && !folderSummary;

  const folderRouteKey = folderId ?? 'unfiled';

  async function loadAll(isCancelled?: () => boolean) {
    setLoading(true);
    try {
      const [projSnaps, foldSum] = await Promise.all([
        project ? api<ProjectSnapshot[]>(`/api/projects/${project.id}/snapshots`) : Promise.resolve([]),
        api<FolderRollbackSummary>(`/api/folders/${folderRouteKey}/snapshots`),
      ]);
      if (isCancelled?.()) return;
      setSnapshots(projSnaps);
      setFolderSummary(foldSum);
    } catch (error) {
      if (!isCancelled?.()) task.setError(error instanceof Error ? error.message : '롤백 기록을 불러오지 못했어요.');
    } finally {
      if (!isCancelled?.()) setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setSnapshots([]);
    setFolderSummary(null);
    setNotice('');
    task.setError(null);
    void loadAll(() => cancelled);
    return () => { cancelled = true; };
  }, [project?.id, folderRouteKey]);

  useEffect(() => {
    if (tab === 'preset' && (!project || !preset)) setTab(project ? 'character' : 'folder');
    else if (tab === 'character' && !project) setTab('folder');
  }, [tab, project, preset]);

  const styleNameOf = (id?: string | null) => id ? (state.styles.find(s => s.id === id)?.name ?? '삭제된 화풍') : '스튜디오 기본 화풍';

  return <Dialog
    className="rollback-dialog"
    title="롤백 · 복원"
    subtitle="AI가 잘못 이해해서 망친 내용을 캐릭터, 감정 프리셋, 또는 폴더 전체 단위로 되돌릴 수 있어요. 롤백 직전 상태도 자동 백업돼요."
    onClose={onClose}
    footer={<Button variant="primary" onClick={onClose}>닫기</Button>}
  >
    <div className="settings-tabs" role="tablist" aria-label="롤백 범위">
      <button type="button" role="tab" aria-selected={tab === 'character'} disabled={!project} className={tab === 'character' ? 'active' : ''} onClick={() => { setTab('character'); setNotice(''); }}><User size={15} />캐릭터 롤백</button>
      <button type="button" role="tab" aria-selected={tab === 'preset'} disabled={!project || !preset} className={tab === 'preset' ? 'active' : ''} onClick={() => { setTab('preset'); setNotice(''); }}><History size={15} />프리셋 롤백{preset ? ` (${preset.label})` : ''}</button>
      <button type="button" role="tab" aria-selected={tab === 'folder'} className={tab === 'folder' ? 'active' : ''} onClick={() => { setTab('folder'); setNotice(''); }}><FolderSync size={15} />폴더 전체 롤백</button>
    </div>

    <div className="settings-content">
      <Toggle
        label="당시 채택되어 있던 이미지 선택도 함께 복원"
        hint="꺼두면(기본) 현재 뽑아둔 에셋 이미지는 그대로 두고, 시트·외형 태그·감정 프롬프트·화풍 지정만 롤백해요."
        checked={restoreImages}
        onChange={setRestoreImages}
      />

      <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
      {notice && <div className="inline-note"><Check size={18} /><p>{notice}</p></div>}

      {isInitialLoading ? <p className="muted">롤백 기록을 불러오는 중…</p> : null}

      {!isInitialLoading && tab === 'character' && project && (
        <div className="stack">
          <div className="style-save-row">
            <Field label={`${project.name} 수동 백업 시점 저장`} hint="AI에게 큰 수정을 맡기기 전에 백업해 두면 안심이에요.">
              <input value={checkpointLabel} onChange={e => setCheckpointLabel(e.target.value)} placeholder="예: AI 수정 전 원본 백업" />
            </Field>
            <Button busy={task.busy} onClick={() => void task.run(async () => {
              await api(`/api/projects/${project.id}/snapshots`, 'POST', { label: checkpointLabel.trim() || undefined });
              setCheckpointLabel('');
              setNotice('현재 캐릭터 상태를 백업 시점으로 저장했어요.');
              await loadAll();
            })}><BookmarkPlus size={15} />백업 저장</Button>
          </div>

          {snapshots.length === 0 ? (
            <EmptyState icon={<RotateCcw size={26} />} title="아직 저장된 롤백 기록이 없어요">
              AI 디자인 적용이나 캐릭터/프리셋 수정이 일어나면 자동으로 복원 시점이 쌓여요.
            </EmptyState>
          ) : (
            <div className="rollback-list">
              {snapshots.map(snap => (
                <div className={`rollback-card ${snap.source === 'ai-plan' ? 'ai-snap' : ''}`} key={snap.id}>
                  <div className="rollback-card-head">
                    <div>
                      <span className={`tag ${snap.source === 'ai-plan' ? 'accent' : ''}`}>{sourceBadge[snap.source]}</span>
                      <strong>{snap.label}</strong>
                    </div>
                    <small className="mono muted">{dateTime(snap.createdAt)} · rev {snap.project.revision}</small>
                  </div>
                  <div className="rollback-meta">
                    <span>프리셋 {snap.project.presets.length}개</span>
                    <span>화풍: {styleNameOf(snap.project.stylePresetId)}</span>
                    <span>외형 태그: {snap.project.characterTags ? `${snap.project.characterTags.slice(0, 60)}${snap.project.characterTags.length > 60 ? '…' : ''}` : '(비어 있음)'}</span>
                  </div>
                  <details className="metadata-details">
                    <summary>당시 외형·프리셋 내용 미리보기</summary>
                    <p className="field-label">공통 외형 태그</p>
                    <pre>{snap.project.characterTags || '(없음)'}</pre>
                    {snap.project.characterNaturalLanguage && <><p className="field-label">외형 자연어 (V5)</p><pre>{snap.project.characterNaturalLanguage}</pre></>}
                    <p className="field-label">활성 프리셋 ({snap.project.presets.filter(p => p.enabled).length}개)</p>
                    <pre>{snap.project.presets.slice(0, 8).map(p => `[${p.label}/${p.key}] ${p.prompt || '(비어 있음)'}`).join('\n')}{snap.project.presets.length > 8 ? `\n… 외 ${snap.project.presets.length - 8}개` : ''}</pre>
                  </details>
                  <div className="button-row end">
                    <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => {
                      await api(`/api/projects/${project.id}/rollback`, 'POST', { snapshotId: snap.id, restoreImageSelections: restoreImages });
                      await refresh();
                      onRolledBack?.();
                      setNotice(`‘${snap.label}’ 시점으로 캐릭터 전체를 롤백했어요! (롤백 직전 상태도 자동 백업됨)`);
                      await loadAll();
                    })}><RotateCcw size={14} />이 시점으로 캐릭터 전체 롤백</Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!isInitialLoading && tab === 'preset' && project && preset && (
        <div className="stack">
          <div className="inline-note">
            <History size={18} />
            <p><strong>{project.name} · {preset.label} ({preset.key})</strong> 슬롯 하나만 골라서 과거 시점으로 되돌려요. 다른 감정 프리셋과 공통 외형 태그는 건드리지 않아요.</p>
          </div>
          {snapshots.filter(s => s.project.presets.some(p => p.key === preset.key)).length === 0 ? (
            <EmptyState icon={<RotateCcw size={26} />} title="이 프리셋의 과거 기록이 아직 없어요">
              AI 디자인이나 프리셋 수정이 한 번 이상 일어나면 여기에서 시점별로 되돌릴 수 있어요.
            </EmptyState>
          ) : (
            <div className="rollback-list">
              {snapshots.flatMap(snap => {
                const sp = snap.project.presets.find(p => p.key === preset.key);
                if (!sp) return [];
                return [<div className={`rollback-card ${snap.source === 'ai-plan' ? 'ai-snap' : ''}`} key={snap.id}>
                  <div className="rollback-card-head">
                    <div>
                      <span className={`tag ${snap.source === 'ai-plan' ? 'accent' : ''}`}>{sourceBadge[snap.source]}</span>
                      <strong>{snap.label}</strong>
                    </div>
                    <small className="mono muted">{dateTime(snap.createdAt)}</small>
                  </div>
                  <div className="rollback-meta">
                    <span>구도: {sp.framing || '기본'}</span>
                    <span>크기: {sp.width && sp.height ? `${sp.width}×${sp.height}` : '기본'}</span>
                  </div>
                  <pre className="module-card-preview">{sp.prompt || '(태그 비어 있음)'}{sp.naturalLanguage ? `\n\n[V5 자연어]\n${sp.naturalLanguage}` : ''}</pre>
                  <div className="button-row end">
                    <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => {
                      await api(`/api/projects/${project.id}/rollback`, 'POST', { snapshotId: snap.id, presetKey: preset.key, restoreImageSelections: restoreImages });
                      await refresh();
                      onRolledBack?.();
                      setNotice(`‘${preset.label}’ 프리셋만 ‘${snap.label}’ 시점으로 롤백했어요!`);
                      await loadAll();
                    })}><RotateCcw size={14} />이 프리셋만 롤백</Button>
                  </div>
                </div>];
              })}
            </div>
          )}
        </div>
      )}

      {!isInitialLoading && tab === 'folder' && folderSummary && (
        <div className="stack">
          <div className="rollback-card ai-snap">
            <div className="rollback-card-head">
              <div>
                <span className="tag accent"><Sparkles size={12} /> AI 일괄 롤백</span>
                <strong>‘{folderName}’ 폴더 — 마지막 AI 디자인 직전으로 일괄 롤백</strong>
              </div>
              <small className="mono muted">대상 {folderSummary.lastAiEligible.length} / {folderSummary.projectCount}명</small>
            </div>
            <p className="field-hint">AI가 폴더 전체 캐릭터를 잘못 이해해서 망쳤을 때, 이 폴더 안의 각 캐릭터를 마지막 <code>apply_character_plan</code> 직전 상태로 한 번에 되돌려요.</p>
            {folderSummary.lastAiEligible.length > 0 && (
              <div className="rollback-meta">
                <span>복원 대상: {folderSummary.lastAiEligible.slice(0, 8).map(x => x.projectName).join(', ')}{folderSummary.lastAiEligible.length > 8 ? ` 외 ${folderSummary.lastAiEligible.length - 8}명` : ''}</span>
              </div>
            )}
            <div className="button-row end">
              <Button variant="primary" busy={task.busy} disabled={loading || folderSummary.lastAiEligible.length === 0} onClick={() => void task.run(async () => {
                const res = await api<{ restored: number; skipped: number }>(`/api/folders/${folderRouteKey}/rollback`, 'POST', { mode: 'last-ai', restoreImageSelections: restoreImages });
                await refresh();
                onRolledBack?.();
                setNotice(`폴더 내 ${res.restored}명 캐릭터를 마지막 AI 작업 직전으로 일괄 롤백했어요! (롤백 직전 상태도 폴더 백업으로 자동 저장됨)`);
                await loadAll();
              })}><RotateCcw size={15} />마지막 AI 작업 직전으로 폴더 전체 롤백 ({folderSummary.lastAiEligible.length}명)</Button>
            </div>
          </div>

          <div className="style-save-row">
            <Field label={`‘${folderName}’ 폴더 전체 수동 백업 만들기`} hint="폴더 단위 AI 작업이나 화풍 변경 전에 체크포인트를 남겨 두세요.">
              <input value={checkpointLabel} onChange={e => setCheckpointLabel(e.target.value)} placeholder="예: 폴더 전체 작업 전 백업" />
            </Field>
            <Button busy={task.busy} disabled={loading || folderSummary.projectCount === 0} onClick={() => void task.run(async () => {
              const res = await api<{ count: number }>(`/api/folders/${folderRouteKey}/snapshots`, 'POST', { label: checkpointLabel.trim() || undefined });
              setCheckpointLabel('');
              setNotice(`‘${folderName}’ 폴더의 캐릭터 ${res.count}명을 한 번에 백업했어요.`);
              await loadAll();
            })}><BookmarkPlus size={15} />폴더 백업</Button>
          </div>

          {folderSummary.batches.length > 0 && (
            <section className="form-section">
              <h3>폴더 일괄 백업 · 작업 기록 ({folderSummary.batches.length})</h3>
              <div className="rollback-list">
                {folderSummary.batches.map(batch => (
                  <div className="rollback-card" key={batch.batchId}>
                    <div className="rollback-card-head">
                      <div>
                        <span className="tag">{sourceBadge[batch.source]}</span>
                        <strong>{batch.label}</strong>
                      </div>
                      <small className="mono muted">{dateTime(batch.createdAt)} · {batch.count}명</small>
                    </div>
                    <div className="rollback-meta">
                      <span>포함 캐릭터: {batch.projectNames.slice(0, 8).join(', ')}{batch.projectNames.length > 8 ? ` 외 ${batch.projectNames.length - 8}명` : ''}</span>
                    </div>
                    <div className="button-row end">
                      <Button variant="primary" busy={task.busy} disabled={loading} onClick={() => void task.run(async () => {
                        const res = await api<{ restored: number }>(`/api/folders/${folderRouteKey}/rollback`, 'POST', { mode: 'batch', batchId: batch.batchId, restoreImageSelections: restoreImages });
                        await refresh();
                        onRolledBack?.();
                        setNotice(`‘${batch.label}’ 시점으로 폴더 내 ${res.restored}명을 롤백했어요!`);
                        await loadAll();
                      })}><RotateCcw size={14} />이 시점으로 폴더 롤백</Button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  </Dialog>;
}
