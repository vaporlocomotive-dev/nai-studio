import { useEffect, useId, useRef, useState, type ReactNode, type ButtonHTMLAttributes } from 'react';
import { AlertCircle, Check, Copy, LoaderCircle, X } from 'lucide-react';
import { errorMessage } from './api';

export function Button({ busy, variant = 'default', className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; variant?: 'default' | 'primary' | 'ghost' | 'danger' }) {
  return <button type="button" {...props} disabled={props.disabled || busy} aria-busy={busy || undefined} className={`button ${variant} ${className}`}>{busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : null}{children}</button>;
}

export function IconButton({ label, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" {...props} className={`icon-button ${props.className || ''}`} aria-label={label} title={label}>{children}</button>;
}

export function Dialog({ title, subtitle, children, onClose, className = '', footer }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; className?: string; footer?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pointerDownOutside = useRef(false);
  const id = useId();
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const preferred = element.querySelector<HTMLElement>('[autofocus], .dialog-body input:not([type="file"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([disabled]), .dialog-body textarea:not([disabled]), .dialog-body select:not([disabled])');
    (preferred ?? element).focus({ preventScroll: true });
    return () => element.close();
  }, []);
  const isOutsideRect = (element: HTMLDialogElement, clientX: number, clientY: number) => {
    const rect = element.getBoundingClientRect();
    return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
  };
  return <dialog
    ref={dialog}
    tabIndex={-1}
    className={`dialog ${className}`}
    aria-labelledby={id}
    onCancel={event => { event.preventDefault(); close.current(); }}
    onPointerDown={event => {
      pointerDownOutside.current = event.target === event.currentTarget && isOutsideRect(event.currentTarget, event.clientX, event.clientY);
    }}
    onClick={event => {
      if (pointerDownOutside.current && event.target === event.currentTarget && isOutsideRect(event.currentTarget, event.clientX, event.clientY)) {
        close.current();
      }
      pointerDownOutside.current = false;
    }}
  >
    <header className="dialog-header"><div><h2 id={id}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton label="닫기" onClick={onClose}><X size={18} /></IconButton></header>
    <div className="dialog-body">{children}</div>
    {footer && <footer className="dialog-footer">{footer}</footer>}
  </dialog>;
}

export function Field({ label, hint, children, className = '' }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return <label className={`field ${className}`}><span className="field-label">{label}</span>{children}{hint && <span className="field-hint">{hint}</span>}</label>;
}

export function Toggle({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return <label className={`toggle-row ${disabled ? 'disabled' : ''}`}><span><span className="toggle-label">{label}</span>{hint && <span className="field-hint">{hint}</span>}</span><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} /><span className="switch" aria-hidden="true" /></label>;
}

export function ErrorNotice({ message, onDismiss }: { message: string | null; onDismiss?: () => void }) {
  if (!message) return null;
  return <div className="error-notice" role="alert"><AlertCircle size={17} aria-hidden="true" /><span>{message}</span>{onDismiss && <IconButton label="오류 메시지 닫기" onClick={onDismiss}><X size={16} /></IconButton>}</div>;
}

export function useTask(onSuccess?: () => Promise<unknown> | unknown) {
  const [activeCount, setActiveCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  async function run<T>(task: () => Promise<T>): Promise<T | undefined> {
    setActiveCount(c => c + 1); setError(null);
    try { const result = await task(); await onSuccess?.(); return result; }
    catch (failure) { setError(errorMessage(failure)); return undefined; }
    finally { setActiveCount(c => Math.max(0, c - 1)); }
  }
  return { busy: activeCount > 0, error, setError, run };
}

export function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const task = useTask();
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return <><Button busy={task.busy} onClick={() => void task.run(async () => { await navigator.clipboard.writeText(value); setCopied(true); if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = setTimeout(() => setCopied(false), 2500); })}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? '복사됨' : '복사'}</Button><ErrorNotice message={task.error} /></>;
}

export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty-state"><div className="empty-icon">{icon}</div><h3>{title}</h3>{children && <p>{children}</p>}{action}</div>;
}
