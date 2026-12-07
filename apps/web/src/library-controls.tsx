import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError, errorText, request } from './api';

export type LibraryProps = { onUnauthorized: () => void };

export function viewError(error: unknown, onUnauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return ''; }
  return errorText(error);
}

export function useLibraryRead<T>(path: string | null, version: number, onUnauthorized: () => void) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>();
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    void request<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, data });
    }).catch(failure => {
      if (controller.signal.aborted) return;
      const error = viewError(failure, onUnauthorized);
      setResult(previous => ({ path, data: previous?.path === path ? previous.data : undefined, error }));
    });
    return () => controller.abort();
  }, [path, version, onUnauthorized]);
  return result?.path === path ? result : undefined;
}

export function ErrorBanner({ message }: { message?: string }) {
  return message ? <p className="alert failure" role="alert">{message}</p> : null;
}

export function Dialog({ title, onClose, busy, children }: { title: string; onClose: () => void; busy: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const modal = ref.current;
    if (!modal) return;
    const previous = document.activeElement;
    modal.showModal();
    modal.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => { modal.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  return <dialog className="resource-dialog library-dialog" ref={ref} aria-labelledby={titleId}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
    }}>
    <header className="panel-heading"><h2 id={titleId}>{title}</h2>
      <button className="btn button-icon" type="button" onClick={onClose} disabled={busy} aria-label="关闭对话框">×</button>
    </header>
    {children}
  </dialog>;
}

export function Editor({ title, action, onClose, onDone, onUnauthorized, submit, children }: LibraryProps & {
  title: string; action: string; onClose: () => void; onDone: () => void;
  submit: (form: FormData) => Promise<unknown>; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = new FormData(event.currentTarget);
    inFlight.current = true;
    setBusy(true);
    setError('');
    try { await submit(form); onDone(); }
    catch (failure) { setError(viewError(failure, onUnauthorized)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={title} onClose={onClose} busy={busy}>
    <form className="panel-body form" onSubmit={event => void save(event)}>
      <fieldset className="resource-fields" disabled={busy}>{children}</fieldset>
      <ErrorBanner message={error} />
      <div className="resource-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="submit" className={action === '确认删除' ? 'btn resource-danger' : 'btn primary'} disabled={busy}>{busy ? '正在处理…' : action}</button>
      </div>
    </form>
  </Dialog>;
}
