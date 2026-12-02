'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  listInvoices, getInvoice, createInvoice, updateInvoice, deleteInvoice, issueInvoice,
  recordInvoicePayment, createInvoiceStripeLink, refundInvoice, createInvoiceCreditNote,
  sendInvoice, sendInvoicePaymentLink, downloadInvoicePdf, setInvoiceRemindersMuted,
  getAllContacts, getInvoiceSettings, getContactDeals, setInvoiceDeal,
  InvoiceListRow, InvoiceItem, InvoicePayment, CreditNoteSummary, Contact, ContactDeal,
} from '@/lib/api';
import { currencyDecimals, toMinor, fromMinor, formatMoney } from '@/lib/money';

const CURRENCIES = ['GBP', 'EUR', 'USD', 'DOP', 'JPY', 'BHD', 'MXN', 'COP', 'BRL', 'CAD', 'AUD'];

const STATUS_STYLE: Record<string, { bg: string; fg: string; label: string }> = {
  draft:               { bg: '#e5e7eb', fg: '#374151', label: 'Borrador' },
  issued:              { bg: '#dbeafe', fg: '#1e40af', label: 'Emitida' },
  partially_paid:      { bg: '#fef3c7', fg: '#92400e', label: 'Pago parcial' },
  paid:                { bg: '#dcfce7', fg: '#166534', label: 'Pagada' },
  partially_refunded:  { bg: '#ffedd5', fg: '#9a3412', label: 'Reembolso parcial' },
  refunded:            { bg: '#f3e8ff', fg: '#6b21a8', label: 'Reembolsada' },
  void:                { bg: '#fee2e2', fg: '#991b1b', label: 'Anulada' },
};
const REFUNDABLE_STATUSES = ['paid', 'partially_paid', 'partially_refunded'];
const CREDIT_NOTE_STATUSES = ['issued', 'partially_paid', 'paid', 'partially_refunded', 'refunded'];

interface FormLine { description: string; quantity: string; unitPrice: string; taxPct: string; }

const emptyLine = (): FormLine => ({ description: '', quantity: '1', unitPrice: '0', taxPct: '' });

export default function InvoicesPage() {
  const [rows, setRows] = useState<InvoiceListRow[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [formNumber, setFormNumber] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Filters (Etapa 3)
  const [filterStatus, setFilterStatus] = useState('');
  const [filterOverdue, setFilterOverdue] = useState(false);
  const [filterQ, setFilterQ] = useState('');

  // Form state
  const [contactId, setContactId] = useState('');
  const [formDealId, setFormDealId] = useState('');
  const [currency, setCurrency] = useState('GBP');
  const [defaultTaxPct, setDefaultTaxPct] = useState('0');
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<FormLine[]>([emptyLine()]);
  const [formPayments, setFormPayments] = useState<InvoicePayment[]>([]);

  // Payment modal (Etapa 4)
  const [payRow, setPayRow] = useState<InvoiceListRow | null>(null);
  const [payMethod, setPayMethod] = useState<'transfer' | 'cash' | 'stripe'>('transfer');
  const [payAmount, setPayAmount] = useState('');
  const [payNote, setPayNote] = useState('');
  const [paySaving, setPaySaving] = useState(false);
  const [payError, setPayError] = useState('');
  const [stripeUrl, setStripeUrl] = useState('');

  // Refund modal (Etapa 6 — admin)
  const [refundRow, setRefundRow] = useState<InvoiceListRow | null>(null);
  const [refundMethod, setRefundMethod] = useState<'stripe' | 'transfer' | 'cash'>('stripe');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundSaving, setRefundSaving] = useState(false);
  const [refundError, setRefundError] = useState('');

  // Credit-note modal (Etapa 6 — admin), with detail lines
  const [cnRow, setCnRow] = useState<InvoiceListRow | null>(null);
  const [cnReason, setCnReason] = useState('');
  const [cnLines, setCnLines] = useState<FormLine[]>([emptyLine()]);
  const [cnExisting, setCnExisting] = useState<CreditNoteSummary[]>([]);
  const [cnSaving, setCnSaving] = useState(false);
  const [cnError, setCnError] = useState('');

  function openRefund(row: InvoiceListRow) {
    setRefundRow(row);
    setRefundMethod('stripe');
    setRefundAmount(String(fromMinor(Number(row.amount_paid_minor), row.currency))); // default = neto cobrado
    setRefundReason(''); setRefundError('');
  }

  async function submitRefund() {
    if (!refundRow) return;
    setRefundSaving(true); setRefundError('');
    try {
      const amountMinor = toMinor(Number(refundAmount) || 0, refundRow.currency);
      await refundInvoice(refundRow.id, { method: refundMethod, amount_minor: amountMinor, reason: refundReason || undefined });
      setRefundRow(null);
      await refresh();
    } catch (e: any) { setRefundError(e?.message || 'No se pudo reembolsar'); }
    finally { setRefundSaving(false); }
  }

  // In-app confirm modal — native window.confirm()/alert() are blocked in the app webview,
  // so a native confirm returns false and the action silently aborts. Use our own dialog.
  const [confirmState, setConfirmState] = useState<{ message: string; confirmLabel: string; onConfirm: () => void | Promise<void> } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [toast, setToast] = useState('');

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Deep links from the contact/deal pages (Etapa 8): open an invoice, or open the
  // create form prefilled with a contact/deal. Client-only (reads window) → runs once.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const openId = sp.get('open');
    const cid = sp.get('contact_id') || '';
    const did = sp.get('deal_id') || '';
    const isNew = sp.get('new') === '1';
    if (openId) { openEdit(openId); }
    else if (isNew || cid || did) { openNew(); if (cid) setContactId(cid); if (did) setFormDealId(did); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function askConfirm(message: string, onConfirm: () => void | Promise<void>, confirmLabel = 'Confirmar') {
    setConfirmState({ message, confirmLabel, onConfirm });
  }
  async function runConfirm() {
    if (!confirmState) return;
    setConfirmBusy(true);
    try { await confirmState.onConfirm(); setConfirmState(null); }
    catch (e: any) { setConfirmState(null); setError(e?.message || 'La acción falló'); }
    finally { setConfirmBusy(false); }
  }

  // Send modal (Etapa 7)
  const [sendRow, setSendRow] = useState<InvoiceListRow | null>(null);
  const [sendChannel, setSendChannel] = useState<'email' | 'whatsapp'>('email');
  const [sendTo, setSendTo] = useState('');
  const [sendSaving, setSendSaving] = useState(false);
  const [sendError, setSendError] = useState('');
  const [sendOk, setSendOk] = useState('');
  const [pdfBusy, setPdfBusy] = useState<string | null>(null);

  function openSend(row: InvoiceListRow) {
    setSendRow(row); setSendChannel('email'); setSendTo(''); setSendError(''); setSendOk('');
  }

  async function submitSend() {
    if (!sendRow) return;
    setSendSaving(true); setSendError(''); setSendOk('');
    try {
      await sendInvoice(sendRow.id, { channel: sendChannel, to: sendTo || undefined });
      setSendOk(sendChannel === 'email' ? 'Enviada por email.' : 'Enviada por WhatsApp.');
      await refresh();
    } catch (e: any) { setSendError(e?.message || 'No se pudo enviar'); }
    finally { setSendSaving(false); }
  }

  async function downloadPdf(row: InvoiceListRow) {
    setPdfBusy(row.id);
    try { await downloadInvoicePdf(row.id, `${row.number || 'factura'}.pdf`); }
    catch (e: any) { setError(e?.message || 'No se pudo generar el PDF'); }
    finally { setPdfBusy(null); }
  }

  async function openCreditNote(row: InvoiceListRow) {
    setCnRow(row); setCnReason(''); setCnLines([emptyLine()]); setCnError(''); setCnExisting([]);
    try { const inv = await getInvoice(row.id); setCnExisting(inv.credit_notes || []); } catch { /* ignore */ }
  }

  // Mute/unmute the payment-reminder bot for a single invoice (optimistic; reverts on error).
  async function toggleMute(row: InvoiceListRow) {
    const next = !row.reminders_muted;
    setRows((prev) => prev.map((x) => (x.id === row.id ? { ...x, reminders_muted: next } : x)));
    try {
      await setInvoiceRemindersMuted(row.id, next); // keep the optimistic value on success
    } catch (e: any) {
      setRows((prev) => prev.map((x) => (x.id === row.id ? { ...x, reminders_muted: !next } : x)));
      setError(e?.message || 'No se pudo cambiar el recordatorio');
    }
  }

  // ── Link an (external) invoice to a deal ───────────────────────────────────
  async function openDealPicker(row: InvoiceListRow) {
    if (!row.contact_id) { setError('Esta factura no tiene contacto, no se puede vincular a un deal.'); return; }
    setDealPickerFor(row.id);
    setDealLoading(true);
    try { setDealOptions(await getContactDeals(row.contact_id)); }
    catch { setDealOptions([]); }
    finally { setDealLoading(false); }
  }
  async function linkDeal(invoiceId: string, deal: ContactDeal | null) {
    setDealBusy(true);
    try {
      await setInvoiceDeal(invoiceId, deal?.id ?? null);
      setRows((prev) => prev.map((x) => (x.id === invoiceId ? { ...x, deal_id: deal?.id ?? null, deal_title: deal?.title ?? null } : x)));
      setDealPickerFor(null);
    } catch (e: any) { setError(e?.message || 'No se pudo vincular el deal'); }
    finally { setDealBusy(false); }
  }
  const [dealPickerFor, setDealPickerFor] = useState<string | null>(null);
  const [dealOptions, setDealOptions]     = useState<ContactDeal[]>([]);
  const [dealLoading, setDealLoading]     = useState(false);
  const [dealBusy, setDealBusy]           = useState(false);

  function setCnLine(i: number, patch: Partial<FormLine>) {
    setCnLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  async function submitCreditNote() {
    if (!cnRow) return;
    setCnSaving(true); setCnError('');
    try {
      const items: InvoiceItem[] = cnLines
        .filter((l) => l.description.trim() || Number(l.unitPrice) > 0)
        .map((l) => ({
          description: l.description,
          quantity: Number(l.quantity) || 0,
          unit_price_minor: toMinor(Number(l.unitPrice) || 0, cnRow.currency),
          tax_rate: l.taxPct === '' ? null : Number(l.taxPct) / 100,
        }));
      if (!items.length) { setCnError('Añade al menos una línea.'); setCnSaving(false); return; }
      await createInvoiceCreditNote(cnRow.id, { reason: cnReason || undefined, items });
      setCnRow(null);
      await refresh();
    } catch (e: any) { setCnError(e?.message || 'No se pudo crear la nota de crédito'); }
    finally { setCnSaving(false); }
  }

  async function refresh() {
    setLoading(true);
    try {
      setRows(await listInvoices({ status: filterStatus || undefined, overdue: filterOverdue, q: filterQ || undefined }));
    } catch (e: any) { setError(e?.message || 'Error'); }
    finally { setLoading(false); }
  }

  useEffect(() => {
    getAllContacts().then(setContacts).catch(() => {});
    getInvoiceSettings().then((s) => {
      setCurrency((s.default_currency || 'GBP').toUpperCase());
      setDefaultTaxPct(String(Math.round((Number(s.default_tax_rate) || 0) * 10000) / 100));
    }).catch(() => {});
  }, []);

  // Re-fetch when filters change (small debounce for the text search).
  useEffect(() => {
    const t = setTimeout(() => { refresh(); }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterStatus, filterOverdue, filterQ]);

  function openNew() {
    setEditingId(null); setReadOnly(false); setFormNumber(null);
    setContactId(''); setFormDealId(''); setDueDate(''); setNotes('');
    setLines([emptyLine()]); setFormPayments([]); setError(''); setShowForm(true);
  }

  async function openEdit(id: string) {
    setError('');
    try {
      const inv = await getInvoice(id);
      setEditingId(id);
      setReadOnly(inv.financial_status !== 'draft');
      setFormNumber(inv.number || null);
      setContactId(inv.contact_id || '');
      setFormDealId(inv.deal_id || '');
      setCurrency((inv.currency || 'GBP').toUpperCase());
      setDefaultTaxPct(String(Math.round((Number(inv.default_tax_rate) || 0) * 10000) / 100));
      setDueDate(inv.due_date ? String(inv.due_date).slice(0, 10) : '');
      setNotes(inv.notes || '');
      setLines((inv.items || []).map((it: InvoiceItem) => ({
        description: it.description || '',
        quantity: String(it.quantity ?? 1),
        unitPrice: String(fromMinor(Number(it.unit_price_minor) || 0, inv.currency)),
        taxPct: it.tax_rate === null || it.tax_rate === undefined ? '' : String(Number(it.tax_rate) * 100),
      })) || [emptyLine()]);
      setFormPayments(inv.payments || []);
      setShowForm(true);
    } catch (e: any) { setError(e?.message || 'No se pudo abrir'); }
  }

  // Live preview of totals (mirrors the server calc: per-line half-up rounding on minor units).
  const preview = useMemo(() => {
    let subtotal = 0, tax = 0;
    const dft = (Number(defaultTaxPct) || 0) / 100;
    for (const l of lines) {
      const qty = Number(l.quantity) || 0;
      const unitMinor = toMinor(Number(l.unitPrice) || 0, currency);
      const sub = Math.round(qty * unitMinor + 1e-9);
      const rate = l.taxPct.trim() === '' ? dft : (Number(l.taxPct) || 0) / 100;
      const t = Math.round(sub * rate + 1e-9);
      subtotal += sub; tax += t;
    }
    return { subtotal, tax, total: subtotal + tax };
  }, [lines, currency, defaultTaxPct]);

  function setLine(i: number, patch: Partial<FormLine>) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  async function save() {
    setSaving(true); setError('');
    try {
      const items: InvoiceItem[] = lines
        .filter((l) => l.description.trim() || Number(l.unitPrice) > 0)
        .map((l, i) => ({
          description: l.description,
          quantity: Number(l.quantity) || 0,
          unit_price_minor: toMinor(Number(l.unitPrice) || 0, currency),
          tax_rate: l.taxPct.trim() === '' ? null : (Number(l.taxPct) || 0) / 100,
          sort_order: i,
        }));
      const payload = {
        contact_id: contactId || null,
        deal_id: formDealId || null,
        currency,
        default_tax_rate: (Number(defaultTaxPct) || 0) / 100,
        due_date: dueDate || null,
        notes: notes || null,
        items,
      };
      if (editingId) await updateInvoice(editingId, payload);
      else await createInvoice(payload);
      setShowForm(false);
      await refresh();
    } catch (e: any) { setError(e?.message || 'No se pudo guardar'); }
    finally { setSaving(false); }
  }

  function remove(id: string) {
    setError('');
    askConfirm('¿Eliminar este borrador?', async () => {
      await deleteInvoice(id);
      await refresh();
      setToast('Borrador eliminado.');
    }, 'Eliminar');
  }

  function issueFromList(id: string) {
    setError('');
    askConfirm('¿Emitir esta factura? Una vez emitida NO se podrá editar ni eliminar.', async () => {
      await issueInvoice(id);
      await refresh();
      setToast('Factura emitida.');
    }, 'Emitir');
  }

  function issueFromForm() {
    if (!editingId) return;
    setError('');
    askConfirm('¿Emitir esta factura? Una vez emitida NO se podrá editar ni eliminar.', async () => {
      await issueInvoice(editingId);
      setShowForm(false);
      await refresh();
      setToast('Factura emitida.');
    }, 'Emitir');
  }

  async function openPay(row: InvoiceListRow) {
    setPayRow(row); setPayMethod('transfer');
    setPayAmount(String(fromMinor(Number(row.balance_minor), row.currency))); // default = saldo pendiente
    setPayNote(''); setPayError(''); setStripeUrl('');
    // Re-show an existing pending Stripe link so it's never lost after closing the modal.
    try { const inv = await getInvoice(row.id); if (inv?.stripe_payment_link) setStripeUrl(inv.stripe_payment_link); } catch { /* ignore */ }
  }

  async function sendPayLink(channel: 'whatsapp' | 'email') {
    if (!payRow) return;
    setPayError('');
    try {
      await sendInvoicePaymentLink(payRow.id, { channel });
      setToast(channel === 'whatsapp' ? 'Link enviado por WhatsApp ✓' : 'Link enviado por email ✓');
    } catch (e: any) { setPayError(e?.message || 'No se pudo enviar el link'); }
  }

  async function submitPay() {
    if (!payRow) return;
    setPaySaving(true); setPayError('');
    try {
      const amountMinor = toMinor(Number(payAmount) || 0, payRow.currency);
      if (payMethod === 'stripe') {
        const { url } = await createInvoiceStripeLink(payRow.id, amountMinor);
        setStripeUrl(url); // el pago queda PENDIENTE hasta que el cliente pague el link
        await refresh();
      } else {
        await recordInvoicePayment(payRow.id, { method: payMethod, amount_minor: amountMinor, note: payNote || undefined });
        setPayRow(null);
        await refresh();
      }
    } catch (e: any) { setPayError(e?.message || 'No se pudo procesar'); }
    finally { setPaySaving(false); }
  }

  const contactName = (id?: string | null) => contacts.find((c) => c.id === id)?.fullName || '—';

  return (
    <div style={{ padding: '20px 24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700 }}>🧾 Facturas</h1>
        <button className="btn btn-primary" onClick={openNew}>+ Nueva factura</button>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14, alignItems: 'center' }}>
        <input className="form-input" style={{ maxWidth: 220 }} placeholder="Buscar nº o contacto…" value={filterQ} onChange={(e) => setFilterQ(e.target.value)} />
        <select className="form-input" style={{ maxWidth: 190 }} value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
          <option value="">Todos los estados</option>
          <option value="draft">Borrador</option>
          <option value="issued">Emitida</option>
          <option value="partially_paid">Pago parcial</option>
          <option value="paid">Pagada</option>
          <option value="partially_refunded">Reembolso parcial</option>
          <option value="refunded">Reembolsada</option>
          <option value="void">Anulada</option>
        </select>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={filterOverdue} onChange={(e) => setFilterOverdue(e.target.checked)} /> Solo vencidas
        </label>
      </div>

      {error && !showForm && <div style={{ color: '#dc2626', marginBottom: 12 }}>{error}</div>}

      {loading ? <div>Cargando…</div> : rows.length === 0 ? (
        <div style={{ color: 'var(--text-muted)', padding: 24, textAlign: 'center' }}>
          No hay facturas todavía. Crea tu primer borrador con <b>+ Nueva factura</b>.
        </div>
      ) : (
        <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                {['Número', 'Contacto', 'Estado', 'Envío', 'Total', 'Saldo', 'Creada', ''].map((h) => (
                  <th key={h} style={{ padding: '10px 12px', fontWeight: 700, color: 'var(--text-muted)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const st = STATUS_STYLE[r.financial_status] ?? { bg: '#e5e7eb', fg: '#374151', label: r.financial_status };
                const isDraft = r.financial_status === 'draft';
                const isExternal = !!r.external_id; // mirror pushed from an external system (e.g. tscouriers) → read-only in the CRM
                return (
                  <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                    <td style={{ padding: '10px 12px', fontWeight: 600 }}>{r.number || 'Borrador'}</td>
                    <td style={{ padding: '10px 12px' }}>{r.contact_name || contactName(r.contact_id)}</td>
                    <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
                      <span style={{ background: st.bg, color: st.fg, padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700 }}>{st.label}</span>
                      {r.overdue && <span style={{ marginLeft: 6, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700 }}>⚠ Vencida</span>}
                      {isExternal && <span title={`Factura externa (${r.source || 'externa'}) · solo lectura en el CRM`} style={{ marginLeft: 6, background: '#e0e7ff', color: '#3730a3', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700 }}>🔗 Externa</span>}
                    </td>
                    <td style={{ padding: '10px 12px', fontSize: 12 }}>
                      {r.delivery_status === 'sent'
                        ? <span style={{ color: '#16a34a' }}>📤 Enviada</span>
                        : <span style={{ color: 'var(--text-muted)' }}>— No enviada</span>}
                    </td>
                    <td style={{ padding: '10px 12px' }}>{formatMoney(Number(r.total_minor), r.currency)}</td>
                    <td style={{ padding: '10px 12px' }}>{formatMoney(Number(r.balance_minor), r.currency)}</td>
                    <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>{r.created_at ? new Date(r.created_at).toLocaleDateString() : ''}</td>
                    <td style={{ padding: '10px 12px', whiteSpace: 'nowrap', textAlign: 'right' }}>
                      {isExternal ? (
                        <>
                          {['issued', 'partially_paid'].includes(r.financial_status) && (
                            <button
                              className="btn btn-secondary"
                              style={{ marginRight: 6, minWidth: 116, textAlign: 'center', ...(r.reminders_muted ? { background: '#fee2e2', borderColor: '#dc2626', color: '#991b1b', fontWeight: 700 } : {}) }}
                              title={r.reminders_muted ? 'Recordatorios silenciados — clic para reactivar' : 'Silenciar recordatorios de esta factura'}
                              onClick={() => toggleMute(r)}
                            >{r.reminders_muted ? '🔕 Silenciada' : '🔔 Recordar'}</button>
                          )}
                          <button
                            className="btn btn-secondary"
                            style={{ marginRight: 6, ...(r.deal_id ? { background: '#eef2ff', borderColor: '#c7d2fe', color: '#3730a3' } : {}) }}
                            title={r.deal_id ? `Vinculada al deal: ${r.deal_title || ''} — clic para cambiar` : 'Vincular esta factura a un deal'}
                            onClick={() => openDealPicker(r)}
                          >{r.deal_id ? `🔗 ${r.deal_title || 'Deal'}` : '➕ Deal'}</button>
                          {r.external_url ? (
                            <a className="btn btn-secondary" href={r.external_url} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none' }}>Ver PDF ↗</a>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>Solo lectura</span>
                          )}
                        </>
                      ) : isDraft ? (
                        <>
                          <button className="btn btn-secondary" style={{ marginRight: 6 }} onClick={() => openEdit(r.id)}>Editar</button>
                          <button className="btn btn-primary" style={{ marginRight: 6 }} onClick={() => issueFromList(r.id)}>Emitir</button>
                          <button className="btn btn-secondary" style={{ color: '#dc2626' }} onClick={() => remove(r.id)}>Eliminar</button>
                        </>
                      ) : (
                        <>
                          {['issued', 'partially_paid'].includes(r.financial_status) && (
                            <button className="btn btn-primary" style={{ marginRight: 6 }} onClick={() => openPay(r)}>Pago</button>
                          )}
                          {['issued', 'partially_paid'].includes(r.financial_status) && (
                            <button
                              className="btn btn-secondary"
                              style={{ marginRight: 6, minWidth: 116, textAlign: 'center', ...(r.reminders_muted ? { background: '#fee2e2', borderColor: '#dc2626', color: '#991b1b', fontWeight: 700 } : {}) }}
                              title={r.reminders_muted ? 'Recordatorios silenciados — clic para reactivar' : 'Silenciar recordatorios de esta factura'}
                              onClick={() => toggleMute(r)}
                            >{r.reminders_muted ? '🔕 Silenciada' : '🔔 Recordar'}</button>
                          )}
                          {REFUNDABLE_STATUSES.includes(r.financial_status) && Number(r.amount_paid_minor) > 0 && (
                            <button className="btn btn-secondary" style={{ marginRight: 6 }} onClick={() => openRefund(r)}>Reembolsar</button>
                          )}
                          {CREDIT_NOTE_STATUSES.includes(r.financial_status) && (
                            <button className="btn btn-secondary" style={{ marginRight: 6 }} onClick={() => openCreditNote(r)}>Nota crédito</button>
                          )}
                          <button className="btn btn-secondary" style={{ marginRight: 6 }} disabled={pdfBusy === r.id} onClick={() => downloadPdf(r)}>{pdfBusy === r.id ? 'PDF…' : 'PDF'}</button>
                          <button className="btn btn-secondary" style={{ marginRight: 6 }} onClick={() => openSend(r)}>Enviar</button>
                          <button className="btn btn-secondary" onClick={() => openEdit(r.id)}>Ver</button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {dealPickerFor && (() => {
        const dealRow = rows.find((x) => x.id === dealPickerFor);
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 60, overflowY: 'auto' }}
               onClick={(e) => { if (e.target === e.currentTarget) setDealPickerFor(null); }}>
            <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(460px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <h2 style={{ fontSize: 17, fontWeight: 700 }}>Vincular a deal</h2>
                <button className="btn btn-secondary" onClick={() => setDealPickerFor(null)}>✕</button>
              </div>
              <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
                Contacto: <b>{dealRow?.contact_name || '—'}</b>. Elige el deal al que pertenece esta factura.
              </p>
              {dealLoading ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20 }}>Cargando deals…</div>
              ) : dealOptions.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>
                  Este contacto no tiene deals. Crea el deal primero y vuelve a vincular.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '50vh', overflowY: 'auto' }}>
                  {dealOptions.map((d) => {
                    const sel = dealRow?.deal_id === d.id;
                    return (
                      <button key={d.id} className="btn btn-secondary" disabled={dealBusy}
                        style={{ textAlign: 'left', justifyContent: 'flex-start', ...(sel ? { background: '#eef2ff', borderColor: '#c7d2fe', color: '#3730a3', fontWeight: 700 } : {}) }}
                        onClick={() => linkDeal(dealPickerFor, d)}>
                        {sel ? '🔗 ' : ''}{d.title}
                        <span style={{ color: 'var(--text-muted)', fontWeight: 400, marginLeft: 6, fontSize: 12 }}>
                          {d.stage_name ? `· ${d.stage_name}` : ''} {d.status ? `· ${d.status}` : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {dealRow?.deal_id && (
                <button className="btn btn-secondary" disabled={dealBusy} style={{ marginTop: 12, color: '#dc2626' }}
                  onClick={() => linkDeal(dealPickerFor, null)}>Desvincular del deal</button>
              )}
            </div>
          </div>
        );
      })()}

      {showForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 50, overflowY: 'auto' }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(820px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <h2 style={{ fontSize: 18, fontWeight: 700 }}>
                {!editingId ? 'Nueva factura (borrador)' : readOnly ? `Factura ${formNumber || ''} (emitida)` : 'Editar borrador'}
              </h2>
              <button className="btn btn-secondary" onClick={() => setShowForm(false)}>✕</button>
            </div>

            <fieldset disabled={readOnly} style={{ border: 'none', padding: 0, margin: 0 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 14 }}>
              <div className="form-group" style={{ gridColumn: '1 / 3', margin: 0 }}>
                <label className="form-label" style={{ fontSize: 12 }}>Contacto</label>
                <ContactPicker contacts={contacts} value={contactId} onChange={setContactId} />
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={{ fontSize: 12 }}>Moneda</label>
                <select className="form-input" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={{ fontSize: 12 }}>Impuesto def. (%)</label>
                <input className="form-input" type="number" step="0.01" value={defaultTaxPct} onChange={(e) => setDefaultTaxPct(e.target.value)} />
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={{ fontSize: 12 }}>Vencimiento</label>
                <input className="form-input" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
              </div>
              <div className="form-group" style={{ gridColumn: '2 / 5', margin: 0 }}>
                <label className="form-label" style={{ fontSize: 12 }}>Notas</label>
                <input className="form-input" value={notes} onChange={(e) => setNotes(e.target.value)} />
              </div>
            </div>

            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', margin: '6px 0' }}>LÍNEAS</div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, marginBottom: 8 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 11 }}>
                  <th style={{ padding: 4 }}>Descripción</th>
                  <th style={{ padding: 4, width: 70 }}>Cant.</th>
                  <th style={{ padding: 4, width: 110 }}>Precio</th>
                  <th style={{ padding: 4, width: 90 }}>Imp. %</th>
                  <th style={{ padding: 4, width: 30 }}></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td style={{ padding: 2 }}><input className="form-input" value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} /></td>
                    <td style={{ padding: 2 }}><input className="form-input" type="number" step="0.01" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} /></td>
                    <td style={{ padding: 2 }}><input className="form-input" type="number" step="0.01" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></td>
                    <td style={{ padding: 2 }}><input className="form-input" type="number" step="0.01" placeholder="def." value={l.taxPct} onChange={(e) => setLine(i, { taxPct: e.target.value })} /></td>
                    <td style={{ padding: 2, textAlign: 'center' }}>
                      <button className="btn btn-secondary" style={{ padding: '2px 8px' }} onClick={() => setLines((ls) => ls.filter((_, idx) => idx !== i))} disabled={lines.length === 1}>✕</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button className="btn btn-secondary" onClick={() => setLines((ls) => [...ls, emptyLine()])}>+ Añadir línea</button>

            <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 24, fontSize: 14 }}>
              <div style={{ textAlign: 'right' }}>
                <div style={{ color: 'var(--text-muted)' }}>Subtotal</div>
                <div style={{ color: 'var(--text-muted)' }}>Impuesto</div>
                <div style={{ fontWeight: 700, fontSize: 16, marginTop: 2 }}>Total</div>
              </div>
              <div style={{ textAlign: 'right', minWidth: 140 }}>
                <div>{formatMoney(preview.subtotal, currency)}</div>
                <div>{formatMoney(preview.tax, currency)}</div>
                <div style={{ fontWeight: 700, fontSize: 16, marginTop: 2 }}>{formatMoney(preview.total, currency)}</div>
              </div>
            </div>

            {readOnly && formPayments.length > 0 && (
              <div style={{ marginTop: 18 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>PAGOS</div>
                {formPayments.map((p) => (
                  <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                    <span>{p.direction === 'refund' ? '↩ Reembolso' : '✓'} {p.method === 'cash' ? 'Efectivo' : p.method === 'transfer' ? 'Transferencia' : p.method}{p.note ? ` · ${p.note}` : ''}</span>
                    <span>{new Date(p.received_at).toLocaleDateString()} · {formatMoney(Number(p.amount_minor), p.currency)}</span>
                  </div>
                ))}
              </div>
            )}

            </fieldset>

            {error && <div style={{ color: '#dc2626', marginTop: 10 }}>{error}</div>}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
              <button className="btn btn-secondary" onClick={() => setShowForm(false)}>{readOnly ? 'Cerrar' : 'Cancelar'}</button>
              {!readOnly && (
                <button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? 'Guardando…' : 'Guardar borrador'}</button>
              )}
              {!readOnly && editingId && (
                <button className="btn btn-primary" style={{ background: '#2563eb' }} disabled={saving} onClick={issueFromForm}>Emitir</button>
              )}
            </div>
          </div>
        </div>
      )}

      {payRow && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 60 }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(420px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>Registrar pago</h2>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 14 }}>
              {payRow.number || 'Factura'} · Saldo pendiente: <b>{formatMoney(Number(payRow.balance_minor), payRow.currency)}</b>
            </div>
            {stripeUrl ? (
              <div style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 13, color: '#166534', marginBottom: 6 }}>✓ Link de pago activo. El pago se registra solo al pagarse. No se pierde: puedes volver a copiarlo o enviarlo.</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input className="form-input" readOnly value={stripeUrl} onFocus={(e) => e.currentTarget.select()} />
                  <button className="btn btn-secondary" onClick={() => { navigator.clipboard?.writeText(stripeUrl); setToast('Link copiado ✓'); }}>Copiar</button>
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button className="btn btn-secondary" style={{ fontSize: 12 }} onClick={() => sendPayLink('whatsapp')}>📲 Enviar por WhatsApp</button>
                  <button className="btn btn-secondary" style={{ fontSize: 12 }} onClick={() => sendPayLink('email')}>✉️ Enviar por email</button>
                </div>
              </div>
            ) : (
              <>
                <div className="form-group" style={{ margin: '0 0 10px' }}>
                  <label className="form-label" style={{ fontSize: 12 }}>Método</label>
                  <select className="form-input" value={payMethod} onChange={(e) => setPayMethod(e.target.value as 'transfer' | 'cash' | 'stripe')}>
                    <option value="transfer">Transferencia</option>
                    <option value="cash">Efectivo</option>
                    <option value="stripe">Stripe (link de pago)</option>
                  </select>
                </div>
                <div className="form-group" style={{ margin: '0 0 10px' }}>
                  <label className="form-label" style={{ fontSize: 12 }}>Monto ({payRow.currency})</label>
                  <input className="form-input" type="number" step="0.01" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
                </div>
                {payMethod !== 'stripe' && (
                  <div className="form-group" style={{ margin: '0 0 10px' }}>
                    <label className="form-label" style={{ fontSize: 12 }}>Nota (opcional)</label>
                    <input className="form-input" value={payNote} onChange={(e) => setPayNote(e.target.value)} />
                  </div>
                )}
              </>
            )}
            {payError && <div style={{ color: '#dc2626', fontSize: 13, marginBottom: 8 }}>{payError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 12 }}>
              <button className="btn btn-secondary" onClick={() => setPayRow(null)}>{stripeUrl ? 'Cerrar' : 'Cancelar'}</button>
              {!stripeUrl && (
                <button className="btn btn-primary" disabled={paySaving} onClick={submitPay}>
                  {paySaving ? 'Procesando…' : payMethod === 'stripe' ? 'Generar link de pago' : 'Registrar pago'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Refund modal (Etapa 6 — admin) */}
      {refundRow && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 60, overflowY: 'auto' }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(460px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>Reembolsar</h2>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 14 }}>
              {refundRow.number || 'Factura'} · Reembolsable: <b>{formatMoney(Number(refundRow.amount_paid_minor), refundRow.currency)}</b>
            </div>
            <div style={{ display: 'grid', gap: 10 }}>
              <div>
                <label className="form-label" style={{ fontSize: 12 }}>Método</label>
                <select className="form-input" value={refundMethod} onChange={(e) => setRefundMethod(e.target.value as any)}>
                  <option value="stripe">Stripe (devuelve al cliente)</option>
                  <option value="transfer">Transferencia (registrar)</option>
                  <option value="cash">Efectivo (registrar)</option>
                </select>
              </div>
              <div>
                <label className="form-label" style={{ fontSize: 12 }}>Monto ({refundRow.currency})</label>
                <input className="form-input" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} />
              </div>
              <div>
                <label className="form-label" style={{ fontSize: 12 }}>Motivo (opcional)</label>
                <input className="form-input" value={refundReason} onChange={(e) => setRefundReason(e.target.value)} />
              </div>
            </div>
            {refundError && <div style={{ color: '#dc2626', fontSize: 13, marginTop: 8 }}>{refundError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 14 }}>
              <button className="btn btn-secondary" onClick={() => setRefundRow(null)}>Cancelar</button>
              <button className="btn btn-primary" disabled={refundSaving} onClick={submitRefund}>
                {refundSaving ? 'Procesando…' : 'Reembolsar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Credit-note modal (Etapa 6 — admin, with detail lines) */}
      {cnRow && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 60, overflowY: 'auto' }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(680px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700 }}>Nota de crédito</h2>
              <button className="btn btn-secondary" onClick={() => setCnRow(null)}>✕</button>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
              Contra {cnRow.number || 'la factura'} · Total factura: <b>{formatMoney(Number(cnRow.total_minor), cnRow.currency)}</b>
            </div>
            {cnExisting.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
                Notas de crédito previas: {cnExisting.map((c) => `${c.number} (${formatMoney(Number(c.total_minor), c.currency)})`).join(', ')}
              </div>
            )}
            <div style={{ display: 'grid', gap: 8, marginBottom: 10 }}>
              {cnLines.map((l, i) => (
                <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 70px 110px 80px 28px', gap: 6, alignItems: 'center' }}>
                  <input className="form-input" placeholder="Concepto" value={l.description} onChange={(e) => setCnLine(i, { description: e.target.value })} />
                  <input className="form-input" placeholder="Cant." value={l.quantity} onChange={(e) => setCnLine(i, { quantity: e.target.value })} />
                  <input className="form-input" placeholder={`Precio (${cnRow.currency})`} value={l.unitPrice} onChange={(e) => setCnLine(i, { unitPrice: e.target.value })} />
                  <input className="form-input" placeholder="IVA %" value={l.taxPct} onChange={(e) => setCnLine(i, { taxPct: e.target.value })} />
                  <button className="btn btn-secondary" style={{ color: '#dc2626', padding: '4px 8px' }} onClick={() => setCnLines((ls) => ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls)}>×</button>
                </div>
              ))}
              <button className="btn btn-secondary" style={{ justifySelf: 'start' }} onClick={() => setCnLines((ls) => [...ls, emptyLine()])}>+ Añadir línea</button>
            </div>
            <div>
              <label className="form-label" style={{ fontSize: 12 }}>Motivo (opcional)</label>
              <input className="form-input" value={cnReason} onChange={(e) => setCnReason(e.target.value)} />
            </div>
            {cnError && <div style={{ color: '#dc2626', fontSize: 13, marginTop: 8 }}>{cnError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 14 }}>
              <button className="btn btn-secondary" onClick={() => setCnRow(null)}>Cancelar</button>
              <button className="btn btn-primary" disabled={cnSaving} onClick={submitCreditNote}>
                {cnSaving ? 'Creando…' : 'Emitir nota de crédito'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Send modal (Etapa 7) */}
      {sendRow && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: 24, zIndex: 60, overflowY: 'auto' }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 20, width: 'min(440px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>Enviar {sendRow.number || 'factura'}</h2>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 14 }}>Se adjunta el PDF (email) o se envía a su conversación de WhatsApp.</div>
            <div style={{ display: 'grid', gap: 10 }}>
              <div>
                <label className="form-label" style={{ fontSize: 12 }}>Canal</label>
                <select className="form-input" value={sendChannel} onChange={(e) => setSendChannel(e.target.value as any)}>
                  <option value="email">Email (PDF adjunto)</option>
                  <option value="whatsapp">WhatsApp</option>
                </select>
              </div>
              {sendChannel === 'email' && (
                <div>
                  <label className="form-label" style={{ fontSize: 12 }}>Email (opcional si el contacto ya tiene)</label>
                  <input className="form-input" placeholder="cliente@correo.com" value={sendTo} onChange={(e) => setSendTo(e.target.value)} />
                </div>
              )}
            </div>
            {sendError && <div style={{ color: '#dc2626', fontSize: 13, marginTop: 8 }}>{sendError}</div>}
            {sendOk && <div style={{ color: '#16a34a', fontSize: 13, marginTop: 8 }}>{sendOk}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 14 }}>
              <button className="btn btn-secondary" onClick={() => setSendRow(null)}>{sendOk ? 'Cerrar' : 'Cancelar'}</button>
              {!sendOk && (
                <button className="btn btn-primary" disabled={sendSaving} onClick={submitSend}>
                  {sendSaving ? 'Enviando…' : 'Enviar'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* In-app confirm dialog (native confirm() is blocked in the app webview) */}
      {confirmState && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', justifyContent: 'center', alignItems: 'center', padding: 24, zIndex: 70 }}>
          <div style={{ background: 'var(--bg, #fff)', borderRadius: 10, padding: 22, width: 'min(420px, 100%)', boxShadow: '0 10px 40px rgba(0,0,0,.2)' }}>
            <div style={{ fontSize: 14, marginBottom: 18 }}>{confirmState.message}</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button className="btn btn-secondary" disabled={confirmBusy} onClick={() => setConfirmState(null)}>Cancelar</button>
              <button className="btn btn-primary" disabled={confirmBusy} onClick={runConfirm}>
                {confirmBusy ? 'Procesando…' : confirmState.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Success toast */}
      {toast && (
        <div style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: '#166534', color: '#fff', padding: '10px 18px', borderRadius: 8, fontSize: 14, zIndex: 80, boxShadow: '0 6px 24px rgba(0,0,0,.25)' }}>
          {toast}
        </div>
      )}
    </div>
  );
}

/** Searchable contact picker: type a name/email/phone to filter. Filters the
 *  already-loaded contacts client-side, so it's instant even with many contacts. */
function ContactPicker({ contacts, value, onChange }: {
  contacts: Contact[]; value: string; onChange: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const label = (c: Contact) => c.fullName || c.email || c.phone || '(sin nombre)';
  const selected = contacts.find((c) => c.id === value) || null;
  const q = query.trim().toLowerCase();
  const filtered = (q
    ? contacts.filter((c) => `${c.fullName || ''} ${c.email || ''} ${c.phone || ''}`.toLowerCase().includes(q))
    : contacts
  ).slice(0, 50);

  const opt: React.CSSProperties = { padding: '8px 12px', cursor: 'pointer', fontSize: 14, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };

  return (
    <div style={{ position: 'relative' }}>
      <input
        className="form-input"
        value={open ? query : (selected ? label(selected) : '')}
        placeholder="Buscar contacto por nombre…"
        onFocus={() => { setOpen(true); setQuery(''); }}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
      />
      {open && (
        <div style={{ position: 'absolute', zIndex: 30, top: '100%', left: 0, right: 0, marginTop: 2, maxHeight: 260, overflowY: 'auto', background: 'var(--bg-card, #fff)', border: '1px solid var(--border, #e5e7eb)', borderRadius: 8, boxShadow: '0 10px 28px rgba(0,0,0,.14)' }}>
          <div onMouseDown={() => { onChange(''); setOpen(false); }} style={{ ...opt, color: 'var(--text-muted)' }}>— Sin contacto —</div>
          {filtered.map((c) => (
            <div key={c.id} onMouseDown={() => { onChange(c.id); setOpen(false); }} style={opt}>{label(c)}</div>
          ))}
          {filtered.length === 0 && <div style={{ padding: '8px 12px', color: 'var(--text-muted)', fontSize: 13 }}>Sin resultados</div>}
        </div>
      )}
    </div>
  );
}
