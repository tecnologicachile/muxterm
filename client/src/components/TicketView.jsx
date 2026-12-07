import React, { useEffect, useState } from 'react';
import { Box } from '@mui/material';
import {
  Close as CloseIcon, Send as SendIcon, ChevronLeft as BackIcon, Refresh as RefreshIcon, TaskAlt as DoneIcon
} from '@mui/icons-material';

/**
 * One osTicket ticket to read, and modo voz's way into tickets.
 *
 * TicketDetail is shared: the Tickets panel shows it at its own size, modo voz
 * at reading size from arm's length. VoiceTickets is modo voz's screen: the
 * newest open tickets in large type, a ticket's messages, and one button that
 * has the conversation in view work on it.
 */

const token = () => { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } };

const ago = (s) => {
  const t = Date.parse(String(s).replace(' ', 'T'));
  if (!isFinite(t)) return '';
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 60) return 'ahora';
  if (sec < 3600) return `hace ${Math.round(sec / 60)} min`;
  if (sec < 86400) return `hace ${Math.round(sec / 3600)} h`;
  return `hace ${Math.round(sec / 86400)} d`;
};

/** Close a ticket in osTicket. Resolves to null when done, or the error to show. */
export async function closeTicket(dbId) {
  try {
    const r = await fetch(`/api/tickets/${dbId}/close`, { method: 'POST', headers: { Authorization: `Bearer ${token()}` } });
    const d = await r.json().catch(() => ({}));
    return !r.ok || d.status === 'error' ? (d.message || `Error ${r.status}`) : null;
  } catch (e) {
    return 'Sin conexión con el servidor';
  }
}

export function useTicket(dbId) {
  const [state, setState] = useState({ ticket: null, error: '', loading: false });
  useEffect(() => {
    if (!dbId) { setState({ ticket: null, error: '', loading: false }); return undefined; }
    let live = true;
    setState({ ticket: null, error: '', loading: true });
    fetch(`/api/tickets/${dbId}`, { headers: { Authorization: `Bearer ${token()}` } })
      .then(r => r.json().then(d => ({ r, d })))
      .then(({ r, d }) => {
        if (!live) return;
        if (!r.ok || d.status !== 'ok') setState({ ticket: null, error: d.message || `Error ${r.status}`, loading: false });
        else setState({ ticket: d.ticket, error: '', loading: false });
      })
      .catch(() => { if (live) setState({ ticket: null, error: 'Sin conexión con el servidor', loading: false }); });
    return () => { live = false; };
  }, [dbId]);
  return state;
}

/** The ticket's header and its messages, newest first. `big` for modo voz. */
export function TicketDetail({ dbId, summary, big = false }) {
  const { ticket, error, loading } = useTicket(dbId);
  const f = big ? { num: 18, subject: 24, meta: 16, who: 17, text: 21 } : { num: 12, subject: 15, meta: 11, who: 12, text: 13 };
  const t = ticket || summary || {};
  return (
    <Box>
      <Box sx={{ color: '#8ab4f8', fontSize: f.num, fontWeight: 700, fontFamily: 'monospace' }}>#{t.number}</Box>
      <Box sx={{ color: '#eee', fontSize: f.subject, fontWeight: 600, lineHeight: 1.25, mt: 0.25, wordBreak: 'break-word' }}>{t.subject}</Box>
      <Box sx={{ color: '#999', fontSize: f.meta, mt: 0.5, lineHeight: 1.35 }}>
        {t.from ? `De ${t.from}` : ''}{ticket && ticket.status ? ` · ${ticket.status}` : ''}
        <br />{t.assignee ? `Asignado a ${t.assignee}` : 'Sin asignar'}{ticket && ticket.created ? ` · creado ${ago(ticket.created)}` : ''}
      </Box>
      {loading && <Box sx={{ color: '#777', fontSize: f.meta, mt: 2 }}>Leyendo el ticket…</Box>}
      {error && <Box sx={{ color: '#ff6b6b', fontSize: f.meta, mt: 2 }}>{error}</Box>}
      {ticket && !ticket.entries.length && <Box sx={{ color: '#777', fontSize: f.meta, mt: 2 }}>El ticket no tiene mensajes.</Box>}
      {ticket && ticket.entries.map((e, i) => (
        <Box key={i} sx={{ mt: big ? 2.5 : 1.5, pt: big ? 2 : 1.25, borderTop: '1px solid #2a2a2a' }}>
          <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <Box sx={{ color: '#ddd', fontSize: f.who, fontWeight: 700 }}>{e.who}</Box>
            <Box sx={{ color: '#777', fontSize: f.meta }} title={e.at}>{ago(e.at)}{i === 0 && ticket.entries.length > 1 ? ' · el más reciente' : ''}</Box>
          </Box>
          <Box sx={{ color: '#ddd', fontSize: f.text, lineHeight: 1.45, mt: 0.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{e.text}</Box>
        </Box>
      ))}
    </Box>
  );
}

const buzz = () => { try { navigator.vibrate && navigator.vibrate(15); } catch (e) {} };

function Btn({ onClick, children, disabled, color = '#ddd', bg = '#141414', border = '#333', title, sx }) {
  return (
    <Box component="button" type="button" title={title} disabled={disabled}
      onClick={(e) => { e.stopPropagation(); buzz(); onClick(e); }}
      sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 0.75, px: 1,
        borderRadius: '14px', color, backgroundColor: bg, border: `2px solid ${border}`, fontSize: '19px', fontWeight: 600,
        fontFamily: 'inherit', cursor: 'pointer', '&:disabled': { opacity: 0.35, cursor: 'default' }, ...sx }}>
      {children}
    </Box>
  );
}

/**
 * Modo voz: tickets in large type. List → ticket → "Que Claude lo revise",
 * which types "Revisa el ticket #N" in the conversation in view. Blocked
 * while that conversation waits on an answer from you (the Enter would
 * answer it).
 */
export function VoiceTickets({ onClose, terminalId, blocked, seenBefore = 0, onSeen }) {
  const [since] = useState(seenBefore);         // newer than this came in since you last looked
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(null);       // the ticket being read
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState(null);         // { ok, text }
  const [confirmClose, setConfirmClose] = useState(false);
  const [closing, setClosing] = useState(false);

  const load = (fresh) => {
    setLoading(true);
    fetch(`/api/tickets${fresh ? '?fresh=1' : ''}`, { headers: { Authorization: `Bearer ${token()}` } })
      .then(r => r.json().then(d => ({ r, d })))
      .then(({ r, d }) => { if (!r.ok || d.status !== 'ok') setError(d.message || `Error ${r.status}`); else { setData(d); setError(''); } })
      .catch(() => setError('Sin conexión con el servidor'))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(false); }, []);

  const send = async () => {
    if (!open || sending) return;
    setSending(true); setMsg(null);
    try {
      const r = await fetch('/api/tickets/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminalId, number: open.number })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.status === 'error') setMsg({ ok: false, text: d.message || `Error ${r.status}` });
      else { setMsg({ ok: true, text: `Enviado: «Revisa el ticket #${open.number}»` }); setTimeout(onClose, 1200); }
    } catch (e) {
      setMsg({ ok: false, text: 'Sin conexión con el servidor' });
    } finally {
      setSending(false);
    }
  };

  const doClose = async () => {
    if (!open || closing) return;
    if (!confirmClose) { setConfirmClose(true); setMsg(null); return; }
    setClosing(true);
    const err = await closeTicket(open.id);
    setClosing(false); setConfirmClose(false);
    if (err) { setMsg({ ok: false, text: err }); return; }
    const n = open.number;
    setData(d => (d ? { ...d, tickets: d.tickets.filter(t => t.id !== open.id) } : d));
    setOpen(null);
    setMsg({ ok: true, text: `Ticket #${n} cerrado` });
  };

  const tickets = (data && data.tickets) || [];
  const unreadN = tickets.filter(t => t.unread).length;
  useEffect(() => { if (onSeen && tickets.length) onSeen(Math.max(...tickets.map(t => t.id))); }, [data]);
  const navH = { height: 'clamp(56px, 9vh, 72px)', '@media (orientation: landscape) and (max-height: 520px)': { height: 50 } };

  return (
    <Box onClick={(e) => e.stopPropagation()} sx={{ position: 'absolute', inset: 0, zIndex: 5, backgroundColor: '#060606', display: 'flex', flexDirection: 'column',
      p: 1.5, gap: 1.25, paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ color: '#ddd', fontSize: '20px', fontWeight: 700 }}>{open ? 'Ticket' : 'Tickets abiertos'}</Box>
          <Box sx={{ color: '#888', fontSize: '14px' }}>{open ? 'Lo más reciente primero' : data
            ? `${tickets.length}${unreadN ? ` · ${unreadN} no leído${unreadN > 1 ? 's' : ''} primero` : ''}` : ''}</Box>
        </Box>
        {!open && (
          <Box component="button" type="button" onClick={(e) => { e.stopPropagation(); buzz(); load(true); }} disabled={loading} title="Actualizar"
            sx={{ flexShrink: 0, width: 56, height: 56, borderRadius: '14px', color: '#ddd', backgroundColor: '#141414', border: '2px solid #333',
              cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', '&:disabled': { opacity: 0.4 } }}>
            <RefreshIcon sx={{ fontSize: 28 }} />
          </Box>
        )}
        <Box component="button" type="button" onClick={(e) => { e.stopPropagation(); buzz(); onClose(); }} title="Volver a los botones"
          sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.75, px: 2, height: 56, borderRadius: '14px',
            color: '#ddd', backgroundColor: '#141414', border: '2px solid #333', fontSize: '19px', fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' }}>
          <CloseIcon sx={{ fontSize: 26 }} /> Salir
        </Box>
      </Box>

      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', px: 0.5 }}>
        {open ? (
          <TicketDetail dbId={open.id} summary={open} big />
        ) : (
          <>
            {msg && msg.ok && <Box sx={{ color: '#00e676', fontSize: '19px', pb: 1.5 }}>{msg.text}</Box>}
            {error && <Box sx={{ color: '#ff6b6b', fontSize: '19px', pt: 2 }}>{error}</Box>}
            {!data && !error && <Box sx={{ color: '#888', fontSize: '20px', pt: 2 }}>Leyendo osTicket…</Box>}
            {data && !tickets.length && <Box sx={{ color: '#888', fontSize: '20px', pt: 2 }}>No hay tickets abiertos.</Box>}
            {tickets.map(t => (
              <Box key={t.id} component="button" type="button" onClick={(e) => {
                e.stopPropagation(); buzz(); setMsg(null); setConfirmClose(false); setOpen(t);
                if (t.unread) setData(d => (d ? { ...d, tickets: d.tickets.map(x => (x.id === t.id ? { ...x, unread: false } : x)) } : d));
              }}
                sx={{ display: 'block', width: '100%', textAlign: 'left', p: 1.5, mb: 1, borderRadius: '14px', backgroundColor: '#101010',
                  border: since && t.id > since ? '2px solid #8ab4f8' : '1px solid #2a2a2a', fontFamily: 'inherit', cursor: 'pointer', color: 'inherit' }}>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline' }}>
                  {t.unread && <Box title="Mensajes sin leer" sx={{ width: 12, height: 12, borderRadius: '50%', backgroundColor: '#4f8cff', flexShrink: 0, alignSelf: 'center' }} />}
                  <Box sx={{ color: '#8ab4f8', fontSize: '17px', fontWeight: 700, fontFamily: 'monospace', flexShrink: 0 }}>#{t.number}</Box>
                  {since > 0 && t.id > since && (
                    <Box sx={{ px: 0.75, borderRadius: '6px', fontSize: '13px', fontWeight: 700, color: '#000', backgroundColor: '#8ab4f8', flexShrink: 0 }}>NUEVO</Box>
                  )}
                  <Box sx={{ color: '#888', fontSize: '15px', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.from}</Box>
                  <Box sx={{ color: '#777', fontSize: '15px', flexShrink: 0 }}>{ago(t.updated)}</Box>
                </Box>
                <Box sx={{ color: t.unread ? '#fff' : '#eee', fontWeight: t.unread ? 700 : 400, fontSize: '20px', lineHeight: 1.3, mt: 0.5, overflow: 'hidden', display: '-webkit-box',
                  WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', wordBreak: 'break-word' }}>{t.subject}</Box>
                {t.status && t.status !== 'Abrir' && <Box sx={{ color: '#c9a227', fontSize: '15px', mt: 0.25 }}>{t.status}</Box>}
              </Box>
            ))}
          </>
        )}
      </Box>

      {open && (
        <>
          {(msg || blocked || confirmClose) && (
            <Box sx={{ flexShrink: 0, fontSize: '17px', color: confirmClose ? '#ff8a80' : msg && msg.ok ? '#00e676' : '#ffa726' }}>
              {confirmClose ? `¿Cerrar el ticket #${open.number}? Toca «Sí, cerrar» para confirmar.`
                : msg ? msg.text : 'Claude espera tu respuesta en esta conversación: contéstala primero.'}
            </Box>
          )}
          <Box sx={{ display: 'flex', gap: 1.25, flexShrink: 0, ...navH }}>
            <Btn onClick={() => { if (confirmClose) { setConfirmClose(false); return; } setOpen(null); setMsg(null); }}
              title={confirmClose ? 'No cerrar' : 'Volver a la lista'} sx={{ flex: confirmClose ? 1 : 0.8, flexDirection: 'column', gap: 0, fontSize: '16px' }}>
              <BackIcon sx={{ fontSize: 28 }} /> {confirmClose ? 'No' : 'Lista'}
            </Btn>
            <Btn onClick={doClose} disabled={closing || sending} color="#ff8a80" bg={confirmClose ? 'rgba(255,82,82,0.22)' : 'rgba(255,82,82,0.08)'} border={confirmClose ? '#ff5252' : '#7a2e2e'}
              title={confirmClose ? `Cerrar el ticket #${open.number} en osTicket` : 'Cerrar el ticket (pide confirmación)'} sx={{ flex: confirmClose ? 1.4 : 1, flexDirection: 'column', gap: 0, fontSize: '16px' }}>
              <DoneIcon sx={{ fontSize: 28 }} /> {closing ? 'Cerrando…' : confirmClose ? 'Sí, cerrar' : 'Cerrar'}
            </Btn>
            {!confirmClose && (
              <Btn onClick={send} disabled={sending || closing || blocked || !terminalId || (msg && msg.ok)} color="#00e676" bg="rgba(0,230,118,0.12)" border="#00aa55"
                title={`Escribir «Revisa el ticket #${open.number}» en esta conversación`} sx={{ flex: 2, flexDirection: 'column', gap: 0, fontSize: '16px', lineHeight: 1.15 }}>
                <SendIcon sx={{ fontSize: 26 }} /> {sending ? 'Enviando…' : 'Enviar a Claude'}
              </Btn>
            )}
          </Box>
        </>
      )}
    </Box>
  );
}
