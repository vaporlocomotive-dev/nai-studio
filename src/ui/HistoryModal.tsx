import { Check, Download, ExternalLink, History, Paintbrush, Trash2 } from 'lucide-react';
import type { Asset, Preset, Project } from '../shared/types';
import { api, bytes, dateTime } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, IconButton, useTask } from './components';

export function HistoryModal({ project, preset, assets, onClose, onEdit, refresh }: {
  project: Project;
  preset: Preset;
  assets: Asset[];
  onClose: () => void;
  onEdit: (asset: Asset) => void;
  refresh: () => Promise<void>;
}) {
  const task = useTask(refresh);
  const currentAsset = assets.find(item => item.id === preset.resultAssetId);
  const historyAssets = assets
    .filter(item => item.projectId === project.id && item.presetId === preset.id && item.id !== currentAsset?.id && item.kind !== 'reference')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  async function adoptAsset(target: Asset) {
    await task.run(async () => {
      if (target.presetId) {
        await api(`/api/assets/${target.id}/select`, 'POST');
      } else {
        const response = await fetch(target.url);
        if (!response.ok) throw new Error('원본 이미지를 읽지 못했어요.');
        const blob = await response.blob();
        const form = new FormData();
        form.append('file', blob, target.filename);
        form.append('kind', 'imported');
        form.append('presetId', preset.id);
        await api(`/api/projects/${project.id}/assets`, 'POST', form);
      }
    });
  }

  return <Dialog className="history-modal-dialog" title={`${preset.label} · 이전 이미지 기록`} subtitle="현재 채택된 이미지와 이전에 생성·수정한 이미지를 크게 비교하고 원하는 버전으로 바로 바꿀 수 있어요." onClose={onClose} footer={<Button onClick={onClose}>닫기</Button>}>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
    <div className="history-modal-layout">
      <section className="history-current-panel">
        <div className="section-heading">
          <h3>현재 채택된 이미지</h3>
          {currentAsset?.generation && <span className="mono muted">Seed {currentAsset.generation.seed}</span>}
        </div>
        {currentAsset ? <div className="history-featured-card">
          <div className="history-featured-img">
            <img src={currentAsset.url} alt={`${project.name} ${preset.label}`} width={currentAsset.width} height={currentAsset.height} />
          </div>
          <div className="asset-meta">
            <span>{currentAsset.width} × {currentAsset.height}</span>
            <span>{bytes(currentAsset.size)}</span>
            <span>{dateTime(currentAsset.createdAt)}</span>
          </div>
          <div className="button-row">
            <Button onClick={() => { onClose(); onEdit(currentAsset); }}><Paintbrush size={14} />편집</Button>
            <a className="button ghost" href={currentAsset.url} target="_blank" rel="noreferrer"><ExternalLink size={14} />원본 열기</a>
            <a className="button ghost" href={currentAsset.url} download={currentAsset.filename}><Download size={14} />저장</a>
          </div>
        </div> : <EmptyState icon={<History size={26} />} title="현재 채택된 이미지가 없어요" />}
      </section>

      <section className="history-previous-panel">
        <div className="section-heading">
          <h3>이전 이미지 ({historyAssets.length}개)</h3>
        </div>
        {historyAssets.length === 0 ? <EmptyState icon={<History size={26} />} title="보관된 이전 이미지가 아직 없어요">이미지를 다시 생성하거나 편집하면 이전 버전이 여기에 자동 보관돼요.</EmptyState> : <div className="history-modal-grid">
          {historyAssets.map(old => <div className="history-modal-card" key={old.id}>
            <div className="history-modal-thumb">
              <img loading="lazy" src={old.url} alt={`${preset.label} 이전 이미지`} width={old.width} height={old.height} />
            </div>
            <div className="asset-meta">
              <span>{old.width} × {old.height}</span>
              <span>{old.generation ? `Seed ${old.generation.seed}` : old.kind}</span>
              <span>{dateTime(old.createdAt)}</span>
            </div>
            <div className="button-row">
              <Button variant="primary" busy={task.busy} onClick={() => void adoptAsset(old)}><Check size={14} />이 이미지로 교체</Button>
              <IconButton label="이 이미지 편집" disabled={task.busy} onClick={() => { onClose(); onEdit(old); }}><Paintbrush size={15} /></IconButton>
              <IconButton label="이전 이미지 삭제" disabled={task.busy} onClick={() => void task.run(() => api(`/api/assets/${old.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton>
            </div>
          </div>)}
        </div>}
      </section>
    </div>
  </Dialog>;
}

export function LightboxModal({ project, preset, asset, onClose, onOpenHistory }: {
  project: Project;
  preset: Preset;
  asset: Asset;
  onClose: () => void;
  onOpenHistory: () => void;
}) {
  return <Dialog className="lightbox-dialog" title={`${project.name} · ${preset.label}`} subtitle={`${preset.key} · ${asset.width} × ${asset.height}${asset.generation ? ` · Seed ${asset.generation.seed}` : ''}`} onClose={onClose} footer={<>
    <Button onClick={() => { onClose(); onOpenHistory(); }}><History size={15} />이전 이미지 기록 보기</Button>
    <a className="button" href={asset.url} target="_blank" rel="noreferrer"><ExternalLink size={15} />새 탭 원본</a>
    <Button variant="primary" onClick={onClose}>닫기</Button>
  </>}>
    <div className="lightbox-viewport">
      <img src={asset.url} alt={`${project.name} ${preset.label}`} width={asset.width} height={asset.height} />
    </div>
  </Dialog>;
}
