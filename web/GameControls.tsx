import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { currencyDigits, MAX_CHIP_VALUE } from '../server/currency.ts';
import {
  type Action, type AmountDisplay, type Command,
  type EntryRequest, type LedgerEntry, type LedgerView,
  MAX_CHIPS, MAX_CORRECTION_REASON, MAX_MINOR, type Options, type SeatView, type Settings, type Snapshot,
} from '../server/protocol.ts';
import { cashAmounts, formatAmount, stackAmounts } from './amounts.ts';
import { api } from './api.ts';
import { LABELS } from './History.tsx';
import { Avatar } from './Table.tsx';

interface GameControlsProps {
  snapshot: Snapshot;
  /** True while the socket is reconnecting or signed out: every button is dead and the table shows why. */
  disabled: boolean;
  send: (command: Command) => void;
  /** The seat-name button's player; HostControls preselects that player where a target is needed. */
  selectedPlayerId?: string | null;
}

const CORRECTION_LABELS = { ...LABELS, rebuy: 'Rebuy' } as Record<LedgerEntry['kind'], string>;

const HOST_SECTIONS = [
  ['game', 'Game flow'],
  ['players', 'Players'],
  ['settlement', 'Settlement'],
  ['settings', 'Settings'],
  ['invite', 'Invite link'],
] as const;

export type HostSection = typeof HOST_SECTIONS[number][0];

/** Table configuration, corrections, and settlements live in one dialog; the table dock stays about the hand. */
export function HostControls({ snapshot, send, disabled, selectedPlayerId, section, invite, onSectionChange, onEditDisplay }: GameControlsProps & {
  section: HostSection;
  invite: ReactNode;
  onSectionChange: (section: HostSection) => void;
  onEditDisplay: (button: HTMLButtonElement) => void;
}) {
  const id = useId();
  const { game, hand, closed, settings } = snapshot;
  if (closed) return <p className="hint">This table is closed. Receipts and final stacks are in History.</p>;
  const busy = disabled || hand !== null;
  const canPause = hand !== null || game.running;
  const unitKey = `${settings.displayUnit}:${settings.currency}:${settings.chipValueMinor}`;
  return (
    <div className="host-panel">
      <nav className="host-nav" aria-label="Table master sections">
        {HOST_SECTIONS.map(([key, label]) => <button type="button" key={key} className="tool-button"
          aria-pressed={section === key} aria-controls={`${id}-${key}`} onClick={() => onSectionChange(key)}>{label}</button>)}
      </nav>
      <section className="host-section" id={`${id}-game`} hidden={section !== 'game'} aria-label="Game flow">
        <h3>Game flow</h3>
        <p className="hint">Pause to freeze the action clock. Stop after this hand to leave time for settlement.</p>
        <div className="button-row">
          <button type="button" className="button"
            disabled={disabled || (!game.running && !hand)}
            onClick={() => send({ type: game.running ? 'stop' : 'continue' })}>
            {game.running || !hand ? 'Stop after hand' : 'Keep dealing'}
          </button>
          <button type="button" className="button" disabled={disabled || (!game.paused && !canPause)}
            onClick={() => send({ type: game.paused ? 'resume' : 'pause' })}>
            {game.paused ? 'Resume table' : 'Pause table'}
          </button>
        </div>
        {game.paused && <p className="hint" role="status">Paused. The action clock is frozen.</p>}
        {!game.running && hand && <p className="hint" role="status">Dealing will stop after this hand.</p>}
      </section>
      <div id={`${id}-players`} hidden={section !== 'players'} role="group" aria-label="Player stacks">
        <EntryRequests key={unitKey} snapshot={snapshot} send={send} disabled={disabled} />
        <TargetedStack key={`${unitKey}:${selectedPlayerId}`} snapshot={snapshot} send={send} disabled={disabled} selectedPlayerId={selectedPlayerId} />
        <GiveChips snapshot={snapshot} send={send} disabled={disabled} />
      </div>
      <div id={`${id}-settlement`} hidden={section !== 'settlement'} role="group" aria-label="Settlement">
        <CashOut key={`cashout:${unitKey}`} snapshot={snapshot} send={send} disabled={disabled} />
        <Corrections key={`corrections:${unitKey}`} snapshot={snapshot} send={send} disabled={busy} active={section === 'settlement'} />
        <CloseTable snapshot={snapshot} send={send} disabled={disabled} />
      </div>
      <div id={`${id}-settings`} hidden={section !== 'settings'} role="group" aria-label="Settings">
        <SettingsForm key={`${unitKey}:${settings.smallBlind}:${settings.bigBlind}:${settings.startingChips}:${settings.buyInMinor}`}
          snapshot={snapshot} send={send} busy={busy} />
        <section className="host-section" aria-label="Table display">
          <h3>Table display</h3>
          <p className="hint">Everyone sees amounts in {settings.displayUnit === 'chips' ? 'chips' : settings.currency}. Change the display between hands.</p>
          <button type="button" className="button" onClick={(event) => onEditDisplay(event.currentTarget)}>Change table display</button>
        </section>
        <TurnTime key={settings.turnSeconds} settings={settings} send={send} disabled={disabled} />
        <TransferHost snapshot={snapshot} send={send} disabled={disabled} />
      </div>
      <section className="host-section" id={`${id}-invite`} hidden={section !== 'invite'} aria-label="Invite players">
        <h3>Invite link</h3>
        {section === 'invite' && invite}
      </section>
    </div>
  );
}

function EntryRequests({ snapshot, send, disabled }: GameControlsProps) {
  const { entryRequests: requests, hand, settings } = snapshot;
  if (!requests.length) return <p className="hint">No pending buy-ins. New requests appear here.</p>;
  return (
    <div className="entry-requests" role="region" aria-label="Pending entry requests">
      <p role="status" aria-live="polite">
        <span className="entry-count" aria-hidden="true">{requests.length}</span>
        <span className="visually-hidden">{requests.length} pending entry request{requests.length === 1 ? '' : 's'}.</span>
        {requests.length === 1 ? 'A player is waiting to buy in.' : 'Players are waiting to buy in.'}
      </p>
      <ul aria-label="Pending entry requests">
        {requests.map((request) => (
          <EntryApproval key={request.id} request={request}
            settings={settings} send={send} disabled={disabled} />
        ))}
      </ul>
      {hand && <p className="hint">You can approve now. New players watch until the next hand.</p>}
    </div>
  );
}

function EntryApproval({ request, settings, send, disabled }: {
  request: EntryRequest; settings: Settings; send: GameControlsProps['send']; disabled: boolean;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [amountsReady, setAmountsReady] = useState(false);
  return (
    <li>
      <span className="entry-player">
        <Avatar name={request.user.name} src={request.user.avatar} />
        <span>{request.user.name} · ready to enter at the next deal</span>
      </span>
      <form className="entry-approval" onSubmit={(event) => {
        event.preventDefault();
        if (disabled || !amountsReady || !confirmed) return;
        const data = new FormData(event.currentTarget);
        setConfirmed(false);
        send({
          type: 'buyin', userId: request.user.id, requestId: request.id, currency: settings.currency,
          chips: stackAmounts(settings).chips(data.get('chips')), amountMinor: cashAmounts(settings).minor(data.get('amountMinor') || '0'),
        });
      }}>
        <IssuanceFields settings={settings} prefill={false} disabled={disabled} onChange={(event) => {
          const fields = event.currentTarget.form?.querySelectorAll<HTMLInputElement>('input[type="number"]');
          setAmountsReady(fields !== undefined && Array.from(fields).every((field) => field.validity.valid));
          setConfirmed(false);
        }} />
        <label className="confirm-row">
          <input type="checkbox" required checked={confirmed} disabled={disabled || !amountsReady}
            onChange={(event) => setConfirmed(event.currentTarget.checked)} /> I confirm this entry and chip issuance.
        </label>
        <div className="button-row">
          <button type="submit" className="button primary" disabled={disabled || !amountsReady || !confirmed}>Approve</button>
          <button type="button" className="tool-button" disabled={disabled}
            onClick={() => send({ type: 'decline-entry', requestId: request.id })}>Decline</button>
        </div>
      </form>
    </li>
  );
}

const STACK_FIELDS = { smallBlind: 'Small blind', bigBlind: 'Big blind', startingChips: 'Starting stack' } as const;

function SettingsForm({ snapshot, send, busy }: { snapshot: Snapshot; send: GameControlsProps['send']; busy: boolean }) {
  const { settings, currencyLocked } = snapshot;
  const unit = settings.displayUnit;
  const [currency, setCurrency] = useState(settings.currency);
  const [code, setCode] = useState(settings.currency);
  const [rate, setRate] = useState(settings.chipValueMinor);
  const [price, setPrice] = useState(() => cashAmounts({ currency: settings.currency, displayUnit: 'currency' }).input(settings.chipValueMinor));
  const [buyIn, setBuyIn] = useState(() => cashAmounts(settings).input(settings.buyInMinor));
  const [draft, setDraft] = useState(() => {
    const stacks = stackAmounts(settings);
    return {
      smallBlind: stacks.input(settings.smallBlind), bigBlind: stacks.input(settings.bigBlind),
      startingChips: stacks.input(settings.startingChips),
    };
  });
  const currencyValid = currency === code;
  const cash = cashAmounts({ currency: code, displayUnit: unit });
  const pricing = cashAmounts({ currency: code, displayUnit: 'currency' });
  const priceMinor = pricing.minor(price);
  const scale = 10 ** currencyDigits(code);
  const priceValid = Number.isSafeInteger(priceMinor) && priceMinor >= 1 && priceMinor <= scale * MAX_CHIP_VALUE;
  const stacks = stackAmounts({ displayUnit: unit, currency: code, chipValueMinor: rate });
  const smallBlind = stacks.chips(draft.smallBlind);
  const bigBlind = stacks.chips(draft.bigBlind);
  const startingChips = stacks.chips(draft.startingChips);
  const buyInMinor = cash.minor(buyIn);
  const valid = currencyValid && priceValid && [smallBlind, bigBlind, startingChips].every((n) =>
    Number.isSafeInteger(n) && n >= 1 && n <= MAX_CHIPS)
    && smallBlind <= bigBlind && bigBlind <= startingChips
    && Number.isSafeInteger(buyInMinor) && buyInMinor >= 0 && buyInMinor <= MAX_MINOR;
  const updateDisplay = (nextUnit: AmountDisplay, nextCode: string, nextPrice: number) => {
    const nextStack = stackAmounts({ displayUnit: nextUnit, currency: nextCode, chipValueMinor: nextPrice });
    const convert = (raw: string) => {
      const chips = stacks.chips(raw);
      return Number.isSafeInteger(chips) ? nextStack.input(chips) : raw;
    };
    setDraft({ smallBlind: convert(draft.smallBlind), bigBlind: convert(draft.bigBlind), startingChips: convert(draft.startingChips) });
  };
  return (
    <section className="host-section" aria-label="Table settings">
      <h3>Table settings</h3>
      <p className="hint">Save to update the table and Table master menus. Settle actual cash separately.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (busy || !valid) return;
        send({ type: 'settings', settings: { smallBlind, bigBlind, startingChips, buyInMinor,
          currency, chipValueMinor: priceMinor } });
      }}>
        <div className="host-fields">
          {unit === 'currency' && (
            <div className="host-field">
              <label htmlFor="setting-chipValue">Chip value ({pricing.summaryUnit} per chip)</label>
              <input id="setting-chipValue" type="number" inputMode={pricing.inputMode} min={pricing.step}
                max={MAX_CHIP_VALUE} step={pricing.step} value={price} disabled={busy} required
                onChange={(event) => {
                  const raw = event.currentTarget.value;
                  const minor = pricing.minor(raw);
                  if (Number.isSafeInteger(minor) && minor > 0 && minor <= scale * MAX_CHIP_VALUE) {
                    updateDisplay(unit, code, minor);
                    setRate(minor);
                  }
                  setPrice(raw);
                }} />
            </div>
          )}
          {(Object.keys(STACK_FIELDS) as (keyof typeof STACK_FIELDS)[]).map((key) => (
            <div className="host-field" key={key}>
              <label htmlFor={`setting-${key}`}>{STACK_FIELDS[key]} ({unit === 'currency' ? stacks.unit : 'chips'})</label>
              <input id={`setting-${key}`} type="number" inputMode={stacks.inputMode} min={stacks.step}
                max={stacks.input(MAX_CHIPS)} step={stacks.step} value={draft[key]} disabled={busy} required
                onChange={(event) => setDraft({ ...draft, [key]: event.currentTarget.value })} />
            </div>
          ))}
          <div className="host-field">
            <label htmlFor="setting-buyInMinor">Buy-in value ({cash.summaryUnit})</label>
            <input id="setting-buyInMinor" type="number" inputMode={cash.inputMode} min={0} max={cash.input(MAX_MINOR)}
              step={cash.step} value={buyIn} disabled={busy} required onChange={(event) => setBuyIn(event.currentTarget.value)} />
          </div>
          <div className="host-field">
            <label htmlFor="setting-currency">Currency</label>
            <input id="setting-currency" maxLength={3} value={currency} disabled={busy} readOnly={currencyLocked} required
              onChange={(event) => {
                const raw = event.currentTarget.value.toUpperCase();
                if (/^[A-Z]{3}$/.test(raw) && raw !== code) {
                  const newPricing = cashAmounts({ currency: raw, displayUnit: 'currency' });
                  const newScale = 10 ** currencyDigits(raw);
                  const newPrice = Math.max(1, Math.round(rate * newScale / scale));
                  updateDisplay(unit, raw, newPrice);
                  setCode(raw);
                  setRate(newPrice);
                  setPrice(newPricing.input(newPrice));
                  if (Number.isSafeInteger(buyInMinor) && unit === 'currency') {
                    setBuyIn(newPricing.input(Math.round(buyInMinor * newScale / scale)));
                  }
                }
                setCurrency(raw);
              }} />
          </div>
        </div>
        {currencyLocked && <p className="hint">Currency is locked to {settings.currency} after the first ledger entry.</p>}
        {!valid && <p className="hint" role="status">Enter amounts in whole chips at the selected chip value, with small blind ≤ big blind ≤ starting stack.</p>}
        <button type="submit" className="button" disabled={busy || !valid}>Save settings</button>
      </form>
    </section>
  );
}

function TurnTime({ settings, send, disabled }: { settings: Settings; send: GameControlsProps['send']; disabled: boolean }) {
  return (
    <section className="host-section" aria-label="Turn time">
      <h3>Turn time</h3>
      <p className="hint">Sets how long players have to act on each turn. Changes apply from the next turn without moving the current clock.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        const turnSeconds = Number(new FormData(event.currentTarget).get('turnSeconds'));
        send({ type: 'settings', settings: { turnSeconds } });
      }}>
        <div className="host-field">
          <label htmlFor="setting-turnSeconds">Turn seconds</label>
          <input id="setting-turnSeconds" name="turnSeconds" type="number" inputMode="numeric"
            min={10} max={300} disabled={disabled} required defaultValue={settings.turnSeconds} />
        </div>
        <button type="submit" className="button" disabled={disabled}>Save turn time</button>
      </form>
    </section>
  );
}

/** After the first deal, keep resume, pacing, and re-deal controls near the hand. */
export function DealControls({ snapshot, send, disabled }: GameControlsProps) {
  const { game, hand } = snapshot;
  if (game.paused && hand) {
    return <div className="deal-controls">
      <button type="button" className="button primary" disabled={disabled} onClick={() => send({ type: 'resume' })}>Resume hand</button>
    </div>;
  }
  if (hand) return null;
  if (!game.running) {
    if (!game.handNo) return null;
    return <div className="deal-controls">
      <button type="button" className="button primary" disabled={disabled} onClick={() => send({ type: 'continue' })}>Keep dealing</button>
    </div>;
  }
  if (game.nextHandAt === null || game.paused || game.revealPending) return null;
  return <div className="deal-controls">
    <button type="button" className="button" disabled={disabled} onClick={() => send({ type: 'deal-now' })}>Deal now</button>
  </div>;
}

interface StackDraft { userId: string; expectedStack: number; stack: string }

/** Targeted stack correction, available between hands or while paused; queued while the seat is all-in. */
function TargetedStack({ snapshot, send, disabled, selectedPlayerId }: {
  snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean; selectedPlayerId?: string | null;
}) {
  const candidates = snapshot.seats.filter((s): s is SeatView => s !== null);
  const amounts = stackAmounts(snapshot.settings);
  const stackDraft = (player: SeatView): StackDraft => ({
    userId: player.userId, expectedStack: player.stack, stack: amounts.input(player.stack),
  });
  const [draft, setDraft] = useState(() => {
    const player = candidates.find((seat) => seat.userId === selectedPlayerId);
    return player ? stackDraft(player) : null;
  });
  const [confirmed, setConfirmed] = useState(false);
  const targetField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (selectedPlayerId) targetField.current?.focus();
  }, [selectedPlayerId]);
  const selected = draft ? candidates.find((s) => s.userId === draft.userId) ?? null : null;
  const pending = selected?.pendingAdjustment ?? null;
  const liveStack = selected?.stack ?? 0;
  const nextStack = draft ? amounts.chips(draft.stack) : NaN;
  const delta = draft ? nextStack - draft.expectedStack : 0;
  const stale = selected !== null && liveStack !== draft?.expectedStack;
  const active = !!selected?.hand && !selected.hand.folded && !selected.hand.allIn;
  const live = snapshot.hand !== null && !snapshot.game.paused;
  const max = MAX_CHIPS * snapshot.seats.length;
  const valid = !!draft?.stack && Number.isSafeInteger(nextStack) && nextStack >= (active ? 1 : 0) && nextStack <= max && delta !== 0;
  const canConfirm = !!selected && valid && !stale && !live && pending === null && !disabled;
  return (
    <section className="host-section stack-corrections" aria-label="Correct a stack">
      <h3>Correct a stack</h3>
      <p className="hint">Fix a seat's chip count between hands or while paused. No cash changes; corrections are recorded in the ledger.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!draft || !canConfirm || !confirmed) return;
        send({ type: 'adjust-stack', userId: draft.userId, expectedStack: draft.expectedStack, stack: nextStack });
        setConfirmed(false);
      }}>
        <div className="host-fields">
          <div className="host-field">
            <label htmlFor="correct-user">Correct this player</label>
            <select ref={targetField} id="correct-user" disabled={disabled || !candidates.length} value={draft?.userId ?? ''}
              onChange={(event) => {
                const player = candidates.find((seat) => seat.userId === event.currentTarget.value);
                setDraft(player ? stackDraft(player) : null);
                setConfirmed(false);
              }}>
              <option value="">Choose a player</option>
              {candidates.map((s) => <option key={s.userId} value={s.userId}>
                {s.name} · {amounts.describe(s.stack)}{s.pendingAdjustment !== null ? ' (correction pending)' : ''}
              </option>)}
            </select>
          </div>
          {selected && draft && (
            <div className="host-field">
              <label htmlFor="correct-stack">New stack ({amounts.unit})</label>
              <input id="correct-stack" type="number" inputMode={amounts.inputMode}
                min={active ? amounts.input(1) : 0} max={amounts.input(max)} step={amounts.step}
                disabled={disabled || live || pending !== null || stale}
                required value={draft.stack}
                onChange={(e) => { setDraft({ ...draft, stack: e.currentTarget.value }); setConfirmed(false); }} />
            </div>
          )}
        </div>
        {live && <p className="hint">Pause the table to change chips during this hand.</p>}
        {stale && selected && <p className="hint" role="status">
          The stack is now {amounts.describe(liveStack)}. <button type="button" className="link-button" onClick={() => {
            setDraft(stackDraft(selected));
            setConfirmed(false);
          }}>Use current stack</button>
        </p>}
        {pending !== null && <p className="hint" role="status">
          Waiting for the current hand to finish. A correction of {pending > 0 ? '+' : ''}{amounts.describe(pending)} is already queued for this seat.
        </p>}
        {selected && draft && valid && !stale && <p className="hint">
          {selected.name}: {amounts.describe(draft.expectedStack)} → {amounts.describe(nextStack)}
          {selected.hand?.allIn ? ' after this hand, in addition to any winnings.' : '.'}
        </p>}
        {selected?.hand?.allIn && pending === null && <p className="hint" role="status">
          This seat is all-in; the correction waits until the hand ends.
        </p>}
        {active && nextStack === 0 && <p className="hint" role="alert">
          A player who can still bet must keep at least one chip. Wait until the hand ends to set their stack to zero.
        </p>}
        {selected && draft && <>
          <label className="confirm-row">
            <input type="checkbox" disabled={!canConfirm} checked={canConfirm && confirmed}
              onChange={(event) => setConfirmed(event.currentTarget.checked)} /> I confirm this stack correction.
          </label>
          <button type="submit" className="button" disabled={!canConfirm || !confirmed}>Save correction</button>
        </>}
      </form>
    </section>
  );
}

function IssuanceFields({ settings, disabled, onChange, prefill = true }: {
  settings: Settings; disabled: boolean; onChange: React.ChangeEventHandler<HTMLInputElement>; prefill?: boolean;
}) {
  const id = useId();
  const stack = stackAmounts(settings);
  const cash = cashAmounts(settings);
  return (
    <>
      <div className="host-field">
        <label htmlFor={`${id}-chips`}>{settings.displayUnit === 'currency' ? 'Stack value' : 'Chips'} ({stack.unit})</label>
        <input id={`${id}-chips`} name="chips" type="number" inputMode={stack.inputMode}
          min={stack.input(1)} max={stack.input(MAX_CHIPS)} step={stack.step}
          disabled={disabled} required defaultValue={prefill ? stack.input(settings.startingChips) : undefined} onChange={onChange} />
      </div>
      <details className="issuance-cash">
        <summary>Record cash received (optional)</summary>
        <p className="hint">Only enter cash the player actually paid. A stack amount is not a payment.</p>
        <div className="host-field">
          <label htmlFor={`${id}-amount`}>Recorded cash ({cash.unit})</label>
          <input id={`${id}-amount`} name="amountMinor" type="number" inputMode={cash.inputMode}
            min={0} max={cash.input(MAX_MINOR)} step={cash.step} disabled={disabled}
            placeholder={settings.buyInMinor > 0 ? cash.input(settings.buyInMinor) : undefined} onChange={onChange}
            onInvalid={(event) => event.currentTarget.closest('details')?.setAttribute('open', '')} />
        </div>
      </details>
    </>
  );
}

interface CorrectionDraft {
  entryId: number;
  kind: 'amount' | 'void';
  amount: string;
  stack: string;
  reason: string;
}

/** Host repairs an earlier settlement record; originals stay, reasons and actor are kept. */
function Corrections({ snapshot, send, disabled, active }: {
  snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean; active: boolean;
}) {
  const { tableId, version, hand, settings } = snapshot;
  const stacks = stackAmounts(settings);
  const cash = cashAmounts(settings);
  const [draft, setDraft] = useState<CorrectionDraft | null>(null);
  const [view, setView] = useState<LedgerView | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const record = view?.entries.find((entry) => entry.id === draft?.entryId);
  const journalVersion = hand === null ? version : null;

  useEffect(() => {
    if (!active || journalVersion === null) return;
    let current = true;
    setLoading(true);
    const query = before === null ? '' : `?before=${before}`;
    api<LedgerView>(`/api/history/${tableId}${query}`).then((result) => {
      if (!current) return;
      setView(result);
      setError('');
    }).catch((reason: Error) => {
      if (current) setError(reason.message);
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [active, before, journalVersion, tableId]);

  const blocked = disabled || loading;
  const stale = record?.superseded === true || record?.correction?.voided === true;
  const revisedCash = draft?.kind === 'amount' ? cash.minor(draft.amount) : 0;
  const revisedStack = draft?.kind === 'amount' ? stacks.chips(draft.stack) : 0;
  const canSubmit = draft && record && !blocked && confirmed && !stale && draft.reason.trim().length > 0
    && Number.isSafeInteger(revisedCash) && Number.isSafeInteger(revisedStack)
    && (draft.kind === 'void' || revisedCash !== record.amountMinor || revisedStack !== (record.kind === 'cash-out' ? 0 : record.chips));

  return (
    <section className="corrections" aria-label="Correct the settlement ledger">
      <h3>Correct the settlement ledger</h3>
      <p className="hint">Repairs an earlier receipt. Corrections append; the original stays visible.</p>
      {journalVersion === null && <p className="hint" role="status">Ledger corrections open between hands.</p>}
      {error && <p className="notice" role="alert">{error} <button type="button" className="link-button" onClick={() => setError('')}>Dismiss</button></p>}
      {loading && view === null && <p className="status-line" role="status">Loading ledger…</p>}
      {view && (
        <ol className="journal correction-list">
          {view.entries.map((entry) => {
            const eligible = !entry.superseded && !entry.correction?.voided;
            return (
              <li key={entry.id} className={entry.superseded ? 'superseded' : undefined}>
                <b>{CORRECTION_LABELS[entry.kind]} · {cash.describe(entry.amountMinor)}</b>
                <span>{entry.name} · {stacks.describe(entry.chips)}{entry.correction ? ` · Corrected entry (originally #${entry.correction.entryId})${entry.correction.voided ? ' · voided' : ''}: ${entry.correction.reason}` : ''}{entry.superseded ? ' · superseded' : ''}</span>
                {eligible && (
                  <div className="button-row">
                    <button type="button" className="tool-button" disabled={blocked}
                      onClick={() => {
                        setDraft({ entryId: entry.id, kind: 'amount', amount: cash.input(entry.amountMinor),
                          stack: stacks.input(entry.kind === 'cash-out' ? 0 : entry.chips), reason: '' });
                        setConfirmed(false);
                      }}>
                      Correct this record
                    </button>
                    {entry.chipCorrectionAvailable && (
                      <button type="button" className="tool-button" disabled={blocked}
                        onClick={() => { setDraft({ entryId: entry.id, kind: 'void', amount: '', stack: '', reason: '' }); setConfirmed(false); }}>
                        Void (wrong seat)
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {view?.next != null && <button type="button" className="button" disabled={blocked} onClick={() => { setDraft(null); setBefore(view.next); }}>Older entries</button>}
      {before !== null && <button type="button" className="button" disabled={blocked} onClick={() => { setDraft(null); setBefore(null); }}>Latest entries</button>}
      {draft && record && (
        <form className="correction-form" aria-label="Confirm ledger correction" onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit) return;
          send({ type: 'correct-ledger', entryId: draft.entryId, amountMinor: revisedCash, chips: revisedStack, reason: draft.reason.trim() });
          setDraft(null);
          setConfirmed(false);
          setBefore(null);
        }}>
          <h4>{draft.kind === 'void' ? 'Void this record' : `Correct ${CORRECTION_LABELS[record.kind]}`}</h4>
          <p className="hint">Record #{record.id} · {record.name} · currently {cash.describe(record.amountMinor)} recorded cash and {stacks.describe(record.chips)} in the stack.</p>
          {stale && <p className="notice" role="alert">This receipt is no longer current. Pick the latest non-void entry.</p>}
          {draft.kind === 'void' ? (
            <p className="hint">Voids this issuance and returns its chips to zero for the wrong seat. The record stays visible.</p>
          ) : (
            <div className="host-fields cashout-fields">
              <div className="host-field">
                <label htmlFor="correction-amount">Recorded cash ({cash.summaryUnit})</label>
                <input id="correction-amount" type="number" inputMode={cash.inputMode} min={0} max={cash.input(MAX_MINOR)} step={cash.step} disabled={blocked || stale}
                  required value={draft.amount} onChange={(e) => { setDraft({ ...draft, amount: e.currentTarget.value }); setConfirmed(false); }} />
              </div>
              {record.chipCorrectionAvailable && (
                <div className="host-field">
                  <label htmlFor="correction-chips">{settings.displayUnit === 'currency' ? 'Stack value' : 'Chips'} ({stacks.unit})</label>
                  <input id="correction-chips" type="number" inputMode={stacks.inputMode}
                    min={stacks.input(1)} max={stacks.input(MAX_CHIPS)} step={stacks.step} disabled={blocked || stale}
                    required value={draft.stack} onChange={(e) => { setDraft({ ...draft, stack: e.currentTarget.value }); setConfirmed(false); }} />
                </div>
              )}
            </div>
          )}
          {record.chipCorrectionAvailable && draft.kind === 'amount' && Number.isSafeInteger(revisedStack) && (
            <p className="hint">Stack: {stacks.describe(record.chips)} → {stacks.describe(revisedStack)}.</p>
          )}
          <div className="host-field">
            <label htmlFor="correction-reason">Reason (required, shown in the ledger)</label>
            <input id="correction-reason" type="text" maxLength={MAX_CORRECTION_REASON} disabled={blocked || stale} required
              value={draft.reason} onChange={(e) => { setDraft({ ...draft, reason: e.currentTarget.value }); setConfirmed(false); }} />
          </div>
          <label className="confirm-row">
            <input type="checkbox" disabled={blocked || stale} checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)} /> I confirm this correction.
          </label>
          <div className="button-row">
            <button type="submit" className="button danger" disabled={!canSubmit}>Record correction</button>
            <button type="button" className="tool-button" onClick={() => { setDraft(null); setConfirmed(false); }}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Host-confirmed external settlement: quotes the selected player's exact stack and currency, checkbox-gated. */
function CashOut({ snapshot, send, disabled }: { snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean }) {
  const [userId, setUserId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const { settings, currencyLocked, hand } = snapshot;
  const stacks = stackAmounts(settings);
  const cash = cashAmounts(settings);
  const funded = snapshot.seats.filter((s): s is SeatView => s !== null && s.stack > 0);
  const target = funded.find((seat) => seat.userId === userId) ?? funded[0];
  const duringHand = hand !== null;
  if (!target) return <section className="host-section"><h3>Cash out</h3><p className="hint">No player has chips to cash out.</p></section>;
  const quote = `${target.userId}:${target.stack}:${settings.currency}`;
  const confirmed = confirmation === quote;
  return (
    <form className="cashout-form" aria-labelledby="cashout-title" onSubmit={(event) => {
      event.preventDefault();
      if (duringHand || !confirmed || disabled) return;
      const amountMinor = cash.minor(new FormData(event.currentTarget).get('amountMinor'));
      setConfirmation('');
      send({ type: 'cashout', userId: target.userId, amountMinor, currency: settings.currency, chips: target.stack });
    }}>
      <h3 id="cashout-title">Cash out</h3>
      <p className="hint">Cash-outs are external settlements between players. Poker Night never moves money.</p>
      <div className="host-fields cashout-fields">
        <div className="host-field">
          <label htmlFor="cashout-user">Player cashing out</label>
          <select id="cashout-user" disabled={disabled} value={target.userId} onChange={(event) => {
            setUserId(event.target.value);
            setConfirmation('');
          }}>
            {funded.map((seat) => <option key={seat.userId} value={seat.userId}>{seat.name} · {stacks.describe(seat.stack)}</option>)}
          </select>
        </div>
        <div className="host-field">
          <label htmlFor="cashout-amount">Cash-out amount ({cash.summaryUnit})</label>
          <input id="cashout-amount" name="amountMinor" type="number" inputMode={cash.inputMode} min={0} max={cash.input(MAX_MINOR)} step={cash.step}
            disabled={disabled} required defaultValue={0} onChange={() => setConfirmation('')} />
        </div>
      </div>
      <p className="hint">{target.name}: {stacks.describe(target.stack)} in play. Record the actual cash paid separately in {cash.unit}{currencyLocked ? ' (currency locked)' : ''}.</p>
      {duringHand && <p className="hint" role="status">Cash-outs open between hands.</p>}
      <label className="confirm-row">
        <input type="checkbox" required disabled={disabled || duringHand} checked={confirmed}
          onChange={(event) => setConfirmation(event.currentTarget.checked ? quote : '')} /> I confirm this external cash-out.
      </label>
      <button type="submit" className="button danger" disabled={disabled || duringHand || !confirmed}>Record cash-out</button>
    </form>
  );
}

/** Closing keeps every stack in the ledger as an outstanding balance; confirm before losing the table. */
function CloseTable({ snapshot, send, disabled }: { snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const { hand, seats, settings } = snapshot;
  const funded = seats.filter((s): s is SeatView => s !== null && s.stack > 0);
  const stacks = stackAmounts(settings);
  return (
    <div className="close-table">
      <h3>Close table</h3>
      <p className="hint">Closing ends the table now. History and any outstanding stacks stay in the ledger.</p>
      {funded.length > 0 && <p className="hint">
        Unsettled stacks stay listed as outstanding in history: {funded.map((s) => `${s.name} ${stacks.describe(s.stack)}`).join(', ')}.
      </p>}
      <label className="confirm-row">
        <input type="checkbox" disabled={disabled || hand !== null} checked={confirmed}
          onChange={(event) => setConfirmed(event.currentTarget.checked)} /> I confirm closing the table.
      </label>
      <button type="button" className="button danger" disabled={disabled || hand !== null || !confirmed}
        onClick={() => { setConfirmed(false); send({ type: 'close' }); }}>Close table</button>
    </div>
  );
}

/** Transfer the table master role with explicit confirmation; no chips move. */
function TransferHost({ snapshot, send, disabled }: { snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean }) {
  const [userId, setUserId] = useState('');
  const [confirmedUser, setConfirmedUser] = useState('');
  const candidates = snapshot.seats.filter((s): s is SeatView => s !== null && s.connected && s.userId !== snapshot.hostId);
  const target = candidates.find((s) => s.userId === userId) ?? candidates[0];
  const confirmed = !!target && confirmedUser === target.userId;
  return (
    <section className="host-section transfer-host" aria-label="Transfer table master">
      <h3>Transfer table master</h3>
      <p className="hint">Hands another seated, connected player the controls. You lose the Table master dialog immediately; the table keeps running.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!target || !confirmed || disabled) return;
        send({ type: 'transfer-host', userId: target.userId });
        setConfirmedUser('');
        setUserId('');
      }}>
        <div className="host-field">
          <label htmlFor="transfer-user">New table master</label>
          <select id="transfer-user" disabled={disabled || !candidates.length} value={target?.userId ?? ''}
            onChange={(event) => { setUserId(event.target.value); setConfirmedUser(''); }}>
            {candidates.map((s) => <option key={s.userId} value={s.userId}>{s.name} (seat {s.seat})</option>)}
          </select>
        </div>
        <label className="confirm-row">
          <input type="checkbox" disabled={disabled || !target} checked={confirmed}
            onChange={(event) => setConfirmedUser(event.currentTarget.checked ? target?.userId ?? '' : '')} /> I confirm the transfer.
        </label>
        <button type="submit" className="button danger" disabled={disabled || !target || !confirmed}>Transfer table master</button>
      </form>
    </section>
  );
}

/** Give a fresh stack to a seated player with none, recording the external amount separately. */
function GiveChips({ snapshot, send, disabled }: { snapshot: Snapshot; send: GameControlsProps['send']; disabled: boolean }) {
  const [userId, setUserId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const { settings, currencyLocked } = snapshot;
  const fundLabel = settings.displayUnit === 'currency' ? 'Fund seat' : 'Give chips';
  const candidates = snapshot.seats.filter((s): s is SeatView => s !== null && s.stack === 0 && !s.hand);
  if (!candidates.length) return <section className="host-section"><h3>{fundLabel}</h3>
    <p className="hint">No empty stack can be funded right now. An all-in player can rebuy after the hand.</p></section>;
  const target = candidates.find((s) => s.userId === userId) ?? candidates[0];
  // The quote covers every term the form submits, so changing settings or the stack invalidates a prior confirmation
  // and remounts the inputs with the current defaults instead of leaving stale amounts behind.
  const quote = `${target.userId}:${target.stack}:${settings.currency}:${settings.displayUnit}:${settings.chipValueMinor}:${settings.startingChips}:${settings.buyInMinor}`;
  const confirmed = confirmation === quote;
  return (
    <form className="give-form" aria-labelledby="give-title" key={quote} onSubmit={(event) => {
      event.preventDefault();
      if (!confirmed || disabled) return;
      const data = new FormData(event.currentTarget);
      setConfirmation('');
      send({
        type: 'buyin', userId: target.userId,
        amountMinor: cashAmounts(settings).minor(data.get('amountMinor') || '0'), currency: settings.currency,
        chips: stackAmounts(settings).chips(data.get('chips')),
      });
    }}>
      <h3 id="give-title">{fundLabel}</h3>
      <p className="hint">Choose a seated player with no chips and enter their new stack.</p>
      <div className="host-fields cashout-fields">
        <div className="host-field">
          <label htmlFor="give-user">Player</label>
          <select id="give-user" disabled={disabled} value={target.userId} onChange={(event) => {
            setUserId(event.target.value);
            setConfirmation('');
          }}>
            {candidates.map((s) => <option key={s.userId} value={s.userId}>{s.name}{s.userId === snapshot.hostId ? ' (table master)' : ''} · seat {s.seat}</option>)}
          </select>
        </div>
        <IssuanceFields settings={settings} disabled={disabled} onChange={() => setConfirmation('')} />
      </div>
      <p className="hint">Poker Night records settlements but never moves money{currencyLocked ? `; currency is locked to ${settings.currency}` : ''}.</p>
      <label className="confirm-row">
        <input type="checkbox" required disabled={disabled} checked={confirmed}
          onChange={(event) => setConfirmation(event.target.checked ? quote : '')} /> I confirm this external chip issuance.
      </label>
      <button type="submit" className="button primary" disabled={disabled || !confirmed}>{fundLabel}</button>
    </form>
  );
}

function BettingActions({ hand, options, stack, disabled, send, settings }: {
  hand: NonNullable<Snapshot['hand']>;
  options: Options;
  stack: number;
  disabled: boolean;
  send: GameControlsProps['send'];
  settings: Snapshot['settings'];
}) {
  const sizing = options.raise;
  const fixedAllIn = sizing !== null && sizing.min === sizing.max;
  const amounts = stackAmounts(settings);
  const [amount, setAmount] = useState(sizing ? amounts.input(sizing.min) : '');
  const [editing, setEditing] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const editorId = useId();
  const chips = amounts.chips(amount);
  const valid = sizing && Number.isSafeInteger(chips) && chips >= sizing.min && chips <= sizing.max;
  const sizeLabel = sizing?.kind === 'bet' ? 'Bet' : 'Raise';
  const amountLabel = (value: number) => formatAmount(value, settings);
  const close = () => {
    setEditing(false);
    setAmount(sizing ? amounts.input(sizing.min) : '');
    toggle.current?.focus();
  };
  const act = (action: Action, chips?: number) => send({
    type: 'act', handId: hand.id, turn: hand.turn, action, ...(chips === undefined ? {} : { amount: chips }),
  });
  return (
    <>
      <div className="action-row" role="group" aria-label="Betting actions">
        {options.fold && <button type="button" className="button" disabled={disabled} onClick={() => act('fold')}>Fold</button>}
        {options.check && <button type="button" className="button primary" disabled={disabled} onClick={() => act('check')}>Check</button>}
        {options.call > 0 && <button type="button" className="button primary" disabled={disabled} onClick={() => act('call')}>
          Call {amountLabel(options.call)}{options.call === stack ? ' (all-in)' : ''}
        </button>}
        {sizing && (fixedAllIn ? (
          <button type="button" className="button danger" disabled={disabled} onClick={() => act('allin')}>
            All-in{sizing.kind === 'raise' ? ' to' : ''} {amountLabel(sizing.max)}
          </button>
        ) : (
          <button ref={toggle} type="button" className="button" disabled={disabled} aria-expanded={editing}
            aria-controls={editing ? editorId : undefined} onClick={editing ? close : () => setEditing(true)}>{sizeLabel}</button>
        ))}
      </div>
      {editing && sizing && !fixedAllIn && (
        <form id={editorId} className="bet-editor" aria-label={`${sizeLabel} amount`} onSubmit={(event) => {
          event.preventDefault();
          if (!disabled && valid) act(sizing.kind, chips);
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
        }}>
          <div className="bet-field">
            <label htmlFor={`${editorId}-range`}>{sizing.kind === 'bet' ? 'Bet' : 'Raise to'} ({amountLabel(sizing.min)}–{amountLabel(sizing.max)})</label>
            <input id={`${editorId}-range`} className="bet-range" type="range" min={sizing.min} max={sizing.max} step={1} autoFocus
              value={valid ? chips : sizing.min} disabled={disabled}
              aria-valuetext={`${amountLabel(valid ? chips : sizing.min)}${settings.displayUnit === 'chips' ? ' chips' : ''}`}
              onChange={(event) => { setAmount(amounts.input(event.currentTarget.valueAsNumber)); }} />
            <input id={`${editorId}-amount`} aria-label={`${sizing.kind === 'bet' ? 'Bet' : 'Raise to'} (${amounts.unit})`}
              type="number" inputMode={amounts.inputMode} min={amounts.input(sizing.min)} max={amounts.input(sizing.max)}
              step={amounts.step} required value={amount}
              onFocus={(event) => event.currentTarget.select()} onChange={(event) => setAmount(event.target.value)} disabled={disabled} />
          </div>
          <div className="button-row">
            <button type="submit" className="button primary" disabled={disabled || !valid}>
              Confirm {sizeLabel.toLowerCase()}{valid ? ` ${sizing.kind === 'raise' ? 'to ' : ''}${amountLabel(chips)}` : ''}
            </button>
            <button type="button" className="button danger" disabled={disabled} onClick={() => act('allin')}>All-in</button>
            <button type="button" className="tool-button" onClick={close}>Cancel</button>
          </div>
        </form>
      )}
    </>
  );
}

function PlayerControls({ snapshot, send, disabled }: GameControlsProps) {
  const { hand, you, seats, settings } = snapshot;
  const me = seats[you.seat - 1];
  if (!me) return null;
  const funded = me.stack > 0;
  if (hand && !you.options && !me.away) return null;
  return (
    <section className={`player-controls${hand && you.options ? ' betting' : ''}`} aria-label={hand ? 'Your actions' : 'Your seat'}>
      {hand && you.options ? (
        <BettingActions key={`${hand.id}:${hand.turn}`} hand={hand} options={you.options} stack={me.stack} disabled={disabled} send={send} settings={settings} />
      ) : !hand && !funded ? (
        <p className="waiting-buyin">
          {you.boughtIn ? 'You are out of chips. The table master can give you chips between hands.' :
            'Waiting for the table master to fund your seat.'}
        </p>
      ) : !hand ? <p>{me.away ? 'Sitting out' : 'Ready to play'} <span aria-hidden="true">·</span> {formatAmount(me.stack, settings)}{settings.displayUnit === 'currency' ? '' : ' chips'}</p> : null}
      <div className="button-row">
        {!hand && !funded && me.userId !== snapshot.hostId &&
          <button type="button" className="button" disabled={disabled} onClick={() => send({ type: 'leave' })}>Leave</button>}
        {me.away && <button type="button" className="button" disabled={disabled} onClick={() => send({ type: 'back' })}>Back</button>}
      </div>
    </section>
  );
}

export function GameControls({ snapshot, disabled, send }: GameControlsProps) {
  const paused = snapshot.hand !== null && snapshot.game.paused;
  if (snapshot.closed) {
    return (
      <section className="player-controls" aria-labelledby="closed-title">
        <h3 id="closed-title">Table closed</h3>
        <p className="status-line">The host closed this table. No more hands can be dealt.</p>
      </section>
    );
  }
  if (paused) return null;
  return <PlayerControls snapshot={snapshot} send={send} disabled={disabled} />;
}
