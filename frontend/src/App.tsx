import { useEffect, useRef, useState, type FormEvent } from 'react';
import { io, type Socket } from 'socket.io-client';
import ModelSettings from './components/ModelSettings';
import DoctorDirectory from './components/DoctorDirectory';
import TraceViewer from './components/TraceViewer';
import LiveTracePanel from './components/LiveTracePanel';
import AgentPrompts from './components/AgentPrompts';
import { AppointmentSidebar, type AppointmentAvailability, type AppointmentChoice } from './components/AppointmentPanels';
import { Activity, ArrowDown, ArrowUpRight, Bell, CalendarDays, Check, ChevronDown, Clock3, FileHeart, Heart, HeartPulse, Info, LockKeyhole, LogOut, MessageCircle, MoreHorizontal, Plus, Search, Send, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, Stethoscope, UserRound, UsersRound, X } from 'lucide-react';

type Role = 'patient' | 'admin';
type Message = { role: 'assistant' | 'user'; text: string; time: string; kind?: 'notice' | 'urgent'; sources?: Array<{ title: string; url: string }>; appointments?: AppointmentAvailability };
type Area = 'chat' | 'overview' | 'models' | 'prompts' | 'doctors' | 'traces';
type AuthMode = 'login' | 'signup' | 'admin';
type ChatAck = { ok: boolean; data?: { conversationId: string; assistantMessage: { content: string; created_at: string; kind?: 'notice' | 'urgent'; sources?: Array<{ title: string; url: string }>; appointments?: AppointmentAvailability; bookingConfirmed?: boolean } }; error?: string };

const apiBaseUrl = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '/api').replace(/\/$/, '');
const socketServerUrl = new URL(apiBaseUrl, window.location.origin).origin;
const sessionTokenKey = 'care-desk-session-token';

function logAuthEvent(event: string, details: Record<string, string | number | boolean | undefined> = {}) {
  const entry = { timestamp: new Date().toISOString(), event, ...details };
  console.info('[Care Desk Auth]', entry);
  try {
    const previous = JSON.parse(window.sessionStorage.getItem('care-desk-auth-logs') ?? '[]') as unknown[];
    window.sessionStorage.setItem('care-desk-auth-logs', JSON.stringify([...previous.slice(-49), entry]));
  } catch {
    // Browser storage may be disabled; keep the console diagnostic available.
  }
}

function compactAppointmentText(value: string) {
  return value.toLocaleLowerCase().replace(/[^a-z0-9]/g, '').replace(/([a-z0-9])\1+/g, '$1');
}

function appointmentTimes(value: string) {
  const match = value.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:to|–|—|-)\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?/i);
  if (!match) return [];
  const firstMeridiem = match[3] ?? match[6];
  const secondMeridiem = match[6] ?? match[3];
  if (!firstMeridiem || !secondMeridiem) return [];
  const toMinutes = (hourValue: string, minuteValue: string | undefined, meridiem: string) =>
    (Number(hourValue) % 12 + (meridiem.toLowerCase().startsWith('p') ? 12 : 0)) * 60 + Number(minuteValue ?? 0);
  return [toMinutes(match[1], match[2], firstMeridiem), toMinutes(match[4], match[5], secondMeridiem)];
}

function appointmentNamedInChat(messages: Message[], text: string): AppointmentChoice | null {
  const latestAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
  if (!latestAssistant?.appointments) return null;
  const requestedName = compactAppointmentText(text);
  const requestedTimes = appointmentTimes(text);
  if (requestedTimes.length !== 2) return null;
  const matches = latestAssistant.appointments.doctors.flatMap((doctor) => {
    const name = compactAppointmentText(doctor.name.replace(/^(?:dr|doctor)\.?\s*/i, ''));
    if (!name || !requestedName.includes(name)) return [];
    return doctor.slots.flatMap((slot) => {
      const slotTimes = appointmentTimes(slot.label);
      return slotTimes.length === 2 && slotTimes[0] === requestedTimes[0] && slotTimes[1] === requestedTimes[1]
        ? [{ doctor, slot }]
        : [];
    });
  });
  return matches.length === 1 ? matches[0] : null;
}

function latestExplicitAppointmentOffer(messages: Message[]): AppointmentChoice | null {
  const latestAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
  if (!latestAssistant?.appointments) return null;
  const answer = compactAppointmentText(latestAssistant.text);
  const matches = latestAssistant.appointments.doctors.flatMap((doctor) => {
    const name = compactAppointmentText(doctor.name);
    if (!name || !answer.includes(name)) return [];
    return doctor.slots.flatMap((slot) => {
      const date = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(slot.start));
      const dayMatch = answer.includes(compactAppointmentText(date));
      const timeMatch = answer.includes(compactAppointmentText(slot.label));
      return dayMatch && timeMatch ? [{ doctor, slot }] : [];
    });
  });
  return matches.length === 1 ? matches[0] : null;
}

const starter: Message[] = [
  { role: 'assistant', text: "Hi, welcome to Care Desk. Tell me what’s been bothering you, and I’ll ask a few questions to understand which care team may be right for you. If you’d like, I can then help you find a doctor and book an available appointment.", time: '9:41 AM' },
];

function App() {
  const [role, setRole] = useState<Role>('patient');
  const [area, setArea] = useState<Area>('chat');
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [signedIn, setSignedIn] = useState(false);
  const [sessionToken, setSessionToken] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [messages, setMessages] = useState<Message[]>(starter);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [pendingAppointment, setPendingAppointment] = useState<AppointmentChoice | null>(null);
  const [bookingError, setBookingError] = useState('');
  const [appointmentRefreshKey, setAppointmentRefreshKey] = useState(0);
  const [appointmentOpen, setAppointmentOpen] = useState(false);
  const [tracesOpen, setTracesOpen] = useState(false);
  const [appointmentDoctorIds, setAppointmentDoctorIds] = useState<string[]>([]);
  const chatSocketRef = useRef<Socket | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const savedToken = window.localStorage.getItem(sessionTokenKey);
    if (!savedToken) return;
    fetch(`${apiBaseUrl}/auth/session`, { headers: { Authorization: `Bearer ${savedToken}` } })
      .then(async (response) => {
        if (!response.ok) throw new Error('session expired');
        return response.json();
      })
      .then((user: { id: string; email: string; full_name: string; role: Role }) => {
        setSessionToken(savedToken);
        setEmail(user.email);
        setFullName(user.full_name);
        setRole(user.role);
        setSignedIn(true);
        logAuthEvent('session_restored');
      })
      .catch(() => {
        window.localStorage.removeItem(sessionTokenKey);
        logAuthEvent('session_restore_failed');
      });
  }, []);

  useEffect(() => {
    if (!sessionToken) {
      chatSocketRef.current?.disconnect();
      chatSocketRef.current = null;
      return;
    }

    const socket = io(socketServerUrl, {
      path: '/socket.io',
      auth: { token: sessionToken },
      transports: ['websocket'],
      timeout: 12000,
      reconnection: true,
    });
    chatSocketRef.current = socket;
    socket.on('connect', () => logAuthEvent('chat_socket_connected'));
    socket.on('connect_error', () => logAuthEvent('chat_socket_connect_failed'));

    return () => {
      if (chatSocketRef.current === socket) chatSocketRef.current = null;
      socket.disconnect();
    };
  }, [sessionToken]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has('googleCalendar')) setArea('doctors');
  }, []);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, busy]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault(); setAuthError(''); setAuthNotice('');
    const normalizedEmail = email.trim().toLowerCase();
    setAuthBusy(true);
    try {
      const signingUp = authMode === 'signup';
      const loginRole: Role = authMode === 'admin' ? 'admin' : 'patient';
      logAuthEvent(signingUp ? 'signup_started' : 'signin_started', { role: loginRole });
      const response = await fetch(`${apiBaseUrl}/auth/${signingUp ? 'signup' : 'login'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signingUp
          ? { email: normalizedEmail, full_name: fullName.trim(), password }
          : { email: normalizedEmail, password, role: loginRole }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        logAuthEvent(signingUp ? 'signup_failed' : 'signin_failed', { status: response.status });
        const message = Array.isArray(result.message) ? result.message.join(' ') : result.message;
        throw new Error(typeof message === 'string' ? message : 'Could not sign in. Check your email and password.');
      }
      if (signingUp) {
        logAuthEvent('account_created');
        setPassword('');
        setAuthMode('login');
        setAuthNotice('Account created. Sign in with your email and password.');
      } else {
        logAuthEvent('signin_succeeded', { role: result.user.role });
        window.localStorage.setItem(sessionTokenKey, result.accessToken);
        setSessionToken(result.accessToken);
        setEmail(result.user.email);
        setFullName(result.user.full_name);
        setRole(result.user.role);
        setPassword('');
        setSignedIn(true);
        setArea(result.user.role === 'admin' ? 'models' : 'chat');
        setAuthMode(null);
      }
    } catch (error) {
      logAuthEvent('auth_request_failed', { mode: authMode ?? 'unknown' });
      setAuthError(error instanceof Error ? error.message : 'Could not sign in. Please try again.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function signOut() {
    if (sessionToken) {
      await fetch(`${apiBaseUrl}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${sessionToken}` } }).catch(() => undefined);
    }
    window.localStorage.removeItem(sessionTokenKey);
    setSessionToken(''); setSignedIn(false); setRole('patient'); setMenuOpen(false); setHeaderMenuOpen(false);
    setArea('chat'); setPendingAppointment(null); setBookingError('');
    logAuthEvent('signed_out');
  }

  async function sendMessage(text = draft) {
    if (!signedIn) {
      setAuthError('');
      setAuthMode('login');
      return;
    }
    const clean = text.trim(); if (!clean || busy) return;
    if (!sessionToken) { setSignedIn(false); setAuthMode('login'); setAuthError('Your session expired. Sign in again.'); return; }
    const confirmsBookingInChat = /^(?:(?:please\s+)?confirm(?:\s+(?:the\s+)?(?:booking|appointment))?|confirm\s+it|book\s+this\s+appointment|i\s+confirm(?:\s+the\s+booking)?|yes[, ]+(?:please[, ]+)?(?:confirm|book(?:\s+it)?))\s*[.!]*$/i.test(clean);
    const directBookingRequest = /\b(?:book|schedule|reserve)\b/i.test(clean);
    const namedAppointment = appointmentNamedInChat(messages, clean);
    const latestOffer = [...messages].reverse().find((message) => message.role === 'assistant' && message.appointments);
    const patientWasAskedToChoose = Boolean(latestOffer && /(?:which doctor|exact time slot|let me know.*(?:doctor|time)|choose.*(?:doctor|slot)|prefer)/i.test(latestOffer.text));
    const appointmentToConfirm = pendingAppointment
      ?? namedAppointment
      ?? (confirmsBookingInChat ? latestExplicitAppointmentOffer(messages) : null);
    const shouldBookFromChat = confirmsBookingInChat || Boolean(namedAppointment && (directBookingRequest || patientWasAskedToChoose));
    const now = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    setMessages((old) => [...old, { role: 'user', text: clean, time: now }]);
    setDraft(''); setBusy(true);
    logAuthEvent('chat_socket_send_started');
    const socket = chatSocketRef.current;
    let completed = false;
    const fail = (message: string) => {
      if (completed) return;
      completed = true;
      logAuthEvent('chat_socket_send_failed');
      setMessages((old) => [...old, { role: 'assistant', text: message, time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), kind: 'notice' }]);
      setBusy(false);
    };

    if (!socket) {
      fail('Could not connect to the chat server. Check that the backend is running and try again.');
      return;
    }

    const emitMessage = () => {
      if (completed) return;
      socket.timeout(30000).emit('chat:send', {
        conversationId,
        content: clean,
        ...(shouldBookFromChat ? {
          confirmBooking: true,
          ...(appointmentToConfirm ? { appointmentSelection: {
            doctorId: appointmentToConfirm.doctor.id,
            startDateTime: appointmentToConfirm.slot.start,
            endDateTime: appointmentToConfirm.slot.end,
          } } : {}),
        } : {}),
      }, (timeoutError: Error | null, response: ChatAck) => {
        if (completed) return;
        if (timeoutError || !response?.ok || !response.data) {
          fail(response?.error ?? 'Could not save your message. Please try again.');
          return;
        }
        completed = true;
        setConversationId(response.data.conversationId);
        setMessages((old) => [...old, {
          role: 'assistant',
          text: response.data!.assistantMessage.content,
          time: new Date(response.data!.assistantMessage.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
          kind: response.data!.assistantMessage.kind,
          sources: response.data!.assistantMessage.sources,
          appointments: response.data!.assistantMessage.appointments,
        }]);
        if (response.data.assistantMessage.appointments) {
          const doctorIds = response.data.assistantMessage.appointments.doctors.map((doctor) => doctor.id);
          setAppointmentDoctorIds(doctorIds);
          if (doctorIds.length) setAppointmentOpen(true);
        }
        if (response.data.assistantMessage.bookingConfirmed) {
          setPendingAppointment(null);
          setAppointmentOpen(false);
          setAppointmentDoctorIds([]);
          setBookingError('');
          setAppointmentRefreshKey((key) => key + 1);
        } else if (shouldBookFromChat) {
          setAppointmentRefreshKey((key) => key + 1);
        }
        logAuthEvent('chat_socket_send_succeeded');
        setBusy(false);
      });
    };

    if (socket.connected) {
      emitMessage();
      return;
    }

    const onConnectionError = () => {
      socket.off('connect', onConnect);
      fail('Could not connect to the chat server. Check that the backend is running and try again.');
    };
    const onConnect = () => {
      socket.off('connect_error', onConnectionError);
      emitMessage();
    };
    socket.once('connect', onConnect);
    socket.once('connect_error', onConnectionError);
    if (!socket.active) socket.connect();
  }

  function startNewChat() { setMessages(starter); setConversationId(null); setAppointmentOpen(false); setTracesOpen(false); setAppointmentDoctorIds([]); setPendingAppointment(null); setBookingError(''); setArea('chat'); }

  const isAdmin = role === 'admin';
  return <div className="app-shell">
    <aside className="sidebar">
      <Brand />
      <button className="new-chat" onClick={startNewChat}><Plus size={17} /> New conversation</button>
      <div className="side-label">WORKSPACE</div>
      <button className={`nav-item ${area === 'chat' ? 'active' : ''}`} onClick={() => setArea('chat')}><MessageCircle size={17} /> Care chat</button>
      {isAdmin && <>
        <div className="side-label admin-label">ADMIN CONSOLE <span>ADMIN</span></div>
        <button className={`nav-item ${area === 'traces' ? 'active' : ''}`} onClick={() => setArea('traces')}><Activity size={17} /> Traces</button>
        <button className={`nav-item ${area === 'prompts' ? 'active' : ''}`} onClick={() => setArea('prompts')}><Settings2 size={17} /> Agent prompts</button>
        <button className={`nav-item ${area === 'doctors' ? 'active' : ''}`} onClick={() => setArea('doctors')}><Stethoscope size={17} /> Departments &amp; doctors</button>
        <button className={`nav-item ${area === 'models' ? 'active' : ''}`} onClick={() => setArea('models')}><SlidersHorizontal size={17} /> Model settings</button>
      </>}
      <div className="sidebar-bottom"><div className="profile-wrap"><button className="profile-button" onClick={() => setMenuOpen(!menuOpen)}><span className="avatar">{email ? email[0].toUpperCase() : 'G'}</span><span className="profile-text"><strong>{email ? email.split('@')[0] : 'Guest patient'}</strong><small>{isAdmin ? 'Administrator' : signedIn ? 'Signed-in account' : 'Demo session'}</small></span><MoreHorizontal size={19} /></button>{menuOpen && <div className="profile-menu"><button onClick={() => { setArea('chat'); setMenuOpen(false); }}><UserRound size={15} /> My profile</button>{!signedIn && <button onClick={() => { setAuthMode('login'); setMenuOpen(false); }}><LockKeyhole size={15} /> Sign in</button>}<button onClick={signOut}><LogOut size={15} /> {signedIn ? 'Log out' : 'End demo'}</button></div>}</div></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><div className="breadcrumbs"><span>Care Desk</span><span className="crumb-slash">/</span><strong>{areaLabel(area)}</strong></div><div className="top-actions"><span className="privacy-status"><span className="status-dot" />{signedIn ? 'Signed-in account' : 'Demo · not saved'}</span>{!signedIn ? <button className="auth-entry" onClick={() => { setAuthError(''); setAuthNotice(''); setAuthMode('login'); }}>Log in / Sign up</button> : <><button className="icon-button" aria-label="Notifications"><Bell size={18} /><i /></button><div className="header-profile-wrap"><button className="top-avatar top-avatar-button" aria-label="Profile menu" aria-expanded={headerMenuOpen} onClick={() => setHeaderMenuOpen((open) => !open)}>{email ? email[0].toUpperCase() : 'U'}</button>{headerMenuOpen && <div className="profile-menu header-profile-menu"><div className="profile-menu-email">{email}</div><button onClick={signOut}><LogOut size={15} /> Log out</button></div>}</div></>}</div></header>
      {!signedIn && <div className="demo-banner"><Info size={15} /><span>You’re exploring a demo. Sign in to save your conversations.</span><button onClick={() => setAuthMode('signup')}>Create an account <ArrowUpRight size={13} /></button><button className="banner-close" aria-label="Dismiss demo message" onClick={(e) => e.currentTarget.parentElement?.remove()}><X size={14} /></button></div>}
      {area === 'chat' ? <div className={appointmentOpen ? "chat-layout with-appointments" : "chat-layout"}><section className="chat-column"><div className="chat-heading"><div><span className="eyebrow">YOUR CARE COMPANION</span><h1>How are you feeling today?</h1><p>Tell us what’s going on. We’ll help you take the next step.</p></div><div className="chat-heading-tools">{conversationId && <div className="chat-session-badge"><span>SESSION ID</span><code>{conversationId}</code></div>}{isAdmin && <button className={`chat-traces-button ${tracesOpen ? "active" : ""}`} onClick={() => setTracesOpen((open) => !open)} aria-expanded={tracesOpen}><Activity size={15} /> Traces</button>}</div></div><div className="conversation" aria-live="polite" aria-label="Care conversation"><div className="date-divider"><span /> TODAY <span /></div>{messages.map((message, index) => <article key={`${index}-${message.time}`} className={`message-row ${message.role}`}><div className={`message-avatar ${message.role === 'assistant' ? 'bot-avatar' : 'user-avatar'}`}>{message.role === 'assistant' ? <HeartPulse size={17} /> : (email?.[0]?.toUpperCase() ?? 'G')}</div><div className="message-content"><div className="message-meta"><strong>{message.role === 'assistant' ? 'Care Desk' : 'You'}</strong><time>{message.time}</time></div><div className="bubble">{message.text}</div>{message.appointments && message.appointments.doctors.length > 0 && <button className="open-appointments-button" onClick={() => { const ids = message.appointments?.doctors.map((doctor) => doctor.id) ?? []; setAppointmentDoctorIds(ids); setAppointmentOpen(true); }}><CalendarDays size={15} /> Browse available doctors and times <ArrowUpRight size={14} /></button>}{message.sources && message.sources.length > 0 && <div className="message-sources"><strong>References</strong>{message.sources.map((source, sourceIndex) => <a key={`${source.url}-${sourceIndex}`} href={source.url} target="_blank" rel="noreferrer">{sourceIndex + 1}. {source.title}<ArrowUpRight size={12} /></a>)}</div>}</div></article>)}{busy && <div className="message-row assistant"><div className="message-avatar bot-avatar"><HeartPulse size={17} /></div><div className="typing"><span /><span /><span /></div></div>}<div ref={endRef} /></div><div className="composer-wrap">{pendingAppointment && <div className="chat-pending-booking"><div><strong>Selected appointment</strong><span>{pendingAppointment.doctor.name} · {pendingAppointment.doctor.specialty}</span><span>{new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeZone: 'Asia/Kolkata' }).format(new Date(pendingAppointment.slot.start))} · {pendingAppointment.slot.label} IST</span><small>Type “confirm booking” in the chat to send the calendar invitation.</small>{bookingError && <small className="chat-booking-error">{bookingError}</small>}</div><button type="button" onClick={() => { setPendingAppointment(null); setBookingError(''); }} aria-label="Clear selected appointment"><X size={16} /></button></div>}<div className="composer"><textarea ref={inputRef} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }} rows={1} placeholder={pendingAppointment ? 'Type “confirm booking” to book this slot…' : 'Share what’s been bothering you…'} aria-label="Describe symptoms or confirm selected appointment" /><div className="composer-actions"><span><LockKeyhole size={12} />{signedIn ? 'Signed-in account' : 'Not saved in demo'}</span><button className="send-button" aria-label="Send message" disabled={!draft.trim() || busy} onClick={() => sendMessage()}><Send size={16} /></button></div></div><p className="disclaimer">Care Desk offers care navigation, not medical diagnosis. If this is an emergency, call <strong>108</strong>.</p></div></section><AppointmentSidebar open={appointmentOpen} apiBaseUrl={apiBaseUrl} token={signedIn ? sessionToken : ''} refreshKey={appointmentRefreshKey} doctorIds={appointmentDoctorIds} onChoose={(choice) => { setBookingError(''); setPendingAppointment(choice); setAppointmentOpen(false); }} onClose={() => setAppointmentOpen(false)} /><LiveTracePanel open={isAdmin && tracesOpen} sessionId={conversationId} apiBaseUrl={apiBaseUrl} sessionToken={sessionToken} onClose={() => setTracesOpen(false)} /></div> : <AdminView area={area} sessionToken={sessionToken} apiBaseUrl={apiBaseUrl} />}
    </main>
    {authMode && <AuthDialog
      mode={authMode}
      fullName={fullName}
      setFullName={setFullName}
      email={email}
      setEmail={setEmail}
      error={authError}
      notice={authNotice}
      password={password}
      setPassword={setPassword}
      busy={authBusy}
      onClose={() => setAuthMode(null)}
      onSubmit={submitAuth}
      onToggleMode={(mode) => { setAuthMode(mode); setAuthError(''); setAuthNotice(''); setPassword(''); }}
    />}
    <div className="mobile-nav"><button onClick={() => setArea('chat')} className={area === 'chat' ? 'selected' : ''}><MessageCircle size={18} />Chat</button><button onClick={() => setAuthMode('signup')}><CalendarDays size={18} />Appointments</button><button onClick={() => setMenuOpen(!menuOpen)}><UserRound size={18} />Profile</button></div>
  </div>;
}

type AuthDialogProps = {
  mode: AuthMode;
  fullName: string;
  setFullName: (value: string) => void;
  email: string;
  setEmail: (value: string) => void;
  password: string;
  setPassword: (value: string) => void;
  error: string;
  notice: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
  onToggleMode: (mode: AuthMode) => void;
};

function AuthDialog(props: AuthDialogProps) {
  const { mode, fullName, setFullName, email, setEmail, password, setPassword, error, notice, busy, onClose, onSubmit, onToggleMode } = props;
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-dialog-title">
      <button className="icon-button modal-close" aria-label="Close sign-in" onClick={onClose}><X size={17} /></button>
      <div className="modal-brand"><div className="brand-mark"><HeartPulse size={18} /></div><span>Care Desk</span></div>
      <div className="auth-copy">
        <span className="eyebrow">YOUR CARE, IN ONE PLACE</span>
        <h2 id="auth-dialog-title">{mode === 'signup' ? 'Create your account' : mode === 'admin' ? 'Admin login' : 'Welcome back'}</h2>
        <p>{mode === 'signup' ? 'Create a Care Desk account with your email and password.' : mode === 'admin' ? 'Use your Care Desk email and password. Admin access is a prototype mode.' : 'Sign in with your email and password to continue.'}</p>
      </div>
      {mode !== 'signup' && <div className="auth-role-switch"><button type="button" className={mode === 'login' ? 'selected' : ''} onClick={() => onToggleMode('login')}>Patient login</button><button type="button" className={mode === 'admin' ? 'selected' : ''} onClick={() => onToggleMode('admin')}>Admin login</button></div>}
      <form onSubmit={onSubmit} className="auth-form">
        {mode === 'signup' && <><label htmlFor="modal-full-name">Full name</label><input id="modal-full-name" type="text" autoComplete="name" required maxLength={120} value={fullName} onChange={(event) => setFullName(event.target.value)} placeholder="Your name" /></>}
        <label htmlFor="modal-email">Email address</label>
        <input id="modal-email" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" />
        <label htmlFor="modal-password">Password</label>
        <input id="modal-password" type="password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} minLength={8} maxLength={128} required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="At least 8 characters" />
        {notice && <p className="form-notice" role="status">{notice}</p>}
        <p className="form-error" role="alert">{error}</p>
        <button className="primary-button full" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'} <ArrowUpRight size={16} /></button>
      </form>
      <p className="auth-switch">{mode === 'signup' ? 'Already have an account?' : 'New to Care Desk?'} <button className="text-button" onClick={() => onToggleMode(mode === 'signup' ? 'login' : 'signup')}>{mode === 'signup' ? 'Sign in' : 'Create an account'}</button></p>
      <p className="auth-privacy"><LockKeyhole size={13} /> Passwords are stored as salted hashes.</p>
    </section>
  </div>;
}

function Brand() { return <div className="brand"><div className="brand-mark"><HeartPulse size={19} strokeWidth={2.3} /></div><span>care<span className="brand-desk">desk</span></span></div>; }

function areaLabel(area: Area) { return ({ chat: 'Care chat', overview: 'Overview', models: 'Model settings', prompts: 'Agent prompts', doctors: 'Departments & doctors', traces: 'Conversation traces' })[area]; }

function AdminView({ area, sessionToken, apiBaseUrl }: { area: Area; sessionToken: string; apiBaseUrl: string }) {
  if (area === 'doctors') return <DoctorDirectory apiBaseUrl={apiBaseUrl} sessionToken={sessionToken} />;
  if (area === 'overview') return <div className="admin-page"><AdminHeading eyebrow="WORKSPACE HEALTH" title="Good morning, admin" sub="A clear view of your care assistant setup." /><div className="metric-grid"><Metric label="MODEL STATUS" value="Not connected" icon={<Activity size={18} />} tone="amber" /><Metric label="CALENDAR TOOLS" value="0 connected" icon={<CalendarDays size={18} />} tone="blue" /></div><div className="admin-grid"><section className="panel"><PanelTitle icon={<Sparkles size={16} />} title="Setup checklist" /><Checklist text="Configure Supabase contact storage" /><Checklist text="Configure a model provider" /><Checklist text="Add a reviewed Pinecone knowledge index" /><Checklist text="Register and review a calendar MCP server" /></section><section className="panel"><PanelTitle icon={<Info size={16} />} title="Care safety" /><p className="panel-copy">Emergency escalation should be configured and reviewed for every service region before launch.</p><div className="alert-line"><ShieldCheck size={16} /><span>Emergency number</span><strong>108 · India</strong></div><div className="alert-line"><LockKeyhole size={16} /><span>Patient data</span><strong>Demo only</strong></div></section></div></div>;
  if (area === 'models') return <div className="admin-page model-settings-admin"><ModelSettings apiBaseUrl={apiBaseUrl} sessionToken={sessionToken} /></div>;
  if (area === 'traces') return <TraceViewer apiBaseUrl={apiBaseUrl} sessionToken={sessionToken} />;
  if (area === 'prompts') return <AgentPrompts apiBaseUrl={apiBaseUrl} sessionToken={sessionToken} />;
  return <div className="admin-page"><AdminHeading eyebrow="WORKSPACE" title="Page not found" sub="Choose a section from the admin menu." /></div>;
}

function AdminHeading({ eyebrow, title, sub }: { eyebrow: string; title: string; sub: string }) { return <div className="admin-heading"><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{sub}</p></div>; }
function Metric({ label, value, icon, tone }: { label: string; value: string; icon: React.ReactNode; tone: string }) { return <div className="metric-card"><span className={`metric-icon ${tone}`}>{icon}</span><span className="metric-label">{label}</span><strong>{value}</strong><small><span className="status-dot neutral" /> Setup required</small></div>; }
function PanelTitle({ icon, title }: { icon: React.ReactNode; title: string }) { return <div className="panel-title"><span>{icon}</span><h2>{title}</h2></div>; }
function Checklist({ text }: { text: string }) { return <div className="checklist-row"><span className="empty-check"><Check size={12} /></span><span>{text}</span><ArrowUpRight size={14} /></div>; }

export default App;
