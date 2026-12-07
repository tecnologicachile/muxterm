import { useCallback, useEffect, useState } from 'react';

/**
 * Tickets that came in since you last looked. osTicket numbers tickets in
 * order, so "seen" is the highest ticket id the list showed you, kept per
 * device. Checked every two minutes while the page is in view (the server
 * caches for one), and at once when it comes back into view.
 *
 * The first time there is nothing to compare with: what is there counts as
 * seen, so the badge does not open on fifty "new" tickets.
 */
const KEY = 'muxterm-tickets-seen';
const EVERY_MS = 2 * 60 * 1000;

const readSeen = () => { try { return Number(localStorage.getItem(KEY)) || 0; } catch (e) { return 0; } };
const token = () => { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } };

export default function useNewTickets(enabled) {
  const [tickets, setTickets] = useState(null);
  const [seen, setSeenState] = useState(readSeen);

  useEffect(() => {
    if (!enabled) { setTickets(null); return undefined; }
    let live = true;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      fetch('/api/tickets', { headers: { Authorization: `Bearer ${token()}` } })
        .then(r => r.json())
        .then(d => { if (live && d && d.status === 'ok' && Array.isArray(d.tickets)) setTickets(d.tickets); })
        .catch(() => {});
    };
    tick();
    const t = setInterval(tick, EVERY_MS);
    const onVis = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { live = false; clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [enabled]);

  // Another tab or the other view marked them seen.
  useEffect(() => {
    const onStorage = (e) => { if (e.key === KEY) setSeenState(readSeen()); };
    const onLocal = () => setSeenState(readSeen());
    window.addEventListener('storage', onStorage);
    window.addEventListener('muxterm-tickets-seen', onLocal);
    return () => { window.removeEventListener('storage', onStorage); window.removeEventListener('muxterm-tickets-seen', onLocal); };
  }, []);

  /** Everything up to this ticket id has been seen. */
  const markSeen = useCallback((upTo) => {
    const n = Number(upTo) || 0;
    if (n <= readSeen()) return;
    try { localStorage.setItem(KEY, String(n)); } catch (e) {}
    setSeenState(n);
    window.dispatchEvent(new Event('muxterm-tickets-seen'));
  }, []);

  const maxId = tickets && tickets.length ? Math.max(...tickets.map(t => t.id)) : 0;
  useEffect(() => { if (maxId && !readSeen()) markSeen(maxId); }, [maxId, markSeen]);

  const count = tickets && seen ? tickets.filter(t => t.id > seen).length : 0;
  return { count, seen, markSeen };
}
