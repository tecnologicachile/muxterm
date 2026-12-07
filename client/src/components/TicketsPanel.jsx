import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Typography, IconButton } from '@mui/material';
import { Close as CloseIcon, Refresh as RefreshIcon, Send as SendIcon, ChevronLeft as BackIcon, Article as ViewIcon, TaskAlt as DoneIcon } from '@mui/icons-material';
import { TicketDetail, closeTicket } from './TicketView';

/**
 * osTicket's open tickets, newest first, and one action: have a Claude
 * conversation work on one ("Revisa el ticket #N").
 *
 * Two steps, on purpose: a tap opens the ticket's row with where it goes
 * (the conversation in view, or any other where Claude is running) and the
 * send button. With many sessions open, a one-tap send lands in the wrong
 * one too easily.
 */

const REFRESH_MS = 60 * 1000;

const ago = (s) => {
  const t = Date.parse(String(s).replace(' ', 'T'));
  if (!isFinite(t)) return '';
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 60) return 'ahora';
  if (sec < 3600) return `hace ${Math.round(sec / 60)} min`;
  if (sec < 86400) return `hace ${Math.round(sec / 3600)} h`;
  return `hace ${Math.round(sec / 86400)} d`;
};

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const STATE_LABEL = { waiting: 'espera tu respuesta', busy: 'trabajando', idle: 'lista' };

export default function TicketsPanel({ open, onClose, getToken, targets, activeTerminalId, onGoTo, isMobile, seenBefore = 0, onSeen }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState(null);        // ticket number whose row is open
  const [dest, setDest] = useState('');              // terminalId it goes to
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [sent, setSent] = useState({});              // number -> { terminalId, at }
  const [viewing, setViewing] = useState(null);      // the ticket being read
  const [since, setSince] = useState(0);             // newer than this came in since you last looked
  const [confirmClose, setConfirmClose] = useState(null);   // ticket id asked once
  const [closing, setClosing] = useState(false);
  const [notice, setNotice] = useState('');
  const reqRef = useRef(0);

  const load = async (fresh) => {
    const n = ++reqRef.current;
    setLoading(true);
    try {
      const r = await fetch(`/api/tickets${fresh ? '?fresh=1' : ''}`, { headers: { Authorization: `Bearer ${getToken()}` } });
      const d = await r.json().catch(() => ({}));
      if (n !== reqRef.current) return;
      if (!r.ok || d.status !== 'ok') { setError(d.message || `Error ${r.status}`); return; }
      setData(d); setError('');
    } catch (e) {
      if (n === reqRef.current) setError('Sin conexión con el servidor');
    } finally {
      if (n === reqRef.current) setLoading(false);
    }
  };

  // Read while open, once a minute; nothing while closed.
  useEffect(() => {
    if (!open) return undefined;
    load(false);
    const t = setInterval(() => load(false), REFRESH_MS);
    return () => clearInterval(t);
  }, [open]);

  // Each time it opens, the destination starts as the conversation in view.
  useEffect(() => {
    if (!open) { setPicked(null); setSendError(''); setViewing(null); return; }
    setSince(seenBefore);
    const here = targets.find(t => t.terminalId === activeTerminalId);
    setDest(here ? here.terminalId : '');
  }, [open]);

  const tickets = (data && data.tickets) || [];
  const unreadCount = tickets.filter(t => t.unread).length;
  // Opening a ticket marks it read for the team (the server tells the
  // frontend); here it stops counting at once.
  const openTicket = (t) => {
    setViewing(t);
    if (t.unread) setData(d => (d ? { ...d, tickets: d.tickets.map(x => (x.id === t.id ? { ...x, unread: false } : x)) } : d));
  };
  // Shown is seen: the badge clears, the marks stay until the panel closes.
  useEffect(() => {
    if (open && onSeen && tickets.length) onSeen(Math.max(...tickets.map(t => t.id)));
  }, [open, data]);
  const shown = useMemo(() => {
    const q = fold(query.trim().replace(/^#/, ''));
    if (!q) return tickets;
    return tickets.filter(t => t.number.includes(q) || fold(t.subject).includes(q) || fold(t.from).includes(q) || fold(t.assignee).includes(q));
  }, [tickets, query]);
  // A number not in the list (older, or just in): it can still be sent.
  const typedNumber = (() => {
    const q = query.trim().replace(/^#/, '');
    return /^\d{3,12}$/.test(q) && !tickets.some(t => t.number === q) ? q : null;
  })();

  if (!open) return null;

  const destTarget = targets.find(t => t.terminalId === dest);
  const blocked = destTarget && destTarget.state === 'waiting';

  const send = async (number) => {
    if (!destTarget || sending) return;
    setSending(true); setSendError('');
    try {
      const r = await fetch('/api/tickets/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ terminalId: dest, number })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.status === 'error') { setSendError(d.message || `Error ${r.status}`); return; }
      setSent(s => ({ ...s, [number]: { terminalId: dest, at: Date.now() } }));
      setPicked(null);
    } catch (e) {
      setSendError('Sin conexión con el servidor');
    } finally {
      setSending(false);
    }
  };

  const pick = (number) => { setSendError(''); setConfirmClose(null); setPicked(p => (p === number ? null : number)); };

  // Two presses: "Cerrar ticket", then "Sí, cerrar #N".
  const doClose = async (ticket) => {
    if (closing) return;
    if (confirmClose !== ticket.id) { setConfirmClose(ticket.id); setSendError(''); return; }
    setClosing(true);
    const err = await closeTicket(ticket.id);
    setClosing(false); setConfirmClose(null);
    if (err) { setSendError(err); return; }
    setData(d => (d ? { ...d, tickets: d.tickets.filter(t => t.id !== ticket.id) } : d));
    if (viewing && viewing.id === ticket.id) setViewing(null);
    setPicked(null);
    setNotice(`Ticket #${ticket.number} cerrado`);
    setTimeout(() => setNotice(''), 8000);
  };

  const actionRow = (number, ticket, inDetail = false) => (
    <Box onClick={(e) => e.stopPropagation()} sx={{ mt: 1, p: 1, borderRadius: 1, backgroundColor: '#0b0b0b', border: '1px solid #2e2e2e', cursor: 'default' }}>
      <Typography sx={{ fontSize: 12, color: '#aaa', mb: 0.75 }}>
        Se escribe «Revisa el ticket #{number}» en:
      </Typography>
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'stretch', flexWrap: isMobile ? 'wrap' : 'nowrap' }}>
        <Box component="select" value={dest} onChange={(e) => { setDest(e.target.value); setSendError(''); }}
          sx={{ flex: 1, minWidth: 0, minHeight: 36, px: 1, fontSize: 13, color: '#eee', backgroundColor: '#161616',
            border: '1px solid #444', borderRadius: 1, fontFamily: 'inherit' }}>
          {!destTarget && <option value="">Elige una conversación…</option>}
          {targets.map(t => (
            <option key={t.terminalId} value={t.terminalId}>
              {t.name}{t.where ? ` · ${t.where}` : ''}{t.terminalId === activeTerminalId ? ' (en pantalla)' : ''} — {STATE_LABEL[t.state] || ''}
            </option>
          ))}
        </Box>
        <Box component="button" type="button" disabled={!destTarget || blocked || sending} onClick={() => send(number)}
          sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1.5, minHeight: 36, fontSize: 13, fontWeight: 600,
            color: '#00e676', backgroundColor: 'rgba(0,230,118,0.1)', border: '1px solid #00aa55', borderRadius: 1,
            cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0, '&:disabled': { opacity: 0.4, cursor: 'default' } }}>
          <SendIcon sx={{ fontSize: 16 }} /> {sending ? 'Enviando…' : 'Enviar'}
        </Box>
      </Box>
      {ticket && (
        <Box sx={{ mt: 1, display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          {!inDetail && (
            <Box component="button" type="button" onClick={() => openTicket(ticket)}
              sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, minHeight: 30, fontSize: 12, color: '#ccc',
                backgroundColor: 'transparent', border: '1px solid #3a3a3a', borderRadius: 1, cursor: 'pointer', fontFamily: 'inherit' }}>
              <ViewIcon sx={{ fontSize: 15 }} /> Ver el ticket
            </Box>
          )}
          <Box component="button" type="button" onClick={() => doClose(ticket)} disabled={closing}
            title={confirmClose === ticket.id ? 'Cerrar el ticket en osTicket' : 'Cerrar el ticket (pide confirmación)'}
            sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, minHeight: 30, fontSize: 12, fontWeight: confirmClose === ticket.id ? 700 : 400,
              color: '#ff8a80', backgroundColor: confirmClose === ticket.id ? 'rgba(255,82,82,0.18)' : 'transparent',
              border: `1px solid ${confirmClose === ticket.id ? '#ff5252' : '#5a2a2a'}`, borderRadius: 1, cursor: 'pointer', fontFamily: 'inherit',
              '&:disabled': { opacity: 0.5 } }}>
            <DoneIcon sx={{ fontSize: 15 }} /> {closing && confirmClose === ticket.id ? 'Cerrando…' : confirmClose === ticket.id ? `Sí, cerrar #${ticket.number}` : 'Cerrar ticket'}
          </Box>
          {confirmClose === ticket.id && !closing && (
            <Box component="button" type="button" onClick={() => setConfirmClose(null)}
              sx={{ px: 1, minHeight: 30, fontSize: 12, color: '#aaa', backgroundColor: 'transparent', border: '1px solid #3a3a3a',
                borderRadius: 1, cursor: 'pointer', fontFamily: 'inherit' }}>
              No
            </Box>
          )}
        </Box>
      )}
      {!targets.length && <Typography sx={{ fontSize: 12, color: '#ffa726', mt: 0.75 }}>No hay conversaciones con Claude abiertas.</Typography>}
      {blocked && <Typography sx={{ fontSize: 12, color: '#ffa726', mt: 0.75 }}>Esa conversación espera tu respuesta a una pregunta de Claude. Contéstala primero o elige otra.</Typography>}
      {sendError && <Typography sx={{ fontSize: 12, color: '#ff6b6b', mt: 0.75 }}>{sendError}</Typography>}
    </Box>
  );

  const sentNote = (number) => {
    const s = sent[number];
    if (!s) return null;
    const t = targets.find(x => x.terminalId === s.terminalId);
    return (
      <Box sx={{ mt: 0.5, fontSize: 11, color: '#00c46a', display: 'flex', gap: 1, alignItems: 'center' }}>
        Enviado a {t ? t.name : 'la conversación'}
        <Box component="span" onClick={(e) => { e.stopPropagation(); onGoTo(s.terminalId); onClose(); }}
          sx={{ color: '#8ab4f8', cursor: 'pointer', textDecoration: 'underline' }}>ir</Box>
      </Box>
    );
  };

  return (
    <Box sx={{
      position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 30,
      width: isMobile ? '100%' : 400, maxWidth: '100%',
      backgroundColor: 'rgba(16,16,16,0.98)', borderLeft: '1px solid #333',
      display: 'flex', flexDirection: 'column', boxShadow: '-8px 0 24px rgba(0,0,0,0.5)'
    }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 1, borderBottom: '1px solid #2a2a2a' }}>
        <Typography sx={{ fontSize: 13, fontWeight: 600, color: '#ddd', flex: 1 }}>
          Tickets abiertos{data ? <Box component="span" sx={{ color: '#888', fontWeight: 400 }}> · {tickets.length}</Box> : null}
          {data && unreadCount > 0 ? <Box component="span" sx={{ color: '#4f8cff', fontWeight: 400 }}> · {unreadCount} no leído{unreadCount > 1 ? 's' : ''}</Box> : null}
        </Typography>
        <IconButton size="small" onClick={() => load(true)} disabled={loading} title="Actualizar" sx={{ color: '#888' }}>
          <RefreshIcon sx={{ fontSize: 17, animation: loading ? 'mxspin 1s linear infinite' : 'none', '@keyframes mxspin': { to: { transform: 'rotate(360deg)' } } }} />
        </IconButton>
        <IconButton size="small" onClick={onClose} title="Cerrar" sx={{ color: '#888' }}><CloseIcon sx={{ fontSize: 16 }} /></IconButton>
      </Box>

      {notice && (
        <Box sx={{ px: 1.5, py: 0.75, fontSize: 12, color: '#00e676', borderBottom: '1px solid #2a2a2a', backgroundColor: 'rgba(0,230,118,0.06)' }}>{notice}</Box>
      )}
      {viewing && (
        <>
          <Box sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid #2a2a2a' }}>
            <Box component="button" type="button" onClick={() => setViewing(null)}
              sx={{ display: 'flex', alignItems: 'center', gap: 0.25, px: 0.5, minHeight: 30, fontSize: 12, color: '#ccc',
                backgroundColor: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
              <BackIcon sx={{ fontSize: 18 }} /> Volver a la lista
            </Box>
          </Box>
          <Box sx={{ flex: 1, overflowY: 'auto', px: 1.5, py: 1.25, '&::-webkit-scrollbar': { width: 10 }, '&::-webkit-scrollbar-thumb': { backgroundColor: '#333' } }}>
            <TicketDetail dbId={viewing.id} summary={viewing} />
          </Box>
          <Box sx={{ px: 1.5, pb: 1.25, borderTop: '1px solid #2a2a2a' }}>
            {actionRow(viewing.number, viewing, true)}
            {sentNote(viewing.number)}
          </Box>
        </>
      )}

      {!viewing && (<>
      <Box sx={{ px: 1.5, py: 1, borderBottom: '1px solid #2a2a2a' }}>
        <Box component="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filtrar por número, asunto o cliente"
          sx={{ width: '100%', boxSizing: 'border-box', minHeight: 34, px: 1, fontSize: 13, color: '#eee', backgroundColor: '#161616',
            border: '1px solid #3a3a3a', borderRadius: 1, outline: 'none', fontFamily: 'inherit', '&:focus': { borderColor: '#666' } }} />
      </Box>

      <Box sx={{ flex: 1, overflowY: 'auto', '&::-webkit-scrollbar': { width: 10 }, '&::-webkit-scrollbar-thumb': { backgroundColor: '#333' } }}>
        {error && <Typography sx={{ fontSize: 12, color: '#ff6b6b', px: 1.5, py: 1.5 }}>{error}</Typography>}
        {!data && !error && <Typography sx={{ fontSize: 12, color: '#666', px: 1.5, py: 3, textAlign: 'center' }}>Leyendo osTicket…</Typography>}

        {typedNumber && (
          <Box onClick={() => pick(typedNumber)} sx={{ px: 1.5, py: 1, borderBottom: '1px solid #222', cursor: 'pointer', '&:hover': { backgroundColor: 'rgba(255,255,255,0.03)' } }}>
            <Typography sx={{ fontSize: 13, color: '#ddd' }}>Enviar el ticket <b>#{typedNumber}</b></Typography>
            <Typography sx={{ fontSize: 11, color: '#777' }}>No está en la cola de abiertos; se envía igual por su número.</Typography>
            {picked === typedNumber && actionRow(typedNumber)}
            {sentNote(typedNumber)}
          </Box>
        )}

        {data && !shown.length && !typedNumber && (
          <Typography sx={{ fontSize: 12, color: '#666', px: 1.5, py: 3, textAlign: 'center' }}>
            {query ? 'Ningún ticket coincide.' : 'No hay tickets abiertos.'}
          </Typography>
        )}

        {shown.map(t => (
          <Box key={t.id} onClick={() => pick(t.number)} sx={{
            px: 1.5, py: 1, borderBottom: '1px solid #222', cursor: 'pointer',
            backgroundColor: picked === t.number ? 'rgba(255,255,255,0.04)' : 'transparent',
            '&:hover': { backgroundColor: 'rgba(255,255,255,0.03)' },
            borderLeft: since && t.id > since ? '3px solid #8ab4f8' : '3px solid transparent'
          }}>
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline' }}>
              {t.unread && <Box component="span" title="Mensajes sin leer" sx={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: '#4f8cff', flexShrink: 0, alignSelf: 'center' }} />}
              <Typography sx={{ fontSize: 12, fontWeight: 700, color: '#8ab4f8', fontFamily: 'monospace', flexShrink: 0 }}>#{t.number}</Typography>
              {since > 0 && t.id > since && <Box component="span" sx={{ px: 0.6, py: '1px', borderRadius: 1, fontSize: 10, fontWeight: 700, color: '#000', backgroundColor: '#8ab4f8', fontFamily: 'inherit', verticalAlign: 'middle' }}>NUEVO</Box>}
              <Typography sx={{ fontSize: 11, color: '#777', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t.from}
              </Typography>
              <Typography sx={{ fontSize: 11, color: '#666', flexShrink: 0 }} title={t.updated}>{ago(t.updated)}</Typography>
            </Box>
            <Typography sx={{ fontSize: 13, color: t.unread ? '#fff' : '#ddd', fontWeight: t.unread ? 700 : 400, lineHeight: 1.3, mt: 0.25, overflow: 'hidden', display: '-webkit-box',
              WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', wordBreak: 'break-word' }}>
              {t.subject}
            </Typography>
            <Typography sx={{ fontSize: 11, color: '#888', mt: 0.25 }}>
              <Box component="span" sx={{ color: t.assignee ? '#888' : '#ffa726' }}>{t.assignee ? `Asignado a ${t.assignee}` : 'Sin asignar'}</Box>
              {t.department ? ` · ${t.department}` : ''}
              {t.status && t.status !== 'Abrir' && <Box component="span" sx={{ color: '#c9a227' }}> · {t.status}</Box>}
            </Typography>
            {picked === t.number && actionRow(t.number, t)}
            {sentNote(t.number)}
          </Box>
        ))}

        {data && (
          <Typography sx={{ fontSize: 11, color: '#555', px: 1.5, py: 1.5, textAlign: 'center' }}>
            La cola de trabajo de osTicket (abiertos, en espera y en gestión), sin monitoreo, boletines ni administración:
            {' '}los no leídos primero y luego por mensaje del cliente más reciente, como en el frontend.{data.source === 'mcp' ? ' Solo los más recientes: para otro, escribe su número arriba.' : ''}
          </Typography>
        )}
      </Box>
      </>)}
    </Box>
  );
}
