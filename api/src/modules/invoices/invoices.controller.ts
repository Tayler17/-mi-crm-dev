import {
  Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Put, Query, Request, Res, UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { TenantId } from '../../common/decorators/tenant.decorator';
import { InvoicesService } from './invoices.service';
import { InvoiceReminderService } from './invoice-reminder.service';

@Controller('invoices')
@UseGuards(JwtAuthGuard)
export class InvoicesController {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly reminders: InvoiceReminderService,
  ) {}

  // ── Issuer settings (Ajustes → Facturación) ────────────────────────────────
  // NOTE: declared BEFORE the ':id' routes so /invoices/settings is not captured by :id.
  @Get('settings')
  getSettings(@TenantId() tenantId: string) {
    return this.invoices.getSettings(tenantId);
  }

  @Put('settings')
  @UseGuards(RolesGuard)
  @Roles('admin')
  updateSettings(@TenantId() tenantId: string, @Body() dto: Record<string, any>) {
    return this.invoices.updateSettings(tenantId, dto);
  }

  // Manually run the payment-reminder bot for THIS tenant now (testing / on-demand).
  // Still respects reminders_enabled, the per-(invoice,rule) log and paid/void filters.
  @Post('reminders/run')
  @UseGuards(RolesGuard)
  @Roles('admin')
  runReminders(@TenantId() tenantId: string) {
    return this.reminders.runDailyCheck(tenantId);
  }

  // Read-only: how many invoices WOULD get a reminder today (sends nothing).
  @Get('reminders/preview')
  @UseGuards(RolesGuard)
  @Roles('admin')
  previewReminders(@TenantId() tenantId: string) {
    return this.reminders.previewForTenant(tenantId);
  }

  // ── Draft invoices CRUD (view/create/edit/delete = agent+) ──────────────────
  @Post()
  createDraft(@TenantId() tenantId: string, @Request() req: any, @Body() dto: any) {
    return this.invoices.createDraft(tenantId, req.user?.id ?? null, dto);
  }

  @Get()
  list(
    @TenantId() tenantId: string,
    @Query('status') status?: string,
    @Query('overdue') overdue?: string,
    @Query('q') q?: string,
    @Query('contact_id') contactId?: string,
    @Query('deal_id') dealId?: string,
  ) {
    return this.invoices.list(tenantId, {
      status: status || undefined,
      overdue: overdue === 'true' || overdue === '1',
      q: q || undefined,
      contactId: contactId || undefined,
      dealId: dealId || undefined,
    });
  }

  @Get(':id')
  async getOne(@TenantId() tenantId: string, @Param('id') id: string) {
    await this.invoices.reconcileInvoiceStripe(tenantId, id).catch(() => {}); // poll fallback
    const inv = await this.invoices.getOne(tenantId, id);
    if (!inv) throw new NotFoundException('Factura no encontrada');
    return inv;
  }

  @Patch(':id')
  updateDraft(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: any) {
    return this.invoices.updateDraft(tenantId, id, dto);
  }

  /** Mute/unmute the payment-reminder bot for a single invoice (works on any status). */
  @Patch(':id/reminders')
  setRemindersMuted(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: { muted?: boolean }) {
    return this.invoices.setRemindersMuted(tenantId, id, !!dto?.muted);
  }

  /** Link/unlink this invoice to a deal (e.g. tie a tscouriers external invoice to its CRM deal). */
  @Patch(':id/deal')
  setInvoiceDeal(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: { deal_id?: string | null }) {
    return this.invoices.setInvoiceDeal(tenantId, id, dto?.deal_id ?? null);
  }

  @Delete(':id')
  deleteDraft(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.invoices.deleteDraft(tenantId, id);
  }

  /** Emitir: asigna número sin huecos, congela los datos y vuelve la factura inmutable. */
  @Post(':id/issue')
  issue(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.invoices.issueInvoice(tenantId, id);
  }

  /** Registrar un pago manual (transferencia/efectivo). Parciales sí, sobrepago no. */
  @Post(':id/payments')
  recordPayment(@TenantId() tenantId: string, @Param('id') id: string, @Request() req: any, @Body() dto: any) {
    return this.invoices.recordPayment(tenantId, id, req.user?.id ?? null, dto);
  }

  /** Generar un link de pago Stripe (Connect) por el saldo o un monto parcial. */
  @Post(':id/stripe-link')
  stripeLink(@TenantId() tenantId: string, @Param('id') id: string, @Request() req: any, @Body() dto: any) {
    const amountMinor = dto?.amount_minor != null ? Number(dto.amount_minor) : undefined;
    return this.invoices.createStripeLink(tenantId, id, req.user?.id ?? null, amountMinor);
  }

  // ── Reembolsos y notas de crédito (Etapa 6) — SOLO admin ────────────────────
  /** Reembolsar una factura (Stripe o manual), total o parcial. Nunca más de lo cobrado. */
  @Post(':id/refunds')
  @UseGuards(RolesGuard)
  @Roles('admin')
  refund(@TenantId() tenantId: string, @Param('id') id: string, @Request() req: any, @Body() dto: any) {
    return this.invoices.refundInvoice(tenantId, id, req.user?.id ?? null, dto);
  }

  /** Emitir una nota de crédito (con líneas de detalle) contra una factura emitida. */
  @Post(':id/credit-notes')
  @UseGuards(RolesGuard)
  @Roles('admin')
  createCreditNote(@TenantId() tenantId: string, @Param('id') id: string, @Request() req: any, @Body() dto: any) {
    return this.invoices.createCreditNote(tenantId, req.user?.id ?? null, id, dto);
  }

  /** Listar las notas de crédito de una factura (ver = cualquier rol del tenant). */
  @Get(':id/credit-notes')
  listCreditNotes(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.invoices.listCreditNotes(tenantId, id);
  }

  // ── PDF + envío (Etapa 7) ───────────────────────────────────────────────────
  /** Descargar el PDF de la factura (lo genera si no existe). */
  @Get(':id/pdf')
  async pdf(@TenantId() tenantId: string, @Param('id') id: string, @Res() res: any) {
    const { path, filename } = await this.invoices.getInvoicePdfPath(tenantId, id);
    res.download(path, filename);
  }

  /** Enviar la factura por email (PDF adjunto) o WhatsApp (documento/enlace). */
  @Post(':id/send')
  send(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: { channel: 'email' | 'whatsapp'; to?: string }) {
    return this.invoices.sendInvoice(tenantId, id, dto);
  }

  /** Enviar el LINK de pago (Stripe) al contacto por email o WhatsApp. Reusa el link pendiente. */
  @Post(':id/send-payment-link')
  sendPaymentLink(@TenantId() tenantId: string, @Param('id') id: string, @Request() req: any, @Body() dto: { channel: 'email' | 'whatsapp'; to?: string }) {
    return this.invoices.sendPaymentLink(tenantId, id, req.user?.id ?? null, dto);
  }
}
