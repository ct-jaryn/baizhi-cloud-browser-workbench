import { useRef, useState } from 'react';
import type { HumanControlView } from '../../../packages/browser/human-control.js';
import { ApiError, errorText, request, taskPath } from './api';
import { BrowserHandoff } from './browser-handoff';
import type { HandoffGate } from './browser-handoff';
import { BrowserEgress } from './browser-egress';
import type { EgressControl } from './browser-egress';

type Grant = { grantId: string; url: string; expiresAt?: string };
type Download = { id: string; filename: string; state: 'receiving' | 'ready' | 'failed'; bytes?: number; downloadPath?: string };
const handoffLabel: Record<HumanControlView['status'], string> = {
  none: '当前没有人工处理', waiting: '等待进入人工处理', in_progress: '人工操作中', completed: '已交还',
  cancelled: '已取消', expired: '已到期', revoked: '已撤销', unknown: '当前控制状态待核对',
};

export function BrowserInspection({ taskId, readOnly = false, handoff, egress, onUnauthorized }: {
  taskId: string; readOnly?: boolean;
  handoff?: { revision: number; allowed: boolean; disabled: boolean; closing: boolean; checkOnOpen?: boolean; onGate: (gate: HandoffGate) => void };
  egress?: EgressControl;
  onUnauthorized: () => void;
}) {
  const base = taskPath(taskId) + '/browser';
  const [grant, setGrant] = useState<Grant | null>(null);
  const [allowTakeover, setAllowTakeover] = useState(false);
  const [human, setHuman] = useState<HumanControlView>();
  const [downloads, setDownloads] = useState<Download[]>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const viewRequests = useRef<Partial<Record<'view' | 'view_takeover', string>>>({});

  async function act(name: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(name);
    setError('');
    try { await action(); }
    catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else setError(errorText(failure));
    } finally { setBusy(''); }
  }

  const controlLabel = human?.controlState === 'human' ? '人工操作中' : human?.controlState === 'human_action_pending'
    ? '等待进入人工处理' : human ? handoffLabel[human.status] : undefined;

  function createView() {
    return act('view', async () => {
      const scope = !readOnly && allowTakeover ? 'view_takeover' : 'view';
      viewRequests.current[scope] ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const response = await request<{ grant: Grant }>(base + '/view', { body: { requestId: viewRequests.current[scope], scope } });
      setGrant(response.grant);
    });
  }

  function revokeView() {
    return act('revoke', async () => {
      if (!grant) return;
      await request(base + '/view/' + encodeURIComponent(grant.grantId), { method: 'DELETE' });
      setGrant(null);
      viewRequests.current = {};
    });
  }

  return <div className="detail-block">
    <div className="actions">
      {grant ? <>
        <a className="btn" href={grant.url} target="_blank" rel="noreferrer">{!readOnly && allowTakeover ? '打开可接管观看' : '打开只读观看'}</a>
        <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void revokeView()}>撤销观看链接</button>
      </> : <>
        {!readOnly ? <label className="quiet"><input type="checkbox" checked={allowTakeover} disabled={Boolean(busy)} onChange={event => setAllowTakeover(event.target.checked)} /> 允许观看者在百智云内确认接管</label> : null}
        <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void createView()}>
          {busy === 'view' ? '签发中…' : readOnly ? '生成只读观看链接' : '生成观看链接'}
        </button>
      </>}
      {!handoff ? <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void act('control', async () => {
        setHuman((await request<{ human: HumanControlView | null }>(base + '/handoff')).human ?? undefined);
      })}>{busy === 'control' ? '查询中…' : '查询控制状态'}</button> : null}
      <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void act('files', async () => {
        setDownloads((await request<{ downloads: Download[] }>(base + '/downloads')).downloads);
      })}>{busy === 'files' ? '读取中…' : '查看下载文件'}</button>
    </div>
    {handoff ? <BrowserHandoff key={handoff.revision} path={base + '/handoff'} {...handoff} onUnauthorized={onUnauthorized} /> : null}
    {!handoff && human ? <p role="status" className="quiet">{controlLabel}
      {human.expiresAt && human.expiryKind ? ` · ${human.expiryKind === 'enter_before' ? '进入期限' : '操作期限'} ${new Date(human.expiresAt).toLocaleString('zh-CN')}` : null}
    </p> : null}
    <BrowserEgress key={egress?.revision ?? 'read-only'} path={base + '/egress'} control={egress} onUnauthorized={onUnauthorized} />
    {downloads && <div className="detail-block">
      <p className="quiet">云端文件在会话关闭前可取回。</p>
      {downloads.length ? <ul aria-label="当前会话下载文件">{downloads.map(file => <li key={file.id}>
        {file.downloadPath ? <a href={file.downloadPath}>{file.filename}</a> : <span>{file.filename} · {file.state === 'receiving'
          ? '接收中' : file.state === 'failed' ? '下载失败' : '暂不可取回'}</span>}
        {typeof file.bytes === 'number' ? <small> · {file.bytes.toLocaleString('zh-CN')} 字节</small> : null}
      </li>)}</ul> : <p className="quiet">当前会话没有下载文件。</p>}
    </div>}
    {error ? <p className="alert failure" role="alert">{error}</p> : null}
  </div>;
}
