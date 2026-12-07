import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { snapshotWritingPreset, writingPresetFunLevels, writingPresetPromotions, writingPresetTones } from '../../../packages/domain/publishing/writing-presets';
import type { WritingPreset } from '../../../packages/domain/publishing/writing-presets';
import { ApiError, request } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { Empty, PanelHeading, Tag } from './task-view';

type PresetRule = WritingPreset;
export type PresetLibrary = {
  revision: number; platforms: Array<{ id: string; label: string }>; rules: PresetRule[];
  platformDefaults: Record<string, string>; accountDefaults: Record<string, string>;
};
type RuleInput = Omit<PresetRule, 'id' | 'builtin' | 'revision'> & { id?: string };
type Account = { id: string; platformId: string; platformAccountId: string; displayName: string; archived: boolean };
type Mutation = { action: 'save'; rule: RuleInput } | { action: 'reset' | 'delete'; ruleId: string } |
  { action: 'default'; scope: 'platform' | 'account'; scopeId: string; ruleId: string | null };
type Intent = Mutation & { configRevision: number };
type Operation = { kind: 'edit'; rule?: PresetRule } | { kind: 'copy'; rule: PresetRule } |
  { kind: 'reset' | 'delete' | 'toggle'; rule: PresetRule } |
  { kind: 'default'; scope: 'platform' | 'account'; account?: Account };

export const writingPresetsPath = '/api/publishing/writing-presets';
export const presetValue = (rule: PresetRule) => `${rule.id}@${rule.revision}`;
export const writingPresetErrors: Record<string, string> = {
  writing_preset_revision_changed: '预设配置已变化。请刷新并核对当前设置。',
  writing_preset_changed: '所选预设版本已变化。请刷新后重新选择。',
  writing_preset_disabled: '所选预设已停用。请选择其他预设或选择不使用。',
  writing_preset_platform_mismatch: '预设必须与所选发布平台一致。',
  writing_preset_template_mismatch: '原模板必须与当前预设的发布平台一致。',
  writing_preset_in_use: '此预设仍是平台或账号的默认预设。请先更改或清除默认设置。',
  writing_preset_not_found: '所选预设已不可用。请刷新后重新选择。',
  publishing_account_archived: '此账号已停用。可清除原默认设置。',
};
const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const safeDefault = (defaults: Record<string, string>, id: string) => Object.hasOwn(defaults, id) ? defaults[id] : undefined;
const findDefault = (rules: PresetRule[], id?: string) => id ? rules.find(rule => rule.id === id) : undefined;
const enabledFor = (library: PresetLibrary, platformId: string) => library.rules.filter(rule => rule.platformId === platformId && rule.enabled);

export function defaultWritingPreset(library: PresetLibrary, account: Pick<Account, 'id' | 'platformId'>) {
  const eligible = enabledFor(library, account.platformId);
  const own = findDefault(eligible, safeDefault(library.accountDefaults, account.id));
  if (own) return { rule: own, source: '账号默认' };
  const platform = findDefault(eligible, safeDefault(library.platformDefaults, account.platformId));
  if (platform) return { rule: platform, source: '平台默认' };
}

function ruleInput(rule: PresetRule): RuleInput {
  const { builtin: _builtin, revision: _revision, ...editable } = rule;
  return editable;
}

function readRule(form: FormData, platformId: string, current?: PresetRule, copy = false): RuleInput {
  const name = field(form, 'name');
  const tone = writingPresetTones.find(value => value === field(form, 'tone'));
  const fun = writingPresetFunLevels.find(value => value === field(form, 'fun'));
  const promotion = writingPresetPromotions.find(value => value === field(form, 'promotion'));
  const wordMin = Number(field(form, 'wordMin')), wordMax = Number(field(form, 'wordMax'));
  if (!name || name.length > 40 || !tone || !fun || !promotion) throw new Error('请填写预设名称并选择有效的写作设置。');
  if (!field(form, 'wordMin') || !field(form, 'wordMax') || !Number.isInteger(wordMin) || !Number.isInteger(wordMax) ||
    wordMin < 20 || wordMax > 12000 || wordMin > wordMax) throw new Error('建议字数须在 20–12000 之间，最少字数须小于或等于最多字数。');
  const templateId = current?.templateId ?? (copy && current?.builtin ? current.id : undefined);
  return { ...(current && !copy ? { id: current.id } : {}), ...(templateId ? { templateId } : {}),
    platformId, name, enabled: form.get('enabled') === 'on', tone, fun,
    wordMin, wordMax, promotion, topics: form.get('topics') === 'on', topicMax: Number(field(form, 'topicMax')),
    emoji: form.get('emoji') === 'on', emojiMax: Number(field(form, 'emojiMax')), supplement: field(form, 'supplement') };
}

function PresetFields({ rule, copy }: { rule?: PresetRule; copy: boolean }) {
  const name = copy && rule ? `${rule.name.slice(0, 35).toWellFormed()} 副本` : rule?.name;
  return <>
    <label className="field"><span>预设名称</span><input name="name" maxLength={40} defaultValue={name} required data-initial-focus /></label>
    <label className="collection-checkbox"><input name="enabled" type="checkbox" defaultChecked={rule?.enabled ?? true} />启用预设</label>
    <div className="resource-form-row">
      <div className="field"><label htmlFor="preset-tone">专业表达</label><select id="preset-tone" name="tone" defaultValue={rule?.tone}>
        {writingPresetTones.map(value => <option key={value}>{value}</option>)}
      </select></div>
      <div className="field"><label htmlFor="preset-fun">趣味与网感</label><select id="preset-fun" name="fun" defaultValue={rule?.fun}>
        {writingPresetFunLevels.map(value => <option key={value}>{value}</option>)}
      </select></div>
      <label className="field"><span>建议最少字数</span><input name="wordMin" type="number" min={20} max={12000} step={1} defaultValue={rule?.wordMin ?? 800} required /></label>
      <label className="field"><span>建议最多字数</span><input name="wordMax" type="number" min={20} max={12000} step={1} defaultValue={rule?.wordMax ?? 1600} required /></label>
      <div className="field"><label htmlFor="preset-promotion">推广表达</label><select id="preset-promotion" name="promotion" defaultValue={rule?.promotion}>
        {writingPresetPromotions.map(value => <option key={value}>{value}</option>)}
      </select></div>
    </div>
    <div className="resource-form-row">
      <div className="field"><label className="collection-checkbox"><input name="topics" type="checkbox" defaultChecked={rule?.topics ?? false} />允许相关话题</label>
        <label htmlFor="preset-topic-max">最多话题数</label><input id="preset-topic-max" name="topicMax" type="number" min={0} max={5} step={1} defaultValue={rule?.topicMax ?? 2} required /></div>
      <div className="field"><label className="collection-checkbox"><input name="emoji" type="checkbox" defaultChecked={rule?.emoji ?? false} />允许少量表情</label>
        <label htmlFor="preset-emoji-max">最多表情数</label><input id="preset-emoji-max" name="emojiMax" type="number" min={0} max={10} step={1} defaultValue={rule?.emojiMax ?? 1} required /></div>
    </div>
    <label className="field"><span>补充写作要求（选填）</span><textarea name="supplement" maxLength={3000} defaultValue={rule?.supplement} rows={4} /></label>
  </>;
}

function PresetDialog({ operation, platform, library, current, onClose, write, onUpdated, onUnauthorized }: {
  operation: Operation; platform: PresetLibrary['platforms'][number]; library: PresetLibrary; current?: PresetLibrary; onClose: () => void;
  write: (intent: Intent) => Promise<PresetLibrary>; onUpdated: (value: PresetLibrary, message: string) => void; onUnauthorized: () => void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(false);
  const pending = useRef(false), attempted = useRef<Intent>(null);
  const stale = !current || current.revision !== library.revision;
  const preset = 'rule' in operation ? operation.rule : undefined;
  const editable = operation.kind === 'edit' || operation.kind === 'copy';
  const title = operation.kind === 'copy' ? '复制为自定义预设' :
    operation.kind === 'edit' ? (preset ? '编辑写作预设' : '新建写作预设') : operation.kind === 'default' ?
    (operation.scope === 'platform' ? '设置平台默认预设' : '设置账号默认预设') : operation.kind === 'toggle' ?
      (operation.rule.enabled ? '停用写作预设' : '启用写作预设') : operation.kind === 'reset' ? '恢复内置预设' : '删除自定义预设';
  const target = operation.kind === 'default' && operation.scope === 'account' ? operation.account : undefined;
  const currentDefault = target ? safeDefault(library.accountDefaults, target.id) : safeDefault(library.platformDefaults, platform.id);
  const choices = target?.archived ? [] : enabledFor(library, platform.id);
  const dialogLabel = editable ? '保存预设' : '确认' + title;
  function fromForm(form: FormData): Mutation {
    switch (operation.kind) {
      case 'edit': case 'copy': return { action: 'save', rule: readRule(form, platform.id, operation.rule, operation.kind === 'copy') };
      case 'toggle': return { action: 'save', rule: { ...ruleInput(operation.rule), enabled: !operation.rule.enabled } };
      case 'default': {
        const ruleId = field(form, 'ruleId');
        if (ruleId && !choices.some(rule => rule.id === ruleId)) throw new Error('请选择该平台启用的写作预设。');
        return { action: 'default', scope: operation.scope, scopeId: target?.id ?? platform.id, ruleId: ruleId || null };
      }
      case 'reset': case 'delete': return { action: operation.kind, ruleId: operation.rule.id };
    }
  }
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || stale && !retry) return;
    let intent: Intent;
    try {
      intent = retry && attempted.current ? attempted.current : { ...fromForm(new FormData(event.currentTarget)), configRevision: library.revision };
    } catch (failure) { setError(failure instanceof Error ? failure.message : '请核对预设设置。'); return; }
    attempted.current = intent;
    pending.current = true;
    setBusy(true);
    setError('');
    try { onUpdated(await write(intent), operation.kind === 'default' ? '已保存默认预设设置。' : editable ? '已保存写作预设。' : `已${title}。`); }
    catch (failure) {
      const uncertain = !(failure instanceof ApiError) || failure.status < 300 || failure.status >= 500 || failure.status === 408;
      setRetry(uncertain);
      const known = failure instanceof ApiError && Object.hasOwn(writingPresetErrors, failure.code) ? writingPresetErrors[failure.code] : undefined;
      setError(uncertain ? '预设操作回执未确认，可重试原请求核对。' : known ?? viewError(failure, onUnauthorized));
    } finally { pending.current = false; setBusy(false); }
  }
  return <Dialog title={title} busy={busy} onClose={onClose}>
    <form className="panel-body form writing-plan-form" onSubmit={event => void send(event)}>
      <p className="quiet">范围 {platform.label}{target ? ` · ${target.displayName}（账号 ${target.platformAccountId}）` : ''}{preset ? ` · ${preset.name} · 第 ${preset.revision} 版` : ''}</p>
      {!editable ? <p className="quiet">此操作影响后续创建的计划。已有计划保留原先确认的预设版本。</p> : null}
      {stale && !retry ? <ErrorBanner message="预设库已变化。请关闭此窗口，核对最新版本。" /> : null}
      <fieldset className="resource-fields" disabled={busy || retry}>
        {editable ? <PresetFields rule={preset} copy={operation.kind === 'copy'} /> : null}
        {operation.kind === 'default' ? <>
          <div className="field"><label htmlFor="preset-default-rule">默认预设</label>
            <select id="preset-default-rule" name="ruleId" defaultValue={findDefault(choices, currentDefault)?.id ?? ''} data-initial-focus>
              <option value="">{target ? '清除账号默认，沿用平台设置' : '清除平台默认'}</option>
              {choices.map(rule => <option key={rule.id} value={rule.id}>{rule.name} · 第 {rule.revision} 版</option>)}
            </select></div>
          <p className="quiet">{target?.archived ? '此账号已停用，可清除原默认设置。' : target ? '账号默认优先于平台默认。' : '该平台中没有账号默认的新计划会沿用此设置。'}</p>
        </> : null}
      </fieldset>
      <ErrorBanner message={error} />
      <div className="resource-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button className={operation.kind === 'delete' ? 'btn resource-danger' : 'btn primary'} type="submit" disabled={busy || stale && !retry}>
          {busy ? '正在提交…' : retry ? '重试原请求' : dialogLabel}
        </button>
      </div>
    </form>
  </Dialog>;
}

export function PublishingPresets({ accounts, onUnauthorized }: { accounts: Account[]; onUnauthorized: () => void }) {
  const [platformId, choosePlatform] = useState('csdn');
  const [accountId, chooseAccount] = useState('');
  const [generation, refresh] = useState(0);
  const [receipt, receive] = useState<PresetLibrary>();
  const [notice, setNotice] = useState('');
  const [operation, open] = useState<{ intent: Operation; snapshot: PresetLibrary }>();
  const attempts = useRef(new Map<string, string>());
  const result = useLibraryRead<PresetLibrary>(writingPresetsPath, generation, onUnauthorized);
  const data = receipt && (!result?.data || receipt.revision > result.data.revision) ? receipt : result?.data;
  const platform = data?.platforms.find(item => item.id === platformId) ?? data?.platforms[0];
  const rules = data?.rules.filter(rule => rule.platformId === platform?.id) ?? [];
  const candidates = accounts.filter(account => account.platformId === platform?.id &&
    (!account.archived || data && safeDefault(data.accountDefaults, account.id)));
  const account = candidates.find(item => item.id === accountId);
  const platformRule = platform && data ? findDefault(rules, safeDefault(data.platformDefaults, platform.id)) : undefined;
  const accountRule = account && data ? findDefault(rules, safeDefault(data.accountDefaults, account.id)) : undefined;
  const available = Boolean(data && platform && !result?.error);
  function decide(intent: Operation) { if (available && data) { setNotice(''); open({ intent, snapshot: data }); } }
  async function write(intent: Intent) {
    const fingerprint = JSON.stringify(intent);
    const requestId = attempts.current.get(fingerprint) ??
      Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
    attempts.current.set(fingerprint, requestId);
    const next = await request<PresetLibrary>(writingPresetsPath, { method: 'PATCH', body: { ...intent, requestId }, signal: AbortSignal.timeout(30_000) });
    attempts.current.delete(fingerprint);
    return next;
  }
  return <>
    <section className="panel">
      <PanelHeading title="写作预设"><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新写作预设" title="刷新写作预设" onClick={() => refresh(value => value + 1)}>⟳</button>
        <button className="btn primary" type="button" disabled={!available} onClick={() => decide({ kind: 'edit' })}>新建写作预设</button>
      </div></PanelHeading>
      <div className="panel-body form">
        <p className="quiet">保存常用文风与篇幅建议。新写作计划可选用并固定一个版本。</p>
        <ErrorBanner message={result?.error} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
        {platform ? <div className="field"><label htmlFor="writing-preset-platform">选择平台</label>
          <select id="writing-preset-platform" value={platform.id} onChange={event => { choosePlatform(event.target.value); chooseAccount(''); setNotice(''); }}>
            {data?.platforms.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></div> : null}
      </div>
      {rules.length ? <ul className="resource-list" aria-label="写作预设列表">{rules.map(rule => <li key={rule.id} className="resource-row publishing-row">
        <div className="resource-summary"><h3>{rule.name}</h3><p>{rule.builtin ? '内置' : '自定义'} · 第 {rule.revision} 版{platformRule?.id === rule.id ? ' · 平台默认' : ''}</p>
          <p>{rule.tone} · {rule.fun} · 建议 {rule.wordMin}–{rule.wordMax} 字</p>
          <details className="writing-preset-guidance"><summary>查看指导语</summary><pre className="publishing-body">{snapshotWritingPreset(rule).guidance}</pre></details></div>
        <Tag badge={rule.enabled ? { label: '已启用', tone: 'ok' } : { label: '已停用', tone: 'neutral' }} />
        <div className="actions">
          <button className="btn" type="button" onClick={() => decide({ kind: 'edit', rule })} disabled={!available}>编辑</button>
          <button className="btn" type="button" onClick={() => decide({ kind: 'copy', rule })} disabled={!available}>复制为自定义</button>
          <button className="btn" type="button" onClick={() => decide({ kind: 'toggle', rule })} disabled={!available}>{rule.enabled ? '停用' : '启用'}</button>
          <button className={rule.builtin ? 'btn' : 'btn danger'} type="button" disabled={!available}
            onClick={() => decide({ kind: rule.builtin ? 'reset' : 'delete', rule })}>{rule.builtin ? '恢复内置' : '删除'}</button>
        </div>
      </li>)}</ul> : result?.error ? null : <Empty title={data ? '本平台暂无写作预设' : '正在读取写作预设…'} />}
    </section>
    {platform ? <section className="panel">
      <PanelHeading title="默认预设" />
      <div className="panel-body form">
        <div className="detail-block"><h3>{platform.label}平台默认</h3>
          <p>{platformRule ? `${platformRule.name} · 第 ${platformRule.revision} 版` : '未设置'}</p>
          <button className="btn" type="button" disabled={!available} onClick={() => decide({ kind: 'default', scope: 'platform' })}>设置平台默认</button>
        </div>
        <div className="detail-block"><h3>账号默认</h3>
          {candidates.length ? <div className="field"><label htmlFor="writing-preset-account">发布账号</label>
            <select id="writing-preset-account" value={account?.id ?? ''} onChange={event => chooseAccount(event.target.value)}>
              <option value="">选择同平台账号</option>{candidates.map(item => <option key={item.id} value={item.id}>{item.displayName} · {item.platformAccountId}{item.archived ? ' · 已停用' : ''}</option>)}
            </select></div> : <p className="quiet">本平台没有已启用的发布账号。</p>}
          {account ? <><p>{accountRule ? `${accountRule.name} · 第 ${accountRule.revision} 版` : '沿用平台默认'}</p>
            <button className="btn" type="button" disabled={!available} onClick={() => decide({ kind: 'default', scope: 'account', account })}>设置账号默认</button></> : null}
        </div>
      </div>
    </section> : null}
    {operation && platform ? <PresetDialog operation={operation.intent} platform={platform} library={operation.snapshot} current={data}
      write={write} onUnauthorized={onUnauthorized} onClose={() => open(undefined)} onUpdated={(next, message) => {
        receive(next); setNotice(message); open(undefined); refresh(value => value + 1);
      }} /> : null}
  </>;
}
