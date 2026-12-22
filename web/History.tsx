import { useEffect, useMemo, useState } from 'react';
import type { ChipAdjustment, HistoryTable, LedgerView, Settings } from '../server/protocol.ts';
import { formatAmount, formatMinor } from './amounts.ts';
import { api } from './api.ts';
import { BotPost } from './BotPost.tsx';
import { HandResult } from './Table.tsx';

type Navigate = (path: string) => void;

export function HistoryIndex({ navigate }: { navigate: Navigate }) {
  const [tables, setTables] = useState<HistoryTable[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<{ tables: HistoryTable[] }>('/api/history').then(({ tables: result }) => {
      if (active) setTables(result);
    }).catch((reason: Error) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, []);
  return (
    <section className="panel" aria-labelledby="history-title">
      <h2 id="history-title">Table history</h2>
      {error ? <p role="alert">{error}</p> : !tables ? <p>Loading table history…</p> : !tables.length ? <p>No table history yet.</p> : (
        <ul className="table-list">
          {tables.map((table) => <li key={table.id}>
            <a href={`/history/${table.id}`} onClick={(event) => { event.preventDefault(); navigate(`/history/${table.id}`); }}>
              {table.hostName}’s table
            </a>
            <span>{table.closed ? 'Closed' : 'Open'}</span>
          </li>)}
        </ul>
      )}
    </section>
  );
}

export const LABELS = { 'buy-in': 'Buy-in', rebuy: 'Rebuy', 'cash-out': 'Cash-out' };

type HistoryCursor = { before: number | null; beforeHand: number | null; beforeAdjustment: number | null };
type HandDisplay = Pick<Settings, 'displayUnit' | 'currency' | 'chipValueMinor'>;


function AdjustmentRow({ row }: { row: ChipAdjustment }) {
  return (
    <li key={row.id} className={row.appliedAt === null ? 'pending-adjustment' : undefined}>
      <b>{row.delta > 0 ? `+${row.delta}` : row.delta} chips · {row.name}</b>
      <span>Corrected by {row.actorName}{row.reason && `: ${row.reason}`}</span>
      <time dateTime={new Date(row.createdAt).toISOString()}>
        {row.appliedAt === null ? 'Waiting for the current hand to finish · ' : ''}{new Date(row.createdAt).toLocaleString()}
      </time>
    </li>
  );
}

export function History({ tableId, navigate, revision, tableSettings }: {
  tableId: string; navigate?: Navigate; revision?: string; tableSettings?: HandDisplay;
}) {
  const [request, setRequest] = useState<HistoryCursor>({ before: null, beforeHand: null, beforeAdjustment: null });
  const [page, setPage] = useState<{ cursor: HistoryCursor; record: LedgerView } | null>(null);
  const [failure, setFailure] = useState<{ cursor: HistoryCursor; message: string } | null>(null);
  const error = failure?.cursor === request ? failure.message : '';
  const loading = page?.cursor !== request && !error;
  const record = page?.record;
  const currency = record?.totals[0]?.currency ?? record?.entries[0]?.currency;
  const cash = useMemo(() => currency ? (minor: number) => formatMinor(minor, currency, true) : null, [currency]);
  const [liveDisplay, setLiveDisplay] = useState<HandDisplay | null>(null);
  const handDisplay = tableSettings ?? liveDisplay ?? record?.settings;
  const handFormat = handDisplay ? (amount: number) => formatAmount(amount, handDisplay) : undefined;
  const handUnit = handDisplay?.displayUnit === 'currency' ? '' : 'chips';
  const refreshDisplay = !!navigate && !!record && !record.closed;
  const host = record?.host;
  useEffect(() => {
    if (!refreshDisplay) return;
    let active = true;
    let fetching = false;
    const refresh = async () => {
      if (document.hidden || fetching) return;
      fetching = true;
      try {
        const display = await api<{ settings: HandDisplay; host: boolean; closed: boolean }>(`/api/history/${tableId}/settings`);
        if (!active) return;
        if (display.host !== host || display.closed) {
          setPage(null);
          setLiveDisplay(null);
          setRequest({ before: null, beforeHand: null, beforeAdjustment: null });
          return;
        }
        const { settings } = display;
        setLiveDisplay((previous) => previous?.displayUnit === settings.displayUnit && previous.currency === settings.currency &&
          previous.chipValueMinor === settings.chipValueMinor ? previous : settings);
      } catch {
        // Keep the visible history while offline; refresh the display on the next visit or poll.
      } finally {
        fetching = false;
      }
    };
    const timer = window.setInterval(refresh, 3000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [tableId, refreshDisplay, host]);
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams();
    if (request.before !== null) query.set('before', String(request.before));
    if (request.beforeHand !== null) query.set('beforeHand', String(request.beforeHand));
    if (request.beforeAdjustment !== null) query.set('beforeAdjustment', String(request.beforeAdjustment));
    api<LedgerView>(`/api/history/${tableId}?${query}`).then((result) => {
      if (active) setPage({ cursor: request, record: result });
    }).catch((reason: Error) => { if (active) setFailure({ cursor: request, message: reason.message }); });
    return () => { active = false; };
  }, [tableId, request, revision]);

  const hands = record && page && (
    <section className="panel" aria-labelledby="hands-title">
      <h2 id="hands-title">Completed hands</h2>
      {record.hands.length ? record.hands.map((hand) => <details key={hand.id}>
        <summary>Hand {hand.id} · {new Date(hand.endedAt).toLocaleString()}</summary>
        <HandResult last={hand} format={handFormat} unit={handUnit} />
      </details>) : <p>No completed hands recorded.</p>}
      <div className="button-row">
        {record.nextHand !== null && <button type="button" className="button" disabled={loading}
          onClick={() => setRequest({ ...page.cursor, beforeHand: record.nextHand })}>Older hands</button>}
        {page.cursor.beforeHand !== null && <button type="button" className="button" disabled={loading}
          onClick={() => setRequest({ ...page.cursor, beforeHand: null })}>Latest hands</button>}
      </div>
    </section>
  );

  return (
    <>
      {navigate && <a className="button" href="/history" onClick={(event) => { event.preventDefault(); navigate('/history'); }}>All table history</a>}
      {error && <p className={navigate ? 'notice' : 'history-error'}><span role="alert">{error}</span>{' '}
        <button type="button" className="link-button" onClick={() => setRequest({ ...request })}>Retry</button>
      </p>}
      {loading && <p role="status">Loading ledger and hand history…</p>}
      {!navigate && hands}
      {page && record && (
        <>
          <section className="panel" aria-labelledby="ledger-title">
            <h2 id="ledger-title">Settlement ledger</h2>
            <p>{record.hostName}’s table · {record.closed ? 'Closed' : 'Open'}. {record.host ? 'All player records.' : 'Your records only.'}</p>
            <p>Cash amounts are what players reported paying outside Poker Night. The app does not transfer money or convert chips to cash.</p>
            {record.totals.length > 0 && cash ? <table className="ledger-totals">
              <caption className="visually-hidden">Recorded cash totals</caption>
              <thead><tr><th scope="col">Player</th><th scope="col">Paid in</th><th scope="col">Paid out</th><th scope="col">Net</th></tr></thead>
              <tbody>{record.totals.map((row) => <tr key={row.userId}>
                <th scope="row">{row.name}</th>
                <td>{cash(row.inMinor)}</td>
                <td>{cash(row.outMinor)}</td>
                <td>{cash(row.netMinor)}</td>
              </tr>)}</tbody>
            </table> : <p>No settlements recorded.</p>}
            {record.outstanding.length > 0 && (
              <div className="outstanding">
                <h3>Outstanding balances</h3>
                <p className="hint">Chips left on a closed table. Settle them directly between players; nothing moved here.</p>
                <ul>{record.outstanding.map((row) => <li key={row.userId}>{row.name}: {row.stack.toLocaleString()} chips</li>)}</ul>
              </div>
            )}
            {record.host && record.botPosts && record.totals.length > 0 && <BotPost tableId={tableId} type="settlement" />}
          </section>
          <section className="panel" aria-labelledby="journal-title">
            <h2 id="journal-title">Journal</h2>
            {record.entries.length ? <ol className="journal">
              {record.entries.map((row) => <li key={row.id} className={row.superseded ? 'superseded' : undefined}>
                <b>{LABELS[row.kind]} · {cash?.(row.amountMinor)}</b>
                <span>
                  {row.name} · {row.chips} chips · Recorded by {row.actorName}
                  {' · '}{row.amountMinor.toLocaleString()} {row.currency} minor units
                  {row.correction && ` · ${row.correction.voided ? 'Voided' : 'Corrected'} entry (originally #${row.correction.entryId}): ${row.correction.reason}`}
                  {row.superseded && ' · superseded'}
                </span>
                <time dateTime={new Date(row.createdAt).toISOString()}>{new Date(row.createdAt).toLocaleString()}</time>
              </li>)}
            </ol> : <p>No journal entries.</p>}
            <div className="button-row">
              {record.next !== null && <button type="button" className="button" disabled={loading}
                onClick={() => setRequest({ ...page.cursor, before: record.next })}>Older entries</button>}
              {page.cursor.before !== null && <button type="button" className="button" disabled={loading}
                onClick={() => setRequest({ ...page.cursor, before: null })}>Latest entries</button>}
            </div>
            <div className="adjustments">
              <h3>Chip adjustments</h3>
              <p className="hint">Stack corrections made during play. Corrections for an all-in stack apply after that hand.</p>
              {record.adjustments.length ? <ol className="journal adjustments-list">
                {record.adjustments.map((row) => <AdjustmentRow key={row.id} row={row} />)}
              </ol> : <p>No stack corrections recorded.</p>}
              <div className="button-row">
                {record.nextAdjustment !== null && <button type="button" className="button" disabled={loading}
                  onClick={() => setRequest({ ...page.cursor, beforeAdjustment: record.nextAdjustment })}>Older adjustments</button>}
                {page.cursor.beforeAdjustment !== null && <button type="button" className="button" disabled={loading}
                  onClick={() => setRequest({ ...page.cursor, beforeAdjustment: null })}>Latest adjustments</button>}
              </div>
            </div>
          </section>
          {navigate && hands}
        </>
      )}
    </>
  );
}
