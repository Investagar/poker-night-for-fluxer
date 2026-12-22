import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { DEFAULT_INSTANCE_BRANDING, type AmountDisplay, type Command, type EntryStatus, type InstanceBranding, MAX_CHIPS, type Settings, type TableSummary, type User } from '../server/protocol.ts';
import { formatMinor, stackAmounts } from './amounts.ts';
import { api, ApiError } from './api.ts';
import { useTableSocket } from './socket.ts';
import { DealControls, GameControls, HostControls, type HostSection } from './GameControls.tsx';
import { Avatar, TableView } from './Table.tsx';
import { BotPost } from './BotPost.tsx';
import { History, HistoryIndex } from './History.tsx';
import { InstanceName } from './branding.ts';
import { play } from './sounds.ts';

type Route =
  | { name: 'home' }
  | { name: 'table'; tableId: string; manage: boolean }
  | { name: 'join'; tableId: string; manage: false; inviteToken?: string }
  | { name: 'history' }
  | { name: 'history-table'; tableId: string };

type AuthState = 'loading' | 'signed-in' | 'signed-out' | 'not-member';

const PENDING_INVITE = 'pokerbot-invite';
/** Remembers a bot-managed table link across the sign-in redirect (fragment only, never leaves this tab). */
const PENDING_MASTER = 'pokerbot-manage';
const TABLE_ID = /^[\w-]{22}$/;

function parseRoute(pathname: string): Route {
  const [, kind, id] = pathname.split('/');
  if ((kind === 'tables' || kind === 'join') && id && TABLE_ID.test(id)) {
    if (kind === 'tables') return { name: 'table', tableId: id, manage: pathname.endsWith('/manage') };
    return { name: 'join', tableId: id, manage: false };
  }
  if (kind === 'history') return id && TABLE_ID.test(id) ? { name: 'history-table', tableId: id } : { name: 'history' };
  return { name: 'home' };
}

function authNotice(code: string, name: string): string {
  switch (code) {
    case 'expired': return 'That sign-in attempt expired. Please try again.';
    case 'cancelled': return 'Sign-in was cancelled.';
    case 'bot': return 'Bot and system accounts cannot join a table.';
    case 'busy': return 'Sign-in is busy right now. Try again in a minute.';
    case 'fluxer-unavailable': return `${name} is unavailable right now. Try again shortly.`;
    default: return `${name} could not complete sign-in. Please try again.`;
  }
}

const inviteKey = (tableId: string) => `pokerbot-invite-link:${tableId}`;

/** Remembers the host's current invite link on this device; the server keeps only its hash. */
function saveInvite(tableId: string, token: string): string {
  const url = `${location.origin}/join/${tableId}#${token}`;
  localStorage.setItem(inviteKey(tableId), url);
  return url;
}

function readPending(): { tableId: string; token: string } | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(PENDING_INVITE) ?? 'null');
    return value && TABLE_ID.test(value.tableId) && typeof value.token === 'string' ? value : null;
  } catch {
    return null;
  }
}

function currentInviteToken(): string | null {
  const token: unknown = history.state?.inviteToken;
  return typeof token === 'string' ? token : null;
}

function readRoute(): Route {
  const route = parseRoute(location.pathname);
  if (route.name !== 'join') return route;
  const fragment = location.hash.slice(1);
  if (fragment) history.replaceState({ inviteToken: fragment }, '', `/join/${route.tableId}`);
  const inviteToken = currentInviteToken();
  return inviteToken ? { ...route, inviteToken } : route;
}

/** The bot's own-table manage link survives the OAuth redirect inside this tab; it names only this table. */
function readPendingMaster(): string | null {
  try {
    const value = sessionStorage.getItem(PENDING_MASTER);
    return value && TABLE_ID.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.pathname));
  const [user, setUser] = useState<User | null>(null);
  const [auth, setAuth] = useState<AuthState>('loading');
  const [notice, setNotice] = useState<string | { authCode: string }>('');
  const [branding, setBranding] = useState(DEFAULT_INSTANCE_BRANDING);
  const [signingOut, setSigningOut] = useState<'checking' | 'confirming' | null>(null);
  const signOutDialog = useRef<HTMLDialogElement>(null);
  const signOutTitle = useId();
  const signOutWarning = useId();
  /** Bot-managed table link pending sign-in; consumed once the host table loads. */
  const [manageIntent] = useState<string | null>(() => {
    const initial = parseRoute(location.pathname);
    if (initial.name === 'table' && initial.manage) return initial.tableId;
    return readPendingMaster();
  });
  const main = useRef<HTMLElement>(null);
  const previousRoute = useRef(route);

  const navigate = useCallback((path: string, inviteToken?: string, fromTable?: string | null) => {
    const destination = parseRoute(path);
    const returnTableId = destination.name === 'table' || destination.name === 'join'
      ? null : fromTable === undefined ? history.state?.returnTableId : fromTable;
    history.pushState(inviteToken ? { inviteToken } : returnTableId ? { returnTableId } : null, '', path);
    setRoute(readRoute());
  }, []);

  useEffect(() => {
    api<InstanceBranding>('/api/branding').then((brand) => {
      if (typeof brand.name !== 'string') return;
      setBranding(brand);
      document.title = `Poker Night for ${brand.name}`;
    }).catch(() => { /* Keep the default branding when discovery is unavailable. */ });
  }, []);

  useEffect(() => {
    if (previousRoute.current === route) return;
    previousRoute.current = route;
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [route]);

  useEffect(() => {
    // Keep an invite on this history entry, not as a redirect on unrelated pages.
    const initial = readRoute();
    if (initial.name === 'join') setRoute(initial);
    // Keep a bot-managed table link across the sign-in redirect, then clean the address bar.
    if (initial.name === 'table' && initial.manage) {
      sessionStorage.setItem(PENDING_MASTER, initial.tableId);
      history.replaceState(null, '', `/tables/${initial.tableId}`);
    }
    const params = new URLSearchParams(location.search);
    const state = params.get('auth');
    if (state === 'not-member') setAuth('not-member');
    else if (state) setNotice({ authCode: state });
    if (state) history.replaceState(null, '', location.pathname);

    const onPop = () => setRoute(readRoute());
    addEventListener('popstate', onPop);
    if (state !== 'not-member') {
      const sessionPath = initial.name === 'table' ? `/api/session?tableId=${initial.tableId}` : '/api/session';
      api<{ user: User }>(sessionPath)
        .then(({ user: me }) => {
          setUser(me);
          setAuth('signed-in');
          const pending = readPending();
          sessionStorage.removeItem(PENDING_INVITE);
          if (pending && parseRoute(location.pathname).name === 'home') {
            navigate(`/join/${pending.tableId}`, pending.token);
          } else if (readPendingMaster() && parseRoute(location.pathname).name !== 'table') {
            navigate(`/tables/${readPendingMaster()}/manage`);
          }
        })
        .catch((e) => {
          setAuth(e instanceof ApiError && e.code === 'not-member' ? 'not-member' : 'signed-out');
          if (e instanceof ApiError && e.status !== 401 && e.status !== 403) setNotice(e.message);
        });
    }
    return () => removeEventListener('popstate', onPop);
  }, [navigate]);

  const lostSession = useCallback((state: 'signed-out' | 'not-member') => {
    setUser(null);
    setAuth(state);
  }, []);

  const rememberInviteForSignIn = () => {
    if (route.name !== 'join') return;
    const token = currentInviteToken();
    if (token) sessionStorage.setItem(PENDING_INVITE, JSON.stringify({ tableId: route.tableId, token }));
  };

  const signOut = async (confirmed = false) => {
    if (signingOut) return;
    setSigningOut(confirmed ? 'confirming' : 'checking');
    try {
      await api('/auth/logout', { confirm: confirmed });
      setUser(null);
      setAuth('signed-out');
      navigate('/', undefined, null);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'confirm-sign-out') {
        signOutDialog.current?.showModal();
        return;
      }
      signOutDialog.current?.close();
      setNotice((e as Error).message);
    } finally {
      setSigningOut(null);
    }
  };

  const signedIn = auth === 'signed-in' && user !== null;
  const atTable = signedIn && route.name === 'table';
  const returnTableId: unknown = history.state?.returnTableId;
  const returnPath = typeof returnTableId === 'string' && TABLE_ID.test(returnTableId) ? `/tables/${returnTableId}` : null;
  const message = typeof notice === 'string' ? notice : authNotice(notice.authCode, branding.name);
  const title = (
    <h1><a href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>
      <span className="brand-mark" aria-hidden="true">♠</span> Poker Night
    </a></h1>
  );
  return (
    <div className={`app-shell${signedIn ? ' signed-in' : ''}${atTable ? ' table-screen' : ''}`}>
      <header className="app-header">
        {signedIn ? (
          <>
            <div className="masthead">
              {title}
              <div className="account">
                <Avatar name={user.name} src={user.avatar} />
                <span className="account-name">{user.name}</span>
                <button type="button" className="link-button" aria-disabled={signingOut !== null}
                  onClick={() => void signOut()}>Sign out</button>
              </div>
            </div>
            {!atTable && (
              <nav className="app-nav" aria-label="Poker Night">
                {returnPath && <a href={returnPath}
                  onClick={(e) => { e.preventDefault(); navigate(returnPath); }}>← Back to table</a>}
                <a href="/" aria-current={route.name === 'home' ? 'page' : undefined}
                  onClick={(e) => { e.preventDefault(); navigate('/'); }}>Your tables</a>
                <a href="/history" aria-current={route.name === 'history' ? 'page' : undefined}
                  onClick={(e) => { e.preventDefault(); navigate('/history'); }}>Table history</a>
              </nav>
            )}
          </>
        ) : (
          <>
            <p className="eyebrow">
              The card room <span aria-hidden="true">/</span>
              {branding.logoUrl && <img className="instance-logo" src={branding.logoUrl} alt=""
                onError={(event) => { event.currentTarget.hidden = true; }} />}
              <bdi>{branding.name}</bdi>
            </p>
            {title}
            <p className="intro">A private table for Texas Hold’em with friends.</p>
          </>
        )}
      </header>
      {signedIn && (
        <dialog ref={signOutDialog} className="table-dialog" aria-labelledby={signOutTitle} aria-describedby={signOutWarning}
          onCancel={(event) => { if (signingOut === 'confirming') event.preventDefault(); }}>
          <div className="dialog-head"><h2 id={signOutTitle}>Sign out during a hand?</h2></div>
          <p id={signOutWarning}>The hand will continue after you sign out. If you miss a turn, the table will check or fold for you. Two missed turns in a row mark you Away.</p>
          <div className="button-row">
            <button type="button" className="button primary" disabled={signingOut === 'confirming'}
              onClick={() => { play('click'); signOutDialog.current?.close(); }}>Stay signed in</button>
            <button type="button" className="button danger" disabled={signingOut === 'confirming'}
              onClick={() => { play('click'); void signOut(true); }}>Sign out anyway</button>
          </div>
        </dialog>
      )}
      <main ref={main} tabIndex={-1}>
        <InstanceName.Provider value={branding.name}>
          {message && <p className="notice" role="alert">{message} <button type="button" className="link-button" onClick={() => setNotice('')}>Dismiss</button></p>}
          {auth === 'loading' ? <p className="status-line" role="status">Checking your sign-in…</p>
            : auth === 'not-member' ? <NotMember instanceName={branding.name} />
            : !signedIn ? <SignedOut branding={branding} joining={route.name === 'join' || readPending() !== null} onSignIn={rememberInviteForSignIn} />
            : route.name === 'join' ? <Join key={`${route.tableId}:${route.inviteToken ?? ''}`} tableId={route.tableId}
              inviteToken={route.inviteToken} navigate={navigate} onSignedOut={lostSession} />
            : route.name === 'history' ? <HistoryIndex navigate={navigate} />
            : route.name === 'history-table' ? <History key={route.tableId} tableId={route.tableId} navigate={navigate} />
            : route.name === 'table' ? <Table key={route.tableId} tableId={route.tableId} user={user} navigate={navigate} onSignedOut={lostSession}
              onSignOut={() => void signOut()} signingOut={signingOut !== null}
              openLobby={() => navigate('/', undefined, route.tableId)}
              autoOpenMaster={manageIntent === route.tableId} />
            : <Home navigate={navigate} />}
        </InstanceName.Provider>
      </main>
    </div>
  );
}

function SignedOut({ joining, branding, onSignIn }: { joining: boolean; branding: InstanceBranding; onSignIn: () => void }) {
  return (
    <section className="panel" aria-labelledby="signin-title"
      style={branding.themeColor ? { borderInlineStart: `4px solid ${branding.themeColor}` } : undefined}>
      <h2 id="signin-title">{joining ? 'Sign in to take your seat' : 'Sign in to play'}</h2>
      <p>Poker Night is open to members of the community. Sign in with your {branding.name} account to {joining ? 'join this table' : 'host or join a table'}.</p>
      <a className="button primary" href="/auth/login" onClick={onSignIn}>Sign in with {branding.name}</a>
    </section>
  );
}

function NotMember({ instanceName }: { instanceName: string }) {
  return (
    <section className="panel" aria-labelledby="member-title">
      <h2 id="member-title">Join the community first</h2>
      <p>Your {instanceName} account is not a member of this table’s community. Ask the host for a community invite, join it in {instanceName}, then sign in again.</p>
      <a className="button" href="/auth/login">Sign in again</a>
    </section>
  );
}

function Home({ navigate }: { navigate: (path: string) => void }) {
  const [tables, setTables] = useState<TableSummary[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ tables: TableSummary[] }>('/api/tables').then((r) => setTables(r.tables)).catch((e) => setLoadError(e.message));
  }, []);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const { tableId, invite } = await api<{ tableId: string; invite: string }>('/api/tables', {});
      saveInvite(tableId, invite);
      navigate(`/tables/${tableId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="tables-title">
      <h2 id="tables-title">Your tables</h2>
      {error && <p className="notice" role="alert">{error}</p>}
      {loadError ? <p className="notice" role="alert">{loadError}</p>
        : tables === null ? <p className="status-line" role="status">Loading tables…</p>
        : tables.length === 0 ? <p>You are not seated at any open table. Create one, or open an invite link from the host.</p>
        : (
          <ul className="table-list">
            {tables.map((t) => (
              <li key={t.id}>
                <a href={`/tables/${t.id}`} onClick={(e) => { e.preventDefault(); navigate(`/tables/${t.id}`); }}>
                  {t.host ? 'Your table' : `${t.hostName}’s table`}
                </a>
                <span>
                  {t.players} of 10 seated · <a href={`/history/${t.id}`} onClick={(e) => { e.preventDefault(); navigate(`/history/${t.id}`); }}>Ledger and hand history</a>
                </span>
              </li>
            ))}
          </ul>
        )}
      <button type="button" className="button primary" onClick={create} disabled={busy}>{busy ? 'Creating…' : 'Create a table'}</button>
    </section>
  );
}

const JOIN_ERRORS: Record<string, string> = {
  'invite-invalid': 'This invite link is invalid or has been replaced. Ask the host for the current link.',
  'table-full': 'This table is full. All 10 seats are taken.',
  'entry-queue-full': 'Too many players are waiting for this table. Try again later.',
};

function Join({ tableId, inviteToken, navigate, onSignedOut }: {
  tableId: string;
  inviteToken?: string;
  navigate: (path: string) => void;
  onSignedOut: (reason: 'signed-out' | 'not-member') => void;
}) {
  const [token, setToken] = useState(inviteToken ?? null);
  const [status, setStatus] = useState<EntryStatus | null>(token ? { status: 'none' } : null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const phase = status?.status;
  const statusPath = `/api/tables/${tableId}/entry-request`;
  const tablePath = `/tables/${tableId}`;
  const clearInvite = () => {
    history.replaceState(null, '');
    setToken(null);
  };

  useEffect(() => {
    if (phase !== undefined) return;
    let active = true;
    const check = async () => {
      try {
        const next = await api<EntryStatus>(statusPath);
        if (!active) return;
        if (next.status === 'seated' || next.status === 'waiting') return navigate(tablePath);
        setError('');
        setStatus(next);
      } catch (e) {
        if (!active) return;
        if (e instanceof ApiError && e.status === 401) return onSignedOut('signed-out');
        if (e instanceof ApiError && e.code === 'not-member') return onSignedOut('not-member');
        setError('Could not reach the table server. Try refreshing the page.');
      }
    };
    void check();
    return () => {
      active = false;
    };
  }, [phase, statusPath, tablePath, navigate, onSignedOut]);

  const request = async () => {
    if (!token || sending) return;
    setError('');
    setSending(true);
    try {
      const next = await api<EntryStatus>(`/api/tables/${tableId}/join`, { token });
      if (!mounted.current) return;
      clearInvite();
      if (next.status === 'seated' || next.status === 'waiting') navigate(tablePath);
      else setStatus(next);
    } catch (e) {
      if (!mounted.current) return;
      const err = e as ApiError;
      if (err.status === 401) return onSignedOut('signed-out');
      if (err.code === 'not-member') return onSignedOut('not-member');
      setError(err.status === 0 || err.status === 429 || err.status >= 500
        ? 'The table server could not be reached. Try again.'
        : JOIN_ERRORS[err.code] ?? err.message);
    } finally {
      if (mounted.current) setSending(false);
    }
  };

  const problem = error || (phase === 'none' && !token ? JOIN_ERRORS['invite-invalid'] : '');
  const canRequest = phase === 'none' && token !== null;

  return (
    <section className="panel" aria-labelledby="join-title" aria-live="polite">
      <h2 id="join-title">{phase === 'closed' ? 'This table has closed' : problem && phase === 'none' ? 'Could not join this table' : 'Take your seat'}</h2>
      {problem && <p role="alert">{problem}</p>}
      {phase === undefined && !error && <p className="status-line" role="status">Checking your entry request…</p>}
      {canRequest && (
        <>
          {!error && <p>Request a seat and watch the table while the Table master reviews your buy-in. Anyone approved during a hand joins the next deal.</p>}
          <button type="button" className="button primary" disabled={sending} onClick={() => void request()}>
            {sending ? 'Sending request…' : error ? 'Try again' : 'Buy in'}
          </button>
        </>
      )}
      {status?.status === 'declined' && (
        <p role="status">The Table master declined this buy-in request. You can ask again with a fresh invite link.</p>
      )}
      {phase === 'closed' && <p role="status">Your buy-in request is no longer active.</p>}
      <a className="button" href="/" onClick={(e) => {
        e.preventDefault();
        clearInvite();
        navigate('/');
      }}>Back to your tables</a>
    </section>
  );
}

const STATUS: Record<string, string> = { connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…' };

function Table({ tableId, user, navigate, openLobby, onSignedOut, autoOpenMaster, onSignOut, signingOut }: {
  tableId: string;
  user: User;
  navigate: (path: string) => void;
  openLobby: () => void;
  onSignedOut: (state: 'signed-out' | 'not-member') => void;
  /** A bot-managed link: the table master dialog opens for the host once the snapshot arrives. */
  autoOpenMaster: boolean;
  onSignOut: () => void;
  signingOut: boolean;
}) {
  const { snapshot, connection, error, clockOffset, busy, send } = useTableSocket(tableId);
  const masterDialog = useRef<HTMLDialogElement>(null);
  const inviteDialog = useRef<HTMLDialogElement>(null);
  const lobbyDialog = useRef<HTMLDialogElement>(null);
  const lobbyTitle = useId();
  const lobbyDescription = useId();
  const historyDrawer = useId();
  const historyLink = useRef<HTMLAnchorElement>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [masterSection, setMasterSection] = useState<HostSection>('players');
  const invite = useHostInvite(tableId, snapshot?.botPosts ?? false);
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [displayEdit, setDisplayEdit] = useState<{ unit: AmountDisplay; saving: boolean; blinds?: boolean } | null>(null);
  const displayTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!displayEdit?.saving || busy) return;
    if (snapshot?.displayConfigured && snapshot.settings.displayUnit === displayEdit.unit) setDisplayEdit(null);
    else if (error) setDisplayEdit({ ...displayEdit, saving: false });
  }, [displayEdit, busy, snapshot?.displayConfigured, snapshot?.settings.displayUnit, error]);
  useLayoutEffect(() => {
    if (displayEdit) return;
    const dialog = masterDialog.current;
    if (dialog?.open) (displayTrigger.current ?? dialog.querySelector<HTMLElement>('.host-nav [aria-pressed="true"]'))?.focus();
    displayTrigger.current = null;
  }, [displayEdit]);
  useEffect(() => {
    if (connection === 'signed-out' || connection === 'not-member') onSignedOut(connection);
    if (connection === 'spectating-ended') navigate(`/join/${tableId}`);
  }, [connection, onSignedOut, navigate, tableId]);
  // Consume the bot-managed intent once the signed-in host sees the snapshot (non-hosts never receive controls).
  useEffect(() => {
    if (autoOpenMaster && snapshot) sessionStorage.removeItem(PENDING_MASTER);
  }, [autoOpenMaster, snapshot]);

  if (connection === 'spectating-ended') return <p role="status">Checking your entry request…</p>;
  if (connection === 'left' || (snapshot && snapshot.you.seat === 0 && !snapshot.you.spectating)) {
    return (
      <section className="panel">
        <h2>You left the table</h2>
        <p className="hint">If you recorded a settlement here, you can still view your ledger and the completed hands.</p>
        <a className="button" href={`/history/${tableId}`} onClick={(e) => { e.preventDefault(); navigate(`/history/${tableId}`); }}>Ledger and hand history</a>
        <a className="button" href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>Back to your tables</a>
      </section>
    );
  }
  if (connection === 'not-found') {
    return (
      <section className="panel">
        <h2>Table not found</h2>
        <p>This table does not exist, or you do not have a seat. Ask the host for an invite link.</p>
        <a className="button" href="/history" onClick={(e) => { e.preventDefault(); navigate('/history'); }}>Ledger and hand history</a>
        <a className="button" href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>Back to your tables</a>
      </section>
    );
  }
  if (!snapshot) return <p className="status-line" role="status">Connecting to the table…</p>;
  const host = snapshot.hostId === user.id && !snapshot.closed;
  const disabled = connection !== 'live' || busy;
  const firstDisplay = host && !snapshot.displayConfigured;
  const choosingBlinds = firstDisplay && displayEdit?.blinds;
  const editingDisplay = firstDisplay || displayEdit !== null;
  const displayUnit = displayEdit?.unit;
  const savingDisplay = displayEdit?.saving ?? false;
  const canSaveDisplay = !disabled && !snapshot.hand && !savingDisplay && displayUnit !== undefined
    && (firstDisplay || displayUnit !== snapshot.settings.displayUnit);
  const defaultSection = snapshot.entryRequests.length || (!snapshot.hand && !snapshot.game.running) ? 'players' : 'game';
  const openPlayers = () => {
    setMasterSection('players');
    masterDialog.current?.showModal();
  };
  const editStack = (userId: string) => {
    setSelectedPlayerId(userId);
    openPlayers();
  };
  const closeHistory = () => {
    setShowHistory(false);
    historyLink.current?.focus({ preventScroll: true });
  };
  const liveGame = !snapshot.closed && (snapshot.hand !== null || snapshot.game.running);
  const hostMayChange = host && snapshot.seats.some((seat) => seat?.connected && seat.userId !== user.id);
  const firstDeal = host && snapshot.game.handNo === 0 && !snapshot.game.running;
  const betting = snapshot.hand !== null && snapshot.you.options !== null && !snapshot.game.paused;
  const gameControls = <GameControls snapshot={snapshot} disabled={disabled} send={send} />;
  let setup: ReactNode;
  if (firstDeal) {
    let funded = 0;
    let seated = 0;
    for (const seat of snapshot.seats) {
      if (!seat) continue;
      seated += 1;
      if (seat.stack > 0 && !seat.away) funded += 1;
    }
    const pending = snapshot.entryRequests.length;
    const needsChips = !snapshot.seats[snapshot.you.seat - 1]?.stack;
    if (firstDisplay) setup = <button type="button" className="button primary" onClick={openPlayers}>Choose Chips or Money</button>;
    else if (pending) setup = <button type="button" className="button primary" onClick={openPlayers}>Review {pending} pending {pending === 1 ? 'buy-in' : 'buy-ins'}</button>;
    else if (needsChips) setup = <button type="button" className="button primary" onClick={openPlayers}>Fund your seat</button>;
    else if (funded >= 2) setup = <button type="button" className="button primary" disabled={disabled} onClick={() => send({ type: 'start' })}>Start game</button>;
    else if (seated < 2) setup = <button type="button" className="button primary" onClick={() => inviteDialog.current?.showModal()}>Invite players</button>;
    else setup = <button type="button" className="button primary" onClick={openPlayers}>Review player stacks</button>;
  }
  return (
    <>
      {connection === 'reconnecting' && <p className="notice" role="status">Connection lost. Reconnecting… Your seat is kept.</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      <dialog ref={lobbyDialog} className="table-dialog" aria-labelledby={lobbyTitle} aria-describedby={lobbyDescription}>
        <div className="dialog-head"><h2 id={lobbyTitle}>Go to the lobby?</h2></div>
        <p id={lobbyDescription}>Your seat is kept.{liveGame && ' The game can continue while you’re away, and you could miss a turn.'}
          {hostMayChange && ' Table master may pass to another player if you stay away.'}</p>
        <div className="button-row">
          <button type="button" className="button primary" onClick={() => { play('click'); lobbyDialog.current?.close(); }}>Stay at table</button>
          <button type="button" className="button" onClick={() => { play('click'); openLobby(); }}>Go to lobby</button>
        </div>
      </dialog>
      <TableView snapshot={snapshot} status={STATUS[connection] ?? ''} clockOffset={clockOffset} setup={setup}
        bettingControls={betting ? gameControls : undefined}
        historyDrawer={showHistory && (
          <aside id={historyDrawer} className="table-history-drawer" aria-label="Table history" onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeHistory();
            }
          }}>
            <div className="drawer-head">
              <h2>Table history</h2>
              <button type="button" className="tool-button" autoFocus onClick={closeHistory}>Back to table</button>
            </div>
            <History key={snapshot.hostId} tableId={tableId} tableSettings={snapshot.settings}
              revision={snapshot.hand && !snapshot.game.paused ? `hand:${snapshot.hand.id}` : `table:${snapshot.version}`} />
          </aside>
        )}
        customize={!disabled && !snapshot.closed && snapshot.you.seat > 0 ? send : undefined}
        onEditStack={host ? editStack : undefined} tools={(
        <>
          {host && (
            <>
              <TableDialog label="Invite" title="Invite players" dialogRef={inviteDialog}>
                {masterSection !== 'invite' && invite}
              </TableDialog>
              <TableDialog label="Table master" title={choosingBlinds ? 'Set blinds' : firstDisplay ? 'Choose table units' : displayEdit ? 'Table display' : 'Table master'}
                autoOpen={autoOpenMaster || firstDisplay} dialogRef={masterDialog} protectedEdit={editingDisplay}
                badge={snapshot.entryRequests.length} onOpen={() => setMasterSection(defaultSection)} onClose={() => {
                  setSelectedPlayerId(null);
                  if (masterSection === 'invite') setMasterSection(defaultSection);
                }}>
                {connection === 'reconnecting' && <p className="notice" role="status">Connection lost. Reconnecting…</p>}
                {error && <p className="notice" role="alert">{error}</p>}
                {!firstDisplay && <div hidden={editingDisplay}>
                  <HostControls snapshot={snapshot} disabled={disabled} send={send} selectedPlayerId={selectedPlayerId}
                    section={masterSection} onSectionChange={setMasterSection} invite={invite} onEditDisplay={(button) => {
                      displayTrigger.current = button;
                      setDisplayEdit({ unit: snapshot.settings.displayUnit, saving: false });
                    }} />
                </div>}
                {choosingBlinds ? <BlindSetup settings={snapshot.settings} unit={displayEdit.unit}
                  disabled={disabled || savingDisplay} saving={savingDisplay}
                  back={() => setDisplayEdit({ unit: displayEdit.unit, saving: false })}
                  save={(settings) => {
                    setDisplayEdit({ ...displayEdit, saving: true });
                    send({ type: 'settings', settings });
                  }} /> : editingDisplay && <form onSubmit={(event) => {
                  event.preventDefault();
                  if (!canSaveDisplay) return;
                  if (firstDisplay) {
                    setDisplayEdit({ unit: displayUnit, saving: false, blinds: true });
                    return;
                  }
                  setDisplayEdit({ unit: displayUnit, saving: true });
                  send({ type: 'settings', settings: { displayUnit } });
                }}>
                  <p>{firstDisplay
                    ? 'Choose one unit for everyone at the table. Next, set the small and big blinds. Money shows stack value, not a payment.'
                    : 'This changes how everyone sees amounts. It doesn’t change stacks, recorded cash, or play.'}</p>
                  <fieldset className="display-unit" disabled={savingDisplay}>
                    <legend>Show amounts as</legend>
                    <div className="unit-options">
                      <label><input type="radio" name="table-display" value="chips" autoFocus={firstDisplay && displayUnit === 'chips'}
                        checked={displayUnit === 'chips'} onChange={() => setDisplayEdit({ unit: 'chips', saving: false })} /> <span>Chips</span></label>
                      <label><input type="radio" name="table-display" value="currency" autoFocus={firstDisplay && displayUnit === 'currency'}
                        checked={displayUnit === 'currency'} onChange={() => setDisplayEdit({ unit: 'currency', saving: false })} />
                        <span>Money ({snapshot.settings.currency})</span></label>
                    </div>
                  </fieldset>
                  {snapshot.hand && <p role="status">You can save between hands.</p>}
                  <div className="button-row">
                    <button type="submit" className="button primary" disabled={!canSaveDisplay}>
                      {firstDisplay ? 'Next' : savingDisplay ? 'Saving…' : 'Save'}
                    </button>
                    <button type="button" className="button" disabled={savingDisplay} onClick={() => {
                      setDisplayEdit(null);
                      if (firstDisplay) masterDialog.current?.close();
                    }}>Cancel</button>
                  </div>
                </form>}
              </TableDialog>
            </>
          )}
          <a className="tool-button" href="/" aria-label="Back to your tables" onClick={(event) => {
            event.preventDefault();
            if (liveGame || hostMayChange) lobbyDialog.current?.showModal();
            else openLobby();
          }}>Lobby</a>
          {!snapshot.you.spectating && (
            <a ref={historyLink} className="tool-button" href={`/history/${tableId}`} aria-label="Ledger and hand history"
              aria-expanded={showHistory} aria-controls={showHistory ? historyDrawer : undefined} onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                setShowHistory(!showHistory);
              }}>History</a>
          )}
          <span className="hud-account">
            <Avatar name={user.name} src={user.avatar} />
            <span className="hud-account-name">{user.name}</span>
            <button type="button" className="link-button" aria-disabled={signingOut}
              onClick={onSignOut}>Sign out</button>
          </span>
        </>
      )} reveal={snapshot.you.revealUntil !== null && snapshot.last && (
        <RevealControls key={snapshot.last.id} handId={snapshot.last.id} until={snapshot.you.revealUntil}
          clockOffset={clockOffset} disabled={disabled} send={send} />
      )}>
        {snapshot.you.spectating && (
          <p className="waiting-buyin" role="status">Buy-in request sent. You’re spectating while the Table master reviews it.</p>
        )}
        {!snapshot.you.spectating && snapshot.hand && !snapshot.seats[snapshot.you.seat - 1]?.hand && (
          <p className="waiting-buyin" role="status">{snapshot.seats[snapshot.you.seat - 1]?.stack
            ? 'You’re seated. You can play on the next deal.'
            : 'You’re out of chips. The Table master can issue a new stack.'}</p>
        )}
        {!betting && gameControls}
        {host && <DealControls snapshot={snapshot} disabled={disabled} send={send} />}
      </TableView>
    </>
  );
}

function BlindSetup({ settings, unit, disabled, saving, back, save }: {
  settings: Settings; unit: AmountDisplay; disabled: boolean; saving: boolean;
  back: () => void; save: (settings: Partial<Settings>) => void;
}) {
  const [small, setSmall] = useState('');
  const [big, setBig] = useState('');
  const money = unit === 'currency';
  const amounts = stackAmounts({ displayUnit: unit, currency: settings.currency, chipValueMinor: 1 });
  const label = money ? amounts.unit : 'chips';
  const smallAmount = amounts.chips(small);
  const bigAmount = amounts.chips(big);
  // Keep whole-unit tables at their existing price. Fractional blinds need exact minor-unit chips.
  const rate = money ? settings.chipValueMinor : 1;
  const fractional = smallAmount % rate > 0 || bigAmount % rate > 0;
  const smallBlind = fractional ? smallAmount : smallAmount / rate;
  const bigBlind = fractional ? bigAmount : bigAmount / rate;
  const valid = Number.isSafeInteger(smallBlind) && Number.isSafeInteger(bigBlind)
    && smallBlind >= 1 && smallBlind <= bigBlind && bigBlind <= MAX_CHIPS;
  const startingChips = Math.max(bigBlind, fractional ? settings.startingChips * rate : settings.startingChips);
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (disabled || !valid) return;
      save({ displayUnit: unit, smallBlind, bigBlind, startingChips, ...(fractional && { chipValueMinor: 1 }) });
    }}>
      <p>Set the forced bets for each hand before funding seats or approving players.</p>
      <div className="host-fields">
        <div className="host-field">
          <label htmlFor="setup-small">Small blind ({label})</label>
          <input id="setup-small" type="number" inputMode={amounts.inputMode} min={amounts.step} step={amounts.step}
            autoFocus required disabled={disabled} value={small} onChange={(event) => setSmall(event.currentTarget.value)} />
        </div>
        <div className="host-field">
          <label htmlFor="setup-big">Big blind ({label})</label>
          <input id="setup-big" type="number" inputMode={amounts.inputMode} min={amounts.step} step={amounts.step}
            required disabled={disabled} value={big} onChange={(event) => setBig(event.currentTarget.value)} />
        </div>
      </div>
      <p className="hint" role="status">
        {small && big && !valid ? smallBlind > bigBlind ? 'The big blind must be at least the small blind.'
          : `Enter positive blinds in steps of ${amounts.step}, up to ${MAX_CHIPS.toLocaleString()} chips.`
          : money ? `Chip value: ${formatMinor(fractional ? 1 : rate, settings.currency)}. You can change the blinds later in Settings.`
            : 'Use whole chips. You can change the blinds later in Settings.'}
      </p>
      <div className="button-row">
        <button type="submit" className="button primary" disabled={disabled || !valid}>{saving ? 'Saving…' : 'Save blinds'}</button>
        <button type="button" className="button" disabled={saving} onClick={back}>Back</button>
      </div>
    </form>
  );
}

function RevealControls({ handId, until, clockOffset, disabled, send }: {
  handId: number; until: number; clockOffset: RefObject<number>; disabled: boolean; send: (command: Command) => void;
}) {
  const [now, setNow] = useState(() => Date.now() + clockOffset.current);
  const total = useRef<number | null>(null);
  if (total.current === null) total.current = Math.max(1, until - (Date.now() + clockOffset.current));
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() + clockOffset.current), 200);
    return () => clearInterval(timer);
  }, [clockOffset]);
  const remaining = Math.max(0, until - now);
  const seconds = Math.ceil(remaining / 1000);
  if (seconds <= 0) return null;
  const percent = Math.max(0, Math.min(100, (remaining / total.current) * 100));
  return (
    <section className="reveal-controls" aria-label="Winning hand visibility">
      <strong>You won the hand</strong>
      <p className="hint">Show your cards to everyone, or keep them private.</p>
      <div className="decision-meter" aria-hidden="true"><span style={{ width: `${percent}%` }} /></div>
      <p className="decision-default">Cards stay private if you don’t choose. <span role="timer">{seconds}s</span></p>
      <div className="button-row">
        <button type="button" className="button primary" disabled={disabled}
          onClick={() => send({ type: 'reveal', handId, show: true })}>Show my cards</button>
        <button type="button" className="button" disabled={disabled}
          onClick={() => send({ type: 'reveal', handId, show: false })}>Keep them private</button>
      </div>
    </section>
  );
}

function TableDialog({ label, title, children, autoOpen, dialogRef, badge = 0, onOpen, onClose, protectedEdit = false }: {
  label: string; title: string; children: ReactNode; autoOpen?: boolean; protectedEdit?: boolean;
  dialogRef?: RefObject<HTMLDialogElement | null>; badge?: number; onOpen?: () => void; onClose?: () => void;
}) {
  const localDialog = useRef<HTMLDialogElement>(null);
  const dialog = dialogRef ?? localDialog;
  const titleId = useId();
  useEffect(() => {
    if (autoOpen && !dialog.current?.open) dialog.current?.showModal();
  }, [autoOpen, dialog]);
  return (
    <>
      <button type="button" className="tool-button" aria-label={label} aria-haspopup="dialog"
        aria-description={badge ? `${badge} pending buy-in ${badge === 1 ? 'request' : 'requests'}` : undefined}
        onClick={() => { onOpen?.(); dialog.current?.showModal(); }}>
        {label}{badge > 0 && <span className="entry-count" aria-hidden="true">{badge}</span>}
      </button>
      <dialog ref={dialog} className="table-dialog" closedby={protectedEdit ? 'none' : 'any'} aria-labelledby={titleId}
        onCancel={(event) => { if (protectedEdit) event.preventDefault(); }} onClose={onClose}>
        <div className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          {!protectedEdit && <button type="button" className="tool-button" onClick={() => dialog.current?.close()}>Done</button>}
        </div>
        {children}
      </dialog>
    </>
  );
}

/** Both entry points share the link and any in-flight replacement, even when the dialog changes. */
function useHostInvite(tableId: string, botPosts: boolean) {
  const [link, setLink] = useState(() => localStorage.getItem(inviteKey(tableId)) ?? '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const token = link.split('#')[1];

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== inviteKey(tableId) && event.key !== null) return;
      setLink(localStorage.getItem(inviteKey(tableId)) ?? '');
      setMessage('');
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [tableId]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setMessage('Invite link copied.');
    } catch {
      setMessage('Copy failed. Select the link and copy it manually.');
    }
  };
  const rotate = async () => {
    setBusy(true);
    try {
      const { invite } = await api<{ invite: string }>(`/api/tables/${tableId}/invite`, {});
      setLink(saveInvite(tableId, invite));
      setMessage('New invite link created. The old link no longer admits new players.');
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="invite-content">
      {link ? (
        <div className="field-row">
          <label className="visually-hidden" htmlFor="invite-link">Invite link</label>
          <input id="invite-link" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="button primary" onClick={copy}>Copy link</button>
        </div>
      ) : <p>Invite links are shown only once, on the device that created them. Replace the link to get a new one.</p>}
      <p className="hint">Community members with this link can request a seat and spectate. Replacing it preserves current seats and requests.</p>
      <button type="button" className="button" onClick={rotate} disabled={busy}>Replace invite link</button>
      <p className="status-line" role="status">{message}</p>
      {botPosts && token && <BotPost key={token} tableId={tableId} type="invite" token={token} />}
    </div>
  );
}
