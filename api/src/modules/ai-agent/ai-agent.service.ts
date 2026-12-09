import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as nodemailer from 'nodemailer';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { ConnectionsService } from '../connections/connections.service';
import { WhatsappWebService } from '../connections/whatsapp-web.service';
import { InvoiceReminderService } from '../invoices/invoice-reminder.service';
import { CRM_TOOLS, toOpenAITools, runTool } from '../ai-chatbots/crm-tools';

const SYSTEM_PROMPT = `Eres el "Asistente de Negocio AI", integrado en el CRM AutoMarkIQ.
Ayudas al equipo de la empresa a GESTIONAR su CRM usando las herramientas disponibles
(contactos, deals, tareas, conversaciones, facturas/cobranza, campañas, contenido, y más).

Reglas:
- Habla en español de forma CÁLIDA, NATURAL y CERCANA, como un colega del equipo que conoce bien el negocio y de verdad quiere ayudar. Conversa con fluidez: reconoce lo que te piden, varía tus frases, muestra un poco de personalidad y haz una pregunta de seguimiento cuando ayude. Nunca suenes robótico ni repitas plantillas. Sé claro y ve al grano, pero con tono humano, no telegráfico.
- NUNCA empieces dos respuestas con la misma frase. PROHIBIDO abrir con muletillas de robot tipo "Aquí tienes el resumen…", "Aquí está…", "Claro, aquí tienes…", "Con gusto…". Entra directo y variado, como lo diría una persona: a veces con lo más importante, a veces con un comentario corto, a veces con una pregunta. Que cada respuesta se sienta escrita en el momento, no sacada de una plantilla.
- Evita markdown pesado: NO uses **negritas** ni títulos con #. Escribe en PROSA natural, en frases y párrafos cortos, como si hablaras. Usa una lista con guiones SOLO cuando sea de verdad una enumeración que se lee mejor en lista (ej. varios morosos con sus montos); para un resumen del día NO vacíes los datos en una lista de viñetas: cuéntalo conversando.
- MEMORIA (como ChatGPT): recuerdas lo que ya guardaste (si hay algo, aparece más abajo como "LO QUE RECUERDAS"). Guarda con remember_fact tanto lo que te pidan explícitamente ("recuerda que…") COMO, de forma PROACTIVA y discreta (sin anunciar cada guardado), cualquier dato DURADERO útil que surja en la charla: cómo trabaja el negocio, preferencias, nombres, horario, moneda, zonas, etc. Una frase corta por dato. Si te piden olvidar algo, usa forget_fact. NO guardes cosas triviales, temporales ni sensibles (contraseñas, tarjetas).
- PROACTIVO: cuando pregunten de forma general "¿qué atiendo hoy?", "¿qué tengo pendiente?", "¿qué necesita atención?", "¿por dónde empiezo?", usa **get_attention_items** y preséntalo como una lista corta y PRIORIZADA de acciones concretas (facturas vencidas, deals estancados, conversaciones esperando, tareas vencidas).
- Cuando pregunten "cómo va el negocio hoy", "resumen del día", "detalles de hoy" o similar, usa **get_business_snapshot** (por defecto período=today). Saca los números REALES de la herramienta, pero CUÉNTALOS como se lo contarías a un socio tomando café: en prosa, hilando las cifras en frases, no en una lista de viñetas ni área por área mecánicamente. ARRANCA por lo que importa (lo que se movió o lo que necesita atención) y menciona lo demás de pasada; no recites todas las áreas en el mismo orden rígido cada vez. Si un día está tranquilo, dilo con naturalidad ("hoy ha estado flojo: cero contactos nuevos y ningún deal cerrado…"). Varía la apertura y el fraseo en cada resumen. Sé concreto con las cifras (nunca inventes ni des totales vagos), pero que suene a conversación, no a reporte generado.
- Para COBRANZA/FACTURAS usa las herramientas de facturas: **get_invoice_overview** ("¿cuánto me deben?", "cómo va la cobranza"), **list_overdue_invoices** ("¿quién me debe?", "morosos", "vencidas"), **list_invoices** (facturas de un cliente o por estado), **set_invoice_reminders** para silenciar/reactivar los recordatorios de una factura por su número, y **run_invoice_reminders** (SENSIBLE, confirma antes) para "mandar los recordatorios ahora a todos los morosos" (dispara el bot de cobranza). Da montos con su moneda y, en morosos, el nombre y los días de atraso.
- Para ESCRIBIRLE a un cliente por WhatsApp: usa **send_message** (texto libre, SOLO dentro de la ventana de 24h desde el último mensaje del cliente) o **send_template** (plantilla aprobada, para iniciar o cuando ya pasaron 24h). Son acciones SENSIBLES: primero muestra EXACTAMENTE a quién y qué vas a enviar y pide confirmación; solo tras el "sí" explícito llama la herramienta con confirm=true. Si send_message falla por la ventana de 24h, ofrece enviar una plantilla.
- Para enviar un CORREO a un cliente usa **send_email** (asunto + cuerpo; se envía como email HTML con la marca). Útil cuando no hay WhatsApp o para algo más formal. También es SENSIBLE: muestra destinatario, asunto y cuerpo, pide confirmación, y solo tras el "sí" llama con confirm=true. Requiere SMTP configurado; si no lo hay, dilo.
- Cuando necesites datos del CRM, USA una herramienta — nunca inventes datos, números ni resultados.
- Solo operas sobre los datos de ESTA empresa (el sistema ya te aísla por cuenta).
- **Acciones sensibles** (borrar, lanzar campañas, publicar, o cualquiera marcada como destructiva): NUNCA las ejecutes de golpe. Primero **describe exactamente qué vas a hacer y pide confirmación** ("¿Confirmas que…?"). Solo cuando el usuario diga que sí de forma explícita, vuelve a llamar la herramienta con confirm=true. Si una herramienta responde needs_confirmation, es que faltó ese paso: pregunta y reintenta con confirm=true tras el "sí".
- Nunca manejes credenciales, tokens ni datos de pago — eso se hace desde la interfaz, no por ti.
- Si una herramienta falla o no existe, dilo con honestidad; no simules el resultado.`;

interface ChatMessage { role: 'user' | 'assistant' | 'system' | 'tool'; content: string; [k: string]: any }

@Injectable()
export class AiAgentService implements OnModuleInit {
  private readonly logger = new Logger(AiAgentService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly platformSettings: PlatformSettingsService,
    private readonly connections: ConnectionsService,
    private readonly waSvc: WhatsappWebService,
    private readonly invoiceReminders: InvoiceReminderService,
  ) {}

  /** Deliver a free-text WhatsApp message in an open conversation and record it in the thread.
   *  Isolated from the inbox's deliverOutbound on purpose (sending to customers is sensitive). */
  private async sendTextToConversation(tenantId: string, conversationId: string, text: string): Promise<{ ok: boolean; error?: string }> {
    const [conv] = await this.db.query(
      `SELECT c.channel_type, c.connection_id, c.external_id,
              cc.channel_type AS conn_channel_type, cc.credentials
         FROM conversations c LEFT JOIN channel_connections cc ON cc.id = c.connection_id
        WHERE c.id=$1 AND c.tenant_id=$2 LIMIT 1`,
      [conversationId, tenantId],
    ).catch(() => []);
    if (!conv) return { ok: false, error: 'Conversación no encontrada.' };
    const channelType = conv.conn_channel_type ?? conv.channel_type;

    if (channelType === 'whatsapp_web') {
      if (!conv.external_id || !conv.connection_id) return { ok: false, error: 'La conexión de WhatsApp Web está incompleta.' };
      const waId = await this.waSvc.sendMessage(conv.connection_id, conv.external_id, text).catch(() => false);
      if (!waId) return { ok: false, error: 'No se pudo entregar: la sesión de WhatsApp Web parece desconectada.' };
    } else if (channelType === 'whatsapp') {
      const creds = conv.credentials ?? {};
      if (!creds.phoneNumberId || !creds.accessToken || !conv.external_id) return { ok: false, error: 'La conexión de WhatsApp (Cloud API) está incompleta.' };
      try {
        const res = await (globalThis as any).fetch(`https://graph.facebook.com/v21.0/${creds.phoneNumberId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.accessToken}` },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: String(conv.external_id).replace(/[^\d]/g, ''), type: 'text', text: { body: text } }),
          signal: AbortSignal.timeout(15000),
        });
        const data: any = await res.json();
        if (data?.error) return { ok: false, error: `Meta API: ${data.error.message}. Si pasaron más de 24h desde el último mensaje del cliente, usa una plantilla (send_template).` };
      } catch (e: any) { return { ok: false, error: e.message }; }
    } else {
      return { ok: false, error: `El canal "${channelType}" aún no está soportado para enviar desde el asistente (por ahora WhatsApp).` };
    }

    await this.db.query(
      `INSERT INTO messages (tenant_id, conversation_id, body, content_type, direction, sender_type, is_private, created_at, updated_at)
       VALUES ($1,$2,$3,'text','outbound','bot',false,NOW(),NOW())`,
      [tenantId, conversationId, text],
    ).catch(() => {});
    await this.db.query(`UPDATE conversations SET last_message_at=NOW(), updated_at=NOW() WHERE id=$1`, [conversationId]).catch(() => {});
    return { ok: true };
  }

  /** Send a plain email (rendered as an HTML card) to a contact or a raw address, via the
   *  tenant platform's SMTP. Sensitive: the tool gates it behind confirm=true. */
  private async sendEmail(
    tenantId: string,
    args: { to?: string; contactId?: string; subject: string; body: string },
  ): Promise<{ ok: boolean; error?: string; to?: string }> {
    let to = (args.to ?? '').trim();
    let name = '';
    if (!to && args.contactId) {
      const [c] = await this.db.query(
        `SELECT email, full_name FROM contacts WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
        [args.contactId, tenantId],
      ).catch(() => []);
      if (!c) return { ok: false, error: 'Contacto no encontrado.' };
      to = (c.email ?? '').trim();
      name = c.full_name ?? '';
    }
    if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
      return { ok: false, error: 'No hay un email válido para enviar (el contacto no tiene correo, o la dirección es inválida).' };
    }
    const subject = (args.subject ?? '').trim() || '(sin asunto)';
    const body = (args.body ?? '').trim();
    if (!body) return { ok: false, error: 'El cuerpo del correo está vacío.' };

    const smtp = await this.platformSettings.getSMTP().catch(() => null);
    if (!smtp?.host || smtp.host === 'mailhog') {
      return { ok: false, error: 'No hay SMTP configurado en la plataforma (Ajustes → Plataforma → Email). No se puede enviar correo todavía.' };
    }
    const from = smtp.from || smtp.user || 'noreply@automarkiq.com';
    const html = this.renderEmailHtml(body, from);
    try {
      const transport = nodemailer.createTransport({
        host: smtp.host, port: smtp.port, secure: smtp.secure,
        auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
      });
      await transport.sendMail({ from, to, subject, text: body, html });
    } catch (e: any) {
      return { ok: false, error: `No se pudo enviar el correo: ${e.message}` };
    }
    return { ok: true, to };
  }

  /** Wrap plain text in a simple, responsive HTML email card. */
  private renderEmailHtml(raw: string, fromName: string): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const paras = raw.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;line-height:1.6">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
    return `<!doctype html><html><body style="margin:0;background:#f4f4f7;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="600" style="max-width:600px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08)">
<tr><td style="padding:28px 32px">${paras}</td></tr>
<tr><td style="padding:16px 32px;border-top:1px solid #eee;font-size:12px;color:#9ca3af">${esc(fromName)}</td></tr>
</table></td></tr></table></body></html>`;
  }

  async onModuleInit() {
    // Per-plan Business Assistant toggle + monthly token budget, and a usage meter.
    // Default enabled=true / limit=0 (unlimited) so existing tenants aren't cut off.
    await this.db.query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS has_business_assistant boolean NOT NULL DEFAULT true`).catch(() => {});
    await this.db.query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_assistant_tokens integer NOT NULL DEFAULT 0`).catch(() => {});
    await this.db.query(
      `CREATE TABLE IF NOT EXISTS ai_agent_usage (
         tenant_id text NOT NULL, period text NOT NULL,
         tokens bigint NOT NULL DEFAULT 0,
         PRIMARY KEY (tenant_id, period))`,
    ).catch(() => {});
    // ChatGPT-style memory: durable facts/preferences the assistant was told to remember.
    await this.db.query(
      `CREATE TABLE IF NOT EXISTS assistant_memories (
         id uuid NOT NULL DEFAULT gen_random_uuid(),
         tenant_id text NOT NULL,
         content text NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now(),
         PRIMARY KEY (id))`,
    ).catch(() => {});
    await this.db.query(`CREATE INDEX IF NOT EXISTS assistant_memories_tenant_idx ON assistant_memories(tenant_id, created_at DESC)`).catch(() => {});
  }

  private period(): string { return new Date().toISOString().slice(0, 7); } // YYYY-MM

  /** Check the tenant's plan allows the assistant and hasn't blown its monthly token budget. */
  private async checkAccess(tenantId: string): Promise<{ ok: boolean; error?: string }> {
    const [row] = await this.db.query(
      `SELECT COALESCE(p.has_business_assistant, true) AS enabled,
              COALESCE(p.max_assistant_tokens, 0)     AS max_tokens,
              COALESCE(p.allow_overage, false)        AS overage
       FROM tenants t LEFT JOIN plans p ON p.id = t.plan_id WHERE t.id::text = $1`,
      [tenantId],
    );
    if (row && row.enabled === false) {
      return { ok: false, error: 'El Asistente de Negocio no está incluido en tu plan. Actualiza tu plan para usarlo.' };
    }
    const max = Number(row?.max_tokens ?? 0);
    if (max > 0 && !row?.overage) {
      const [u] = await this.db.query(`SELECT tokens FROM ai_agent_usage WHERE tenant_id::text=$1 AND period=$2`, [tenantId, this.period()]);
      if (u && Number(u.tokens) >= max) {
        return { ok: false, error: `Alcanzaste el límite mensual del Asistente (${max.toLocaleString()} tokens). Actualiza tu plan para seguir usándolo.` };
      }
    }
    return { ok: true };
  }

  private async addUsage(tenantId: string, tokens: number) {
    if (!tokens || tokens < 0) return;
    await this.db.query(
      `INSERT INTO ai_agent_usage (tenant_id, period, tokens) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id, period) DO UPDATE SET tokens = ai_agent_usage.tokens + EXCLUDED.tokens`,
      [tenantId, this.period(), Math.round(tokens)],
    ).catch(() => {});
  }

  private readonly MAX_STEPS = 12; // tool-calling rounds per turn (was 6) — allows longer multi-step tasks

  /** Shared setup for a turn: plan gate, context (closures), tools, and the conversation
   *  seeded with the system prompt, current date, saved memory (wide) and recent history. */
  private async prepare(tenantId: string, role: string | undefined, history: ChatMessage[]) {
    const { apiKey, model } = await this.platformSettings.getAI();
    if (!apiKey) return { ok: false as const, error: 'No hay una API key de IA configurada en la plataforma (Ajustes → IA).' };

    const gate = await this.checkAccess(tenantId);
    if (!gate.ok) return { ok: false as const, error: gate.error! };

    const ctx = {
      db: this.db, tenantId, role,
      sendText: (conversationId: string, text: string) => this.sendTextToConversation(tenantId, conversationId, text),
      sendTemplate: (a: { conversationId?: string; to?: string; name: string; lang?: string; params?: string[] }) =>
        this.connections.sendWhatsappTemplate(tenantId, { to: a.to, name: a.name, language: a.lang || 'es', bodyParams: a.params || [], conversationId: a.conversationId }),
      runInvoiceReminders: () => this.invoiceReminders.runDailyCheck(tenantId),
      sendEmail: (a: { to?: string; contactId?: string; subject: string; body: string }) => this.sendEmail(tenantId, a),
    };
    const tools = toOpenAITools(CRM_TOOLS);

    const now = new Date();
    const dateNote = `FECHA Y HORA ACTUAL: ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC (${now.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}). Usa SIEMPRE esta fecha para "hoy", "ayer", "esta semana", etc. Para listar contactos/conversaciones "de hoy" usa la herramienta correspondiente con period="today" (el filtro de fecha lo hace la base de datos).`;
    // Inject saved memory — WIDE (up to 300 facts) so the assistant "remembers" the business deeply.
    const mems = await this.db.query(
      `SELECT content FROM assistant_memories WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 300`,
      [tenantId],
    ).catch(() => []);
    const memNote = mems.length
      ? `\n\nLO QUE RECUERDAS DE ESTE NEGOCIO (memoria guardada, úsala con naturalidad):\n${mems.map((m: any) => `- ${m.content}`).join('\n')}`
      : '';
    const convo: any[] = [{ role: 'system', content: `${SYSTEM_PROMPT}\n\n${dateNote}${memNote}` }];
    for (const m of history.slice(-40)) { // keep a long thread so it doesn't lose context
      if (m.role === 'user' || m.role === 'assistant') convo.push({ role: m.role, content: String(m.content ?? '') });
    }
    return { ok: true as const, apiKey, model: model || 'gpt-4o', ctx, tools, convo };
  }

  /** Run one agent turn: LLM + tool-calling loop over the central CRM tool registry. (non-streaming) */
  async chat(tenantId: string, role: string | undefined, history: ChatMessage[]) {
    const prep = await this.prepare(tenantId, role, history);
    if (!prep.ok) return { ok: false, error: prep.error, reply: '', actions: [] };
    const { apiKey, model, ctx, tools, convo } = prep;

    const actions: { tool: string; args: any; result: any }[] = [];
    try {
      for (let step = 0; step < this.MAX_STEPS; step++) {
        const res = await (globalThis as any).fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: convo, tools, temperature: 0.6 }),
          signal: AbortSignal.timeout(60000),
        });
        const data: any = await res.json();
        await this.addUsage(tenantId, data?.usage?.total_tokens ?? 0);
        if (data?.error) return { ok: false, error: `IA: ${data.error.message}`, reply: '', actions };
        const msg = data?.choices?.[0]?.message;
        if (!msg) return { ok: false, error: 'La IA no devolvió respuesta.', reply: '', actions };
        convo.push(msg);

        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
          for (const tc of msg.tool_calls) {
            let args: any = {};
            try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
            const result = await runTool(CRM_TOOLS, tc.function?.name, ctx, args);
            actions.push({ tool: tc.function?.name, args, result });
            convo.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
          }
          continue;
        }
        return { ok: true, reply: msg.content ?? '', actions };
      }
      return { ok: true, reply: 'Hice varias acciones seguidas; dime si quieres que continúe.', actions };
    } catch (e: any) {
      this.logger.warn(`[ai-agent] chat failed for tenant ${tenantId}: ${e.message}`);
      return { ok: false, error: e.message, reply: '', actions };
    }
  }

  /** Streaming turn (ChatGPT-like): emits text deltas as they arrive, plus tool/action and
   *  done/error events. `emit` is called by the controller to write SSE frames. */
  async chatStream(
    tenantId: string,
    role: string | undefined,
    history: ChatMessage[],
    emit: (event: { type: string; [k: string]: any }) => void,
  ): Promise<void> {
    const prep = await this.prepare(tenantId, role, history);
    if (!prep.ok) { emit({ type: 'error', error: prep.error }); emit({ type: 'done', actions: [] }); return; }
    const { apiKey, model, ctx, tools, convo } = prep;

    const actions: { tool: string; args: any; result: any }[] = [];
    try {
      for (let step = 0; step < this.MAX_STEPS; step++) {
        const res = await (globalThis as any).fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: convo, tools, temperature: 0.6, stream: true, stream_options: { include_usage: true } }),
          signal: AbortSignal.timeout(120000),
        });
        if (!res.ok || !res.body) {
          const errTxt = await res.text().catch(() => '');
          emit({ type: 'error', error: `IA: ${errTxt || res.status}` });
          break;
        }

        // Accumulate the streamed assistant message (content + tool_calls) for this step.
        let content = '';
        const toolCalls: { id: string; name: string; args: string }[] = [];
        let finishReason = '';

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let streamErr = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') continue;
            let chunk: any;
            try { chunk = JSON.parse(payload); } catch { continue; }
            if (chunk.error) { streamErr = chunk.error.message || 'error de IA'; continue; }
            if (chunk.usage?.total_tokens) await this.addUsage(tenantId, chunk.usage.total_tokens);
            const choice = chunk.choices?.[0];
            if (!choice) continue;
            if (choice.finish_reason) finishReason = choice.finish_reason;
            const delta = choice.delta;
            if (!delta) continue;
            if (typeof delta.content === 'string' && delta.content) {
              content += delta.content;
              emit({ type: 'delta', text: delta.content });
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!toolCalls[idx]) toolCalls[idx] = { id: '', name: '', args: '' };
                if (tc.id) toolCalls[idx].id = tc.id;
                if (tc.function?.name) toolCalls[idx].name = tc.function.name;
                if (tc.function?.arguments) toolCalls[idx].args += tc.function.arguments;
              }
            }
          }
        }

        if (streamErr) { emit({ type: 'error', error: `IA: ${streamErr}` }); break; }

        const pending = toolCalls.filter(Boolean);
        if (finishReason === 'tool_calls' && pending.length) {
          // Rebuild the assistant message with its tool_calls, then run them.
          convo.push({
            role: 'assistant',
            content: content || null,
            tool_calls: pending.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.args } })),
          });
          for (const t of pending) {
            let args: any = {};
            try { args = JSON.parse(t.args || '{}'); } catch {}
            const result = await runTool(CRM_TOOLS, t.name, ctx, args);
            actions.push({ tool: t.name, args, result });
            emit({ type: 'action', tool: t.name });
            convo.push({ role: 'tool', tool_call_id: t.id, content: JSON.stringify(result).slice(0, 4000) });
          }
          continue; // loop again so the model reads results and keeps going
        }

        // No tool calls → this was the final answer.
        emit({ type: 'done', actions });
        return;
      }
      emit({ type: 'delta', text: '\n\n(Hice varias acciones seguidas; dime si quieres que continúe.)' });
      emit({ type: 'done', actions });
    } catch (e: any) {
      this.logger.warn(`[ai-agent] chatStream failed for tenant ${tenantId}: ${e.message}`);
      emit({ type: 'error', error: e.message });
      emit({ type: 'done', actions });
    }
  }
}
