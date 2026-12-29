import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertCircle, Check, LoaderCircle, RotateCcw, Save, ShieldCheck, UserPlus, UsersRound, X } from 'lucide-react';
import './AgentPrompts.css';

type Agent = { key: string; label: string; defaultPrompt: string; customPrompt: string | null; settings: Record<string, unknown> };
type AllowlistedEmail = { id: string; patient_email: string; created_at: string };
type PromptSettings = { agents: Agent[]; allowlist: AllowlistedEmail[] };

export default function AgentPrompts({ apiBaseUrl, sessionToken }: { apiBaseUrl: string; sessionToken: string }) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [allowlist, setAllowlist] = useState<AllowlistedEmail[]>([]);
  const [selectedKey, setSelectedKey] = useState('');
  const [promptDraft, setPromptDraft] = useState('');
  const [resetRequested, setResetRequested] = useState(false);
  const [emailDraft, setEmailDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function api(path: string, init: RequestInit = {}) {
    const response = await fetch(`${apiBaseUrl}/admin/prompts${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(Array.isArray(result.message) ? result.message.join(' ') : result.message ?? 'Prompt settings request failed.');
    return result;
  }

  async function load() {
    setLoading(true); setError('');
    try {
      const data = await api('') as PromptSettings;
      setAgents(data.agents ?? []); setAllowlist(data.allowlist ?? []);
      setSelectedKey((current) => current || data.agents?.[0]?.key || '');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load prompt settings.'); }
    finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, [apiBaseUrl, sessionToken]);
  const selected = useMemo(() => agents.find((agent) => agent.key === selectedKey), [agents, selectedKey]);
  const savedPrompt = selected?.customPrompt ?? selected?.defaultPrompt ?? '';
  const defaultPrompt = selected?.defaultPrompt ?? '';
  const isDirty = promptDraft !== savedPrompt || (resetRequested && promptDraft === defaultPrompt && selected?.customPrompt !== defaultPrompt);
  const isCustomized = Boolean(selected?.customPrompt && selected.customPrompt !== selected.defaultPrompt);

  useEffect(() => {
    setPromptDraft(selected?.customPrompt ?? selected?.defaultPrompt ?? '');
    setResetRequested(false);
  }, [selected?.key, selected?.customPrompt, selected?.defaultPrompt]);

  async function savePrompt() {
    if (!selected || !promptDraft.trim() || !isDirty) return;
    setBusy('prompt'); setError(''); setNotice('');
    try {
      const prompt = promptDraft.trim();
      await api(`/${selected.key}/custom`, { method: 'PUT', body: JSON.stringify({ prompt }) });
      setAgents((current) => current.map((agent) => agent.key === selected.key ? { ...agent, customPrompt: prompt } : agent));
      setResetRequested(false);
      setNotice('Customized prompt saved for this parent account and its allowlisted patients.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save the prompt.'); }
    finally { setBusy(''); }
  }

  function resetToDefault() {
    setPromptDraft(defaultPrompt);
    setResetRequested(true);
    setError(''); setNotice('Default prompt copied into the editor. Save to apply it as this account’s customized prompt.');
  }

  async function addAllowlistedEmail(event: FormEvent) {
    event.preventDefault();
    setBusy('allowlist'); setError(''); setNotice('');
    try {
      const added = await api('/allowlist', { method: 'POST', body: JSON.stringify({ email: emailDraft }) }) as AllowlistedEmail;
      setAllowlist((current) => [added, ...current]); setEmailDraft(''); setNotice(`${added.patient_email} will inherit this parent account’s customized prompts.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not add this email.'); }
    finally { setBusy(''); }
  }

  async function removeAllowlistedEmail(id: string) {
    setBusy(id); setError(''); setNotice('');
    try {
      await api(`/allowlist/${id}`, { method: 'DELETE' });
      setAllowlist((current) => current.filter((item) => item.id !== id)); setNotice('Email removed from this parent account.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not remove this email.'); }
    finally { setBusy(''); }
  }

  return <div className="admin-page agent-prompts-page">
    <header className="agent-prompts-heading"><div><span className="eyebrow">ASSISTANT BEHAVIOR</span><h1>Agent prompts</h1><p>Supervisor handles symptom clarification, care routing, and appointment requests. The backend verifies calendar availability and formats the returned slots.</p></div><span className="prompt-db-badge"><ShieldCheck size={14} /> Stored in Supabase</span></header>
    {error && <div className="prompt-alert error"><AlertCircle size={15} />{error}</div>}
    {notice && <div className="prompt-alert success"><Check size={15} />{notice}</div>}
    {loading ? <div className="prompt-loading"><LoaderCircle className="prompt-spin" size={20} /> Loading prompts…</div> : !selected ? <section className="panel prompt-empty">No agent prompts were found. Run <code>prompts.sql</code> and <code>agents.sql</code> in Supabase.</section> : <>
      <nav className="agent-selector" aria-label="Choose an agent">{agents.map((agent) => <button key={agent.key} className={`agent-selector-button ${selectedKey === agent.key ? 'active' : ''}`} onClick={() => { setSelectedKey(agent.key); setNotice(''); setError(''); }}><span className="agent-selector-dot" /><span><strong>{agent.label}</strong><small>{agent.customPrompt === null ? 'Default prompt' : agent.customPrompt === agent.defaultPrompt ? 'Customized · matches default' : 'Customized prompt'}</small></span></button>)}</nav>
      <section className="prompt-editor-card panel">
        <header className="prompt-editor-header"><div><span className="prompt-card-kicker">{isDirty ? 'UNSAVED CUSTOMIZATION' : isCustomized ? 'PARENT ACCOUNT CUSTOMIZATION' : 'DEFAULT PROMPT'}</span><h2>{selected.label}</h2><p>{selected.customPrompt === null ? 'This is the default prompt currently used by every account without a parent customization.' : 'This saved custom prompt is shared with this parent account’s allowlisted patients.'}</p></div><span className={`prompt-active-pill ${isDirty || isCustomized ? 'custom' : ''}`}>{isDirty ? 'UNSAVED CHANGES' : isCustomized ? 'CUSTOM ACTIVE' : 'DEFAULT ACTIVE'}</span></header>
        <textarea className="single-prompt-editor" aria-label={`${selected.label} prompt`} maxLength={20_000} value={promptDraft} onChange={(event) => { setPromptDraft(event.target.value); setNotice(''); }} />
        <footer className="prompt-editor-footer"><span>{selected.customPrompt === null ? 'Editing this default text creates a customization for this parent account.' : 'Changes apply to this parent account and its allowlisted patients only.'}</span><div><button className="secondary-button" disabled={busy !== '' || promptDraft === defaultPrompt} onClick={resetToDefault}><RotateCcw size={14} /> Reset to default</button><button className="primary-button" disabled={busy !== '' || !isDirty || !promptDraft.trim()} onClick={() => void savePrompt()}><Save size={14} /> {busy === 'prompt' ? 'Saving…' : 'Save prompt'}</button></div></footer>
      </section>
      <section className="prompt-allowlist panel"><div className="allowlist-heading"><div><span className="prompt-card-kicker">PARENT ACCOUNT</span><h2>Allowlisted patient emails</h2><p>These patient accounts inherit this account’s saved prompt customization.</p></div><span className="allowlist-count"><UsersRound size={15} /> {allowlist.length} patients</span></div>
        <form className="allowlist-add" onSubmit={(event) => void addAllowlistedEmail(event)}><label htmlFor="allowlist-email">Patient email</label><input id="allowlist-email" type="email" required maxLength={320} value={emailDraft} onChange={(event) => setEmailDraft(event.target.value)} placeholder="patient@example.com" /><button className="primary-button" disabled={busy !== ''}><UserPlus size={14} /> {busy === 'allowlist' ? 'Adding…' : 'Add email'}</button></form>
        {allowlist.length ? <div className="allowlist-list">{allowlist.map((item) => <div className="allowlist-row" key={item.id}><span className="allowlist-avatar">{item.patient_email[0]?.toUpperCase()}</span><strong>{item.patient_email}</strong><small>Added {new Date(item.created_at).toLocaleDateString()}</small><button aria-label={`Remove ${item.patient_email}`} title="Remove email" disabled={busy !== ''} onClick={() => void removeAllowlistedEmail(item.id)}><X size={15} /></button></div>)}</div> : <div className="allowlist-empty">No patient emails added yet. Accounts will use the default prompt until added here.</div>}
      </section>
    </>}
  </div>;
}
