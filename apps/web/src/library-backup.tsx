import { useEffect, useRef, useState } from 'react';
import { ApiError, request } from './api';
import { ErrorBanner, useLibraryRead } from './library-controls';
import { PanelHeading, timeText } from './task-view';

const path = '/api/operations/library-backup';
const format = 'jaryn-web-library-backup';
const fileLimit = 16 * 1024 * 1024;
const previewLifetime = 30 * 60_000;
const labels = { projects: '知识项目', memoryGroups: '记忆分组' };
type Section = keyof typeof labels;
type Counts = { projects: number; documents: number; memoryGroups: number; memoryItems: number };
type Folder = { id: string; name: string };
type LibraryPreview = { eligible: boolean; digest: string; previewId: string; sections: Section[]; counts: Counts;
  existing: Pick<Counts, 'projects' | 'memoryGroups'>; blockers: string[]; alreadyApplied: boolean };
type LibraryReceipt = { applied: true; digest: string; sections: Section[]; requestId: string; counts: Counts;
  alreadyApplied: boolean; createdAt: string };
type Prepared = { backup: object; preview: LibraryPreview; expiresAt: number; sections: Section[] };
type Operation = 'download' | 'preview' | 'apply';

const sectionsAvailable: Section[] = ['projects', 'memoryGroups'];
const operationErrors: Record<Operation, string> = {
  download: '无法下载资料库快照，请稍后重试。',
  preview: '无法预检资料库快照，请核对文件后重试。',
  apply: '未收到恢复回执。可重试同一个请求，或重新预检核对。',
};
const sizeMessage = '文件超过本次操作的大小上限。请按资料分类或单个项目、分组下载快照。';
const messages: Record<string, string> = {
  request_too_large: sizeMessage,
  backup_too_large: sizeMessage,
  permission_denied: '资料库备份和恢复需要工作区管理员权限。',
  knowledge_not_found: '所选项目或分组已不可用，请重新选择下载范围。',
  backup_digest_changed: '文件或恢复范围与预检不一致，请重新预检。',
  backup_checksum_mismatch: '文件内容与快照校验值不一致，请使用原始下载文件。',
  backup_invalid: '快照格式或内容无效，请检查文件。',
  backup_import_invalid: '请选择有效的资料库快照及恢复范围。',
  backup_no_selected_library: '快照中没有所选范围的数据。',
  backup_preflight_required: '请重新预检当前文件及所选范围，再确认恢复。',
  library_restore_group_limit: '所选恢复范围超过项目或分组数量上限。',
  library_restore_item_limit: '所选恢复范围超过文档或记忆条目数量上限。',
  library_restore_target_changed: '当前资料库在预检后发生变化。请重新预检，再核对恢复范围。',
  idempotency_conflict: '恢复请求编号与当前文件或范围不一致，请重新预检。',
};
const explainCode = (code: string) => Object.hasOwn(messages, code) ? messages[code] : undefined;

function CountsList({ counts }: { counts: Counts }) {
  return <dl className="facts">
    <div><dt>知识项目</dt><dd>{counts.projects}</dd></div>
    <div><dt>文档</dt><dd>{counts.documents}</dd></div>
    <div><dt>记忆分组</dt><dd>{counts.memoryGroups}</dd></div>
    <div><dt>记忆条目</dt><dd>{counts.memoryItems}</dd></div>
  </dl>;
}

function sameSections(first: Section[], second: Section[]) {
  return first.length === second.length && second.every(section => first.includes(section));
}

export function LibraryBackup({ onUnauthorized, allowRestore = true }: { onUnauthorized: () => void; allowRestore?: boolean }) {
  const [exportSection, chooseExportSection] = useState<Section | ''>('');
  const [groupId, chooseGroup] = useState('');
  const [folderVersion, refreshFolders] = useState(0);
  const pathToFolders = exportSection === 'projects' ? '/api/knowledge/projects' : exportSection === 'memoryGroups' ? '/api/memory/groups' : null;
  const folders = useLibraryRead<{ projects?: Folder[]; groups?: Folder[] }>(pathToFolders, folderVersion, onUnauthorized);
  const options = (exportSection === 'projects' ? folders?.data?.projects : folders?.data?.groups) ?? [];
  const [file, setFile] = useState<File | null>(null);
  const [sections, setSections] = useState<Section[]>([]);
  const [prepared, setPrepared] = useState<Prepared>();
  const [receipt, setReceipt] = useState<LibraryReceipt>();
  const [confirmed, setConfirmed] = useState(false);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<Operation>();
  const [downloadError, setDownloadError] = useState('');
  const [importError, setImportError] = useState('');
  const attempt = useRef<{ previewId: string; requestId: string }>(null);
  const inFlight = useRef<AbortController>(null);
  useEffect(() => () => inFlight.current?.abort(), []);

  const expiresAt = prepared?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(() => { setExpired(true); setConfirmed(false); }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  function clearPreview() {
    attempt.current = null;
    setPrepared(undefined);
    setReceipt(undefined);
    setConfirmed(false);
    setExpired(false);
    setImportError('');
  }

  function failure(error: unknown, operation: Operation) {
    const setter = operation === 'download' ? setDownloadError : setImportError;
    if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return; }
    if (operation === 'apply' && error instanceof ApiError &&
      ['backup_digest_changed', 'backup_preflight_required', 'library_restore_target_changed', 'idempotency_conflict'].includes(error.code)) {
      attempt.current = null;
      setPrepared(undefined);
      setConfirmed(false);
    }
    const known = error instanceof ApiError
      ? explainCode(error.code) || (error.status === 403 ? messages.permission_denied : '') : '';
    setter(known || operationErrors[operation]);
  }

  async function run(operation: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(operation);
    if (operation === 'download') setDownloadError('');
    else setImportError('');
    try { await action(AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])); }
    catch (error) { if (!controller.signal.aborted) failure(error, operation); }
    finally {
      if (!controller.signal.aborted) { inFlight.current = null; setBusy(undefined); }
    }
  }

  function download() {
    return run('download', async signal => {
      const query = new URLSearchParams();
      if (exportSection) query.set('section', exportSection);
      if (groupId) query.set('groupId', groupId);
      const response = await fetch(path + (query.size ? '?' + query : ''), { credentials: 'same-origin', cache: 'no-store', signal });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new ApiError('', response.status, typeof body?.error?.code === 'string' ? body.error.code : '');
      }
      const blob = await response.blob();
      signal.throwIfAborted();
      const received = response.headers.get('content-disposition') ?? '';
      const filename = /filename="?([a-zA-Z0-9_.-]{1,100}\.json)"?(?:;|$)/i.exec(received)?.[1] ?? 'jaryn-library-backup.json';
      const target = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = target;
      anchor.download = filename;
      try { anchor.click(); }
      finally { window.setTimeout(() => URL.revokeObjectURL(target), 5000); }
    });
  }

  function inspect() {
    if (!file || !sections.length || inFlight.current) return;
    clearPreview();
    return run('preview', async signal => {
      if (file.size > fileLimit) { setImportError('请选择 16 MiB 以内的资料库快照。'); return; }
      let backup: unknown;
      try { backup = JSON.parse(await file.text()); }
      catch { setImportError('请选择有效的资料库快照 JSON 文件。'); return; }
      signal.throwIfAborted();
      if (!backup || typeof backup !== 'object' || Array.isArray(backup) || !('format' in backup) || backup.format !== format) {
        setImportError('请选择从「资料库快照」下载的文件。');
        return;
      }
      const chosen = sectionsAvailable.filter(section => sections.includes(section));
      const expiresAt = Date.now() + previewLifetime;
      const preview = await request<LibraryPreview>(path + '/preview', { body: { backup, sections: chosen }, signal });
      signal.throwIfAborted();
      if (!preview?.digest || !preview.previewId || !Array.isArray(preview.sections) || !sameSections(preview.sections, chosen)) throw new Error('Invalid library preview');
      setPrepared({ backup, preview, sections: chosen, expiresAt });
    });
  }

  function apply() {
    if (!prepared?.preview.eligible || prepared.preview.alreadyApplied || !confirmed || expired || Date.now() >= prepared.expiresAt) return;
    return run('apply', async signal => {
      const { previewId } = prepared.preview;
      const requestId = attempt.current?.previewId === previewId ? attempt.current.requestId : crypto.randomUUID();
      attempt.current = { previewId, requestId };
      const result = await request<LibraryReceipt>(path + '/apply', { body: {
        backup: prepared.backup, sections: prepared.sections, confirm: true, expectedDigest: prepared.preview.digest,
        previewId, requestId,
      }, signal });
      signal.throwIfAborted();
      if (result?.applied !== true || result.digest !== prepared.preview.digest || result.requestId !== requestId ||
        !Array.isArray(result.sections) || !sameSections(result.sections, prepared.sections)) throw new Error('Invalid library receipt');
      attempt.current = null;
      setReceipt(result);
      setConfirmed(false);
    });
  }

  const preview = prepared?.preview;
  const canApply = preview?.eligible && !preview.alreadyApplied && !receipt && !expired;
  const blockers = [...new Set((preview?.blockers ?? []).map(code => explainCode(code) || '所选资料暂不满足恢复条件。'))];
  return <section className="panel">
    <PanelHeading title="资料库快照" />
    <div className="panel-body form">
      <p className="quiet">快照包含知识文档和长期记忆的原始正文。请妥善保管文件，只交给获授权的人。</p>
      <div className="detail-block">
        <h3>下载快照</h3>
        <div className="form">
          <label className="field"><span>下载范围</span>
            <select value={exportSection} disabled={Boolean(busy)} onChange={event => {
              chooseExportSection(event.target.value as Section | ''); chooseGroup(''); setDownloadError('');
            }}>
              <option value="">全部资料</option>
              {sectionsAvailable.map(section => <option key={section} value={section}>{labels[section]}</option>)}
            </select></label>
          {exportSection ? <label className="field"><span>{labels[exportSection]}</span>
            <select value={groupId} disabled={Boolean(busy)} onChange={event => { chooseGroup(event.target.value); setDownloadError(''); }}>
              <option value="">全部{labels[exportSection]}</option>{options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label> : null}
          {exportSection && !folders ? <p className="quiet">正在读取可单独下载的范围…</p> : null}
          {folders?.error ? <p className="quiet">暂时无法读取项目或分组列表。 <button type="button" className="btn text" disabled={Boolean(busy)}
            onClick={() => refreshFolders(value => value + 1)}>重新读取</button></p> : null}
          <div className="actions"><button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void download()}>
            {busy === 'download' ? '正在下载…' : '下载资料库快照'}
          </button></div>
          <ErrorBanner message={downloadError} />
        </div>
      </div>
      {allowRestore ? <div className="detail-block">
        <h3>恢复资料</h3>
        <div className="form">
          <p className="quiet">恢复会补入缺少的项目、分组和条目，保留当前资料。先核对数量，再确认恢复。</p>
          <label className="field"><span>资料库快照文件</span>
            <input type="file" accept=".json,application/json" disabled={Boolean(busy)} onChange={event => {
              setFile(event.target.files?.[0] ?? null); clearPreview();
            }} />
          </label>
          <fieldset className="field"><legend>选择恢复范围</legend>
            {sectionsAvailable.map(section => <label key={section}>
              <input type="checkbox" checked={sections.includes(section)} disabled={Boolean(busy)} onChange={event => {
                setSections(previous => event.target.checked ? [...previous, section] : previous.filter(item => item !== section));
                clearPreview();
              }} /> {labels[section]}
            </label>)}
          </fieldset>
          <div className="actions"><button className="btn" type="button" disabled={!file || !sections.length || Boolean(busy)} onClick={() => void inspect()}>
            {busy === 'preview' ? '正在预检…' : '预检资料快照'}
          </button></div>
          {preview && !receipt ? <div className="detail-block" role="status">
            <h4>{preview.alreadyApplied ? '此范围已恢复' : expired ? '预检已过期，请重新预检' : preview.eligible ? '可恢复资料' : '本次预检未通过'}</h4>
            <CountsList counts={preview.counts} />
            <p className="quiet">当前已有知识项目 {preview.existing.projects} 个、记忆分组 {preview.existing.memoryGroups} 个。</p>
            {blockers.map(message => <p className="quiet" key={message}>{message}</p>)}
            {canApply && expiresAt ? <p className="quiet">预检有效至 <time dateTime={new Date(expiresAt).toISOString()}>{timeText(new Date(expiresAt).toISOString())}</time>。</p> : null}
          </div> : null}
          {canApply ? <div className="actions">
            <label><input type="checkbox" checked={confirmed} disabled={Boolean(busy)} onChange={event => setConfirmed(event.target.checked)} /> 确认以新记录恢复选定资料</label>
            <button type="button" className="btn primary" disabled={!confirmed || Boolean(busy)} onClick={() => void apply()}>
              {busy === 'apply' ? '正在恢复…' : '恢复资料'}
            </button>
          </div> : null}
          {receipt ? <div className="detail-block" role="status"><h4>{receipt.alreadyApplied ? '已返回原恢复回执' : '资料已恢复'}</h4>
            <CountsList counts={receipt.counts} />
          </div> : null}
          <ErrorBanner message={importError} />
        </div>
      </div> : null}
    </div>
  </section>;
}
