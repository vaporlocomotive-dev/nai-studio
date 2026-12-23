import { useState } from 'react';
import { BookOpen, Check, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { GuideModule, StudioState } from '../shared/types';
import { api } from './api';
import { Button, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

export function ModulesPanel({ state, refresh }: { state: StudioState; refresh: () => Promise<void> }) {
  const modules = state.modules ?? [];
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState('');
  const task = useTask(refresh);

  function startCreate() {
    setEditingId(null);
    setName('');
    setDescription('');
    setContent('');
    setCreating(true);
  }

  function startEdit(mod: GuideModule) {
    setCreating(false);
    setEditingId(mod.id);
    setName(mod.name);
    setDescription(mod.description);
    setContent(mod.content);
  }

  function cancelForm() {
    setCreating(false);
    setEditingId(null);
  }

  return <div className="settings-content">
    <div className="inline-note">
      <BookOpen size={20} />
      <p><strong>ON</strong> 상태인 모듈만 AI가 이름·설명 목록에서 보고, 필요하다고 판단할 때 직접 꺼내 읽어요. <strong>OFF</strong>로 꺼 둔 모듈은 AI에게 보이지 않고 읽을 수 없어요.</p>
    </div>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    <div className="section-heading">
      <h3>등록된 모듈 ({modules.filter(m => m.enabled).length} / {modules.length} 활성)</h3>
      {!creating && <Button variant="primary" onClick={startCreate}><Plus size={15} />새 모듈 추가</Button>}
    </div>

    {creating && <form className="module-editor-card" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        await api('/api/modules', 'POST', { name: name.trim(), description: description.trim(), content, enabled: true });
        setCreating(false);
        setName(''); setDescription(''); setContent('');
      });
    }}>
      <div className="module-editor-head">
        <strong>새 가이드 모듈 추가</strong>
        <IconButton label="닫기" onClick={cancelForm}><X size={16} /></IconButton>
      </div>
      <Field label="모듈 이름"><input required value={name} onChange={event => setName(event.target.value)} placeholder="예: 특수 구도·태그 조합 가이드" /></Field>
      <Field label="간단한 설명 (선택)"><input value={description} onChange={event => setDescription(event.target.value)} placeholder="예: 특정 포즈·표정·복장 조합 시 AI가 참고할 규칙" /></Field>
      <Field label="가이드 내용 (AI가 읽을 프롬프트)" hint="태그 조합, 구도 설명, 사용 방법, 금지 사항 등을 자유롭게 적어 주세요.">
        <textarea required rows={9} value={content} onChange={event => setContent(event.target.value)} placeholder={"예시:\n- 특정 구도를 표현할 때는 [태그 A, 태그 B] 조합을 우선 사용하세요.\n- V5 naturalLanguage에는 신체 비율과 시선 방향을 구체적으로 서술하세요."} spellCheck={false} />
      </Field>
      <div className="button-row end">
        <Button onClick={cancelForm}>취소</Button>
        <Button type="submit" variant="primary" busy={task.busy} disabled={!name.trim() || !content.trim()}><Check size={15} />모듈 추가</Button>
      </div>
    </form>}

    {modules.length === 0 && !creating && <EmptyState icon={<BookOpen size={28} />} title="등록된 모듈이 없어요">새 모듈을 추가해 AI가 참고할 태그 조합과 가이드를 만들어 보세요.</EmptyState>}

    <div className="module-list">
      {modules.map(mod => {
        const isEditing = editingId === mod.id;
        return <div className={`module-card ${mod.enabled ? 'enabled' : 'disabled'}`} key={mod.id}>
          {isEditing ? <form className="stack" onSubmit={event => {
            event.preventDefault();
            void task.run(async () => {
              await api(`/api/modules/${mod.id}`, 'PATCH', { name: name.trim(), description: description.trim(), content });
              setEditingId(null);
            });
          }}>
            <div className="module-editor-head">
              <strong>{mod.builtin ? '내장 모듈 편집' : '모듈 편집'}</strong>
              <IconButton label="편집 닫기" onClick={cancelForm}><X size={16} /></IconButton>
            </div>
            <Field label="모듈 이름"><input required value={name} onChange={event => setName(event.target.value)} /></Field>
            <Field label="설명"><input value={description} onChange={event => setDescription(event.target.value)} /></Field>
            <Field label="가이드 내용"><textarea required rows={11} value={content} onChange={event => setContent(event.target.value)} spellCheck={false} /></Field>
            <div className="button-row end">
              {mod.builtin && <Button busy={task.busy} onClick={() => void task.run(async () => { const reset = await api<GuideModule>(`/api/modules/${mod.id}/reset`, 'POST', {}); setName(reset.name); setDescription(reset.description); setContent(reset.content); })}><RotateCcw size={14} />기본값 복원</Button>}
              <Button onClick={cancelForm}>취소</Button>
              <Button type="submit" variant="primary" busy={task.busy} disabled={!name.trim() || !content.trim()}><Check size={15} />저장</Button>
            </div>
          </form> : <>
            <div className="module-card-head">
              <div className="module-card-title">
                <strong>{mod.name}</strong>
                <span className={`tag ${mod.builtin ? 'accent' : ''}`}>{mod.builtin ? '내장' : '사용자'}</span>
              </div>
              <div className="module-card-controls">
                <Button variant="ghost" disabled={task.busy} onClick={() => startEdit(mod)}><Pencil size={14} />편집</Button>
                {mod.builtin
                  ? <IconButton label={`${mod.name} 기본값 복원`} disabled={task.busy} onClick={() => void task.run(() => api(`/api/modules/${mod.id}/reset`, 'POST', {}))}><RotateCcw size={15} /></IconButton>
                  : <IconButton label={`${mod.name} 삭제`} disabled={task.busy} onClick={() => void task.run(() => api(`/api/modules/${mod.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton>}
              </div>
            </div>
            {mod.description && <p className="module-card-desc">{mod.description}</p>}
            <pre className="module-card-preview">{mod.content.length > 260 ? `${mod.content.slice(0, 260)}…` : mod.content}</pre>
            <Toggle label={mod.enabled ? 'ON · AI가 필요할 때 이 모듈을 읽을 수 있어요' : 'OFF · 숨김 및 읽기 차단 (AI가 볼 수 없음)'} disabled={task.busy} checked={mod.enabled} onChange={enabled => void task.run(() => api(`/api/modules/${mod.id}`, 'PATCH', { enabled }))} />
          </>}
        </div>;
      })}
    </div>
  </div>;
}
