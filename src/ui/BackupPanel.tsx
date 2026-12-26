import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Archive, Check, Download, RotateCcw, Upload, X } from 'lucide-react';
import type { Settings, StudioState } from '../shared/types';
import { apiDownload, apiUploadRaw, bytes } from './api';
import { Button, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { THEMES, type ThemeId } from './ThemePicker';

interface RestoreResponse {
  ok: true;
  mode: 'merge' | 'replace';
  includesSecrets: boolean;
  appliedSecrets: boolean;
  theme: string | null;
  restoredSettings: Settings | null;
  counts: {
    folders: number;
    projects: number;
    assets: number;
    styles: number;
    modules: number;
    risuPresets: number;
    llmProfiles: number;
    accounts: number;
  };
  warnings: string[];
}

export function BackupPanel({
  state,
  theme,
  onSelectTheme,
  refresh,
  onSettingsRestored,
  onBusyChange,
}: {
  state: StudioState;
  theme: ThemeId;
  onSelectTheme: (theme: ThemeId) => void;
  refresh: () => Promise<void>;
  onSettingsRestored: (settings: Settings) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [includeHistoryAssets, setIncludeHistoryAssets] = useState(true);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [applySettings, setApplySettings] = useState(true);
  const [restoreSecrets, setRestoreSecrets] = useState(true);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [restoreResult, setRestoreResult] = useState<RestoreResponse | null>(null);

  const fileInput = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const exportTask = useTask();
  const restoreTask = useTask(refresh);
  const anyBusy = restoreTask.busy || exportTask.busy;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    onBusyChange?.(anyBusy);
  }, [anyBusy, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  function selectFile(picked: File | null) {
    if (anyBusy || !picked) return;
    if (!picked.name.toLowerCase().endsWith('.zip')) {
      setFile(null);
      setConfirmReplace(false);
      setRestoreResult(null);
      restoreTask.setError('백업 파일(.zip)만 선택할 수 있어요.');
      return;
    }
    setFile(picked);
    setConfirmReplace(false);
    setRestoreResult(null);
    restoreTask.setError(null);
  }

  async function runExport() {
    setExportNotice(null);
    const res = await apiDownload(
      '/api/backup/export',
      { includeSecrets, includeHistoryAssets, theme },
      `nyoru-studio-backup-${new Date().toISOString().slice(0, 10)}.zip`,
    );
    if (mountedRef.current) {
      setExportNotice(`백업 파일을 다운로드했어요 (${res.filename} · ${bytes(res.size)}).`);
    }
  }

  async function runRestore() {
    if (!file) return;
    const res = await apiUploadRaw<RestoreResponse>('/api/backup/restore', file, {
      'x-restore-mode': mode,
      'x-restore-settings': mode === 'replace' || applySettings ? '1' : '0',
      'x-restore-secrets': restoreSecrets ? '1' : '0',
    });
    if (!mountedRef.current) return;
    if (res.restoredSettings) onSettingsRestored(res.restoredSettings);
    if (res.theme && THEMES.some(t => t.id === res.theme)) onSelectTheme(res.theme as ThemeId);
    setRestoreResult(res);
    setConfirmReplace(false);
  }

  return <div className="settings-content">
    <div className="inline-note">
      <Archive size={18} />
      <p>
        프로그램 전체 설정(화풍·생성 설정·테마·모듈·RisuAI 프리셋·내장 AI 프로필)과 모든 폴더·캐릭터·이미지·스냅샷을 하나의 ZIP으로 백업하고 다른 PC나 Docker 컨테이너로 그대로 복원할 수 있어요.
      </p>
    </div>

    <section className="form-section">
      <h3>전체 백업 내보내기 (.zip)</h3>
      <p className="field-hint">
        현재 작업실: 폴더 {state.folders.length}개 · 캐릭터 {state.projects.length}명 · 에셋 {state.assets.length}장 · 화풍 {state.styles.length}개 · 모듈 {state.modules.length}개
      </p>
      <Toggle
        label="이전 후보·히스토리 이미지까지 모두 포함"
        hint="끄면 현재 채택된 대표 이미지와 레퍼런스만 담아 용량을 줄여요."
        checked={includeHistoryAssets}
        disabled={anyBusy}
        onChange={value => { setIncludeHistoryAssets(value); setExportNotice(null); }}
      />
      <Toggle
        label="계정 토큰 · 내장 AI API 키 포함 (내 PC / Docker 이전 전용)"
        hint="켜면 NovelAI 계정 토큰과 내장 LLM API 키가 백업 ZIP에 평문으로 담겨 다른 OS·컨테이너로 옮길 때 다시 입력하지 않아도 돼요."
        checked={includeSecrets}
        disabled={anyBusy}
        onChange={value => { setIncludeSecrets(value); setExportNotice(null); }}
      />
      {includeSecrets && (
        <div className="design-notice" role="status">
          <AlertTriangle size={15} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
          이 옵션으로 만든 ZIP에는 NovelAI 토큰과 AI API 키가 들어 있어요. 절대 외부에 공유하거나 업로드하지 말고 안전한 곳에 보관하세요.
        </div>
      )}
      <ErrorNotice message={exportTask.error} onDismiss={() => exportTask.setError(null)} />
      {exportNotice && <p className="selection-notice" role="status"><Check size={14} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />{exportNotice}</p>}
      <div className="button-row end">
        <Button variant="primary" busy={exportTask.busy} disabled={restoreTask.busy} onClick={() => void exportTask.run(runExport)}>
          <Download size={16} />전체 백업 다운로드 (.zip)
        </Button>
      </div>
    </section>

    <section className="form-section">
      <h3>백업 파일에서 복원 (.zip)</h3>
      <input
        ref={fileInput}
        type="file"
        className="visually-hidden"
        accept=".zip,application/zip"
        onChange={event => {
          selectFile(event.target.files?.[0] ?? null);
          event.target.value = '';
        }}
      />
      <button
        type="button"
        className={`dropzone ${drag ? 'dragging' : ''}`}
        disabled={anyBusy}
        onClick={() => fileInput.current?.click()}
        onDragOver={event => { event.preventDefault(); if (!anyBusy) setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={event => {
          event.preventDefault();
          setDrag(false);
          if (anyBusy) return;
          selectFile(event.dataTransfer.files?.[0] ?? null);
        }}
      >
        <Upload size={28} />
        <strong>{file ? file.name : '전체 백업 ZIP 파일을 놓거나 선택하세요'}</strong>
        <span>{file ? `${bytes(file.size)} · 다른 파일을 고르려면 클릭하세요` : 'nyoru-studio-backup-*.zip · 폴더 전용 백업은 상단 [파일 가져오기] 사용'}</span>
      </button>
      {file && (
        <div className="compact-row">
          <Archive size={16} />
          <span className="grow truncate">{file.name}</span>
          <small>{bytes(file.size)}</small>
          <IconButton label="선택한 백업 파일 해제" disabled={anyBusy} onClick={() => { setFile(null); setConfirmReplace(false); setRestoreResult(null); }}>
            <X size={15} />
          </IconButton>
        </div>
      )}

      <Field label="복원 방식">
        <select value={mode} disabled={anyBusy} onChange={event => { setMode(event.target.value as 'merge' | 'replace'); setConfirmReplace(false); }}>
          <option value="merge">병합 복원 (권장 — 기존 캐릭터·폴더 유지 + 백업 항목 추가/갱신)</option>
          <option value="replace">전체 덮어쓰기 (현재 작업실 데이터를 지우고 백업 시점 그대로 복원)</option>
        </select>
      </Field>

      {mode === 'merge' && (
        <Toggle
          label="스튜디오 공통 설정·화풍·모듈·Risu 프리셋 설정도 함께 적용"
          hint="끄면 현재 스튜디오 설정과 화풍은 유지하고, 캐릭터·폴더·에셋만 추가/병합해요."
          checked={applySettings}
          onChange={setApplySettings}
          disabled={anyBusy}
        />
      )}

      <Toggle
        label="백업에 포함된 계정 토큰 · AI API 키도 함께 복원"
        hint="백업 파일에 키가 없는 경우에는 현재 등록된 키가 그대로 유지돼요."
        checked={restoreSecrets}
        onChange={setRestoreSecrets}
        disabled={anyBusy}
      />

      {mode === 'replace' && (
        <div className="design-notice">
          전체 덮어쓰기를 실행하면 현재 작업실의 폴더·캐릭터·이미지·스냅샷이 백업 파일의 내용으로 완전히 교체됩니다. (실행 중인 대기열은 일시정지됩니다.)
        </div>
      )}

      <ErrorNotice message={restoreTask.error} onDismiss={() => restoreTask.setError(null)} />

      {restoreResult && (
        <div className="import-result" role="status">
          <strong>
            {restoreResult.mode === 'replace' ? '전체 덮어쓰기 복원을 완료했어요.' : '병합 복원을 완료했어요.'}
          </strong>
          <p>
            폴더 {restoreResult.counts.folders}개 · 캐릭터 {restoreResult.counts.projects}명 · 이미지 {restoreResult.counts.assets}장 · 화풍 {restoreResult.counts.styles}개 · 모듈 {restoreResult.counts.modules}개 · Risu 프리셋 {restoreResult.counts.risuPresets}개 · AI 프로필 {restoreResult.counts.llmProfiles}개
            {restoreResult.appliedSecrets ? ` · 계정 ${restoreResult.counts.accounts}개` : ''}
          </p>
          {restoreResult.warnings.length > 0 && (
            <ul>{restoreResult.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          )}
        </div>
      )}

      <div className="button-row end">
        {mode === 'replace' ? (
          !confirmReplace ? (
            <Button variant="danger" disabled={!file || anyBusy} onClick={() => setConfirmReplace(true)}>
              <RotateCcw size={16} />전체 덮어쓰기 복원
            </Button>
          ) : (
            <>
              <Button disabled={anyBusy} onClick={() => setConfirmReplace(false)}>취소</Button>
              <Button variant="danger" busy={restoreTask.busy} disabled={!file || exportTask.busy} onClick={() => void restoreTask.run(runRestore)}>
                <RotateCcw size={16} />정말 전체 덮어쓰기 복원 실행
              </Button>
            </>
          )
        ) : (
          <Button variant="primary" busy={restoreTask.busy} disabled={!file || exportTask.busy} onClick={() => void restoreTask.run(runRestore)}>
            <RotateCcw size={16} />병합 복원 실행
          </Button>
        )}
      </div>
    </section>
  </div>;
}
