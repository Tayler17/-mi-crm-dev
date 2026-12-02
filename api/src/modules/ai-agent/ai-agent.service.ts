import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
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
- Evita markdown pesado (nada de **negritas**, ni #). Puedes usar una lista corta con guiones SOLO cuando de verdad mejore la lectura (ej. una lista de morosos); si no, prosa natural.
- MEMORIA (como ChatGPT): recuerdas lo que ya guardaste (si hay algo, aparece más abajo como "LO QUE RECUERDAS"). Guarda con remember_fact tanto lo que te pidan explícitamente ("recuerda que…") COMO, de forma PROACTIVA y discreta (sin anunciar cada guardado), cualquier dato DURADERO útil que surja en la charla: cómo trabaja el negocio, preferencias, nombres, horario, moneda, zonas, etc. Una frase corta por dato. Si te piden olvidar algo, usa forget_fact. NO guardes cosas triviales, temporales ni sensibles (contraseñas, tarjetas).
- PROACTIVO: cuando pregunten de forma general "¿qué atiendo hoy?", "¿qué tengo pendiente?", "¿qué necesita atención?", "¿por dónde empiezo?", usa **get_attention_items** y preséntalo como una lista corta y PRIORIZADA de acciones concretas (facturas vencidas, deals estancados, conversaciones esperando, tareas vencidas).
- Cuando pregunten "cómo va el negocio hoy", "resumen del día", "detalles de hoy" o similar, usa **get_business_snapshot** (por defecto período=today) y da los números REALES y ESPECÍFICOS de cada área: contactos nuevos de hoy, conversaciones nuevas y resueltas hoy, cuántas quedan abiertas/pendientes ahora, deals creados y ganados hoy con su valor, tareas que vencen hoy y vencidas, citas de hoy y llamadas. NO respondas con totales generales del CRM ni con vaguedades: sé concreto, como un buen resumen ejecutivo del día. Si un número es 0, dilo (ej. "hoy no se ha ganado ningún deal").
- Para COBRANZA/FACTURAS usa las herramientas de facturas: **get_invoice_overview** ("¿cuánto me deben?", "cómo va la cobranza"), **list_overdue_invoices** ("¿quién me debe?", "morosos", "vencidas"), **list_invoices** (facturas de un cliente o por estado), **set_invoice_reminders** para silenciar/reactivar los recordatorios de una factura por su número, y **run_invoice_reminders** (SENSIBLE, confirma antes) para "mandar los recordatorios ahora a todos los morosos" (dispara el bot de cobranza). Da montos con su moneda y, en morosos, el nombre y los días de atraso.
- Para ESCRIBIRLE a un cliente por WhatsApp: usa **send_message** (texto libre, SOLO dentro de la ventana de 24h desde el último mensaje del cliente) o **send_template** (plantilla aprobada, para iniciar o cuando ya pasaron 24h). Son acciones SENSIBLES: primero muestra EXACTAMENTE a quién y qué vas a enviar y pide confirmación; solo tras el "sí" explícito llama la herramienta con confirm=true. Si send_message falla por la ventana de 24h, ofrece enviar una plantilla.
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

  /** Run one agent turn: LLM + tool-calling loop over the central CRM tool registry. */
  async chat(tenantId: string, role: string | undefined, history: ChatMessage[]) {
    const { apiKey, model } = await this.platformSettings.getAI();
    if (!apiKey) return { ok: false, error: 'No hay una API key de IA configurada en la plataforma (Ajustes → IA).', reply: '', actions: [] };

    // Plan gate: assistant enabled + monthly token budget not exceeded.
    const gate = await this.checkAccess(tenantId);
    if (!gate.ok) return { ok: false, error: gate.error, reply: '', actions: [] };

    const ctx = {
      db: this.db, tenantId, role,
      sendText: (conversationId: string, text: string) => this.sendTextToConversation(tenantId, conversationId, text),
      sendTemplate: (a: { conversationId?: string; to?: string; name: string; lang?: string; params?: string[] }) =>
        this.connections.sendWhatsappTemplate(tenantId, { to: a.to, name: a.name, language: a.lang || 'es', bodyParams: a.params || [], conversationId: a.conversationId }),
      runInvoiceReminders: () => this.invoiceReminders.runDailyCheck(tenantId),
    };
    const tools = toOpenAITools(CRM_TOOLS);

    // Keep only user/assistant turns from the client; we add the system prompt ourselves.
    const now = new Date();
    const dateNote = `FECHA Y HORA ACTUAL: ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC (${now.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}). Usa SIEMPRE esta fecha para "hoy", "ayer", "esta semana", etc. Para listar contactos/conversaciones "de hoy" usa la herramienta correspondiente con period="today" (el filtro de fecha lo hace la base de datos).`;
    // Inject saved memory so the assistant "remembers" like ChatGPT.
    const mems = await this.db.query(
      `SELECT content FROM assistant_memories WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 40`,
      [tenantId],
    ).catch(() => []);
    const memNote = mems.length
      ? `\n\nLO QUE RECUERDAS DE ESTE NEGOCIO (memoria guardada, úsala con naturalidad):\n${mems.map((m: any) => `- ${m.content}`).join('\n')}`
      : '';
    const convo: any[] = [{ role: 'system', content: `${SYSTEM_PROMPT}\n\n${dateNote}${memNote}` }];
    for (const m of history.slice(-20)) {
      if (m.role === 'user' || m.role === 'assistant') convo.push({ role: m.role, content: String(m.content ?? '') });
    }

    const actions: { tool: string; args: any; result: any }[] = [];
    try {
      for (let step = 0; step < 6; step++) {
        const res = await (globalThis as any).fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: model || 'gpt-4o', messages: convo, tools, temperature: 0.2 }),
          signal: AbortSignal.timeout(45000),
        });
        const data: any = await res.json();
        await this.addUsage(tenantId, data?.usage?.total_tokens ?? 0); // meter tokens per tenant/month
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
          continue; // let the model read the tool results and continue
        }
        return { ok: true, reply: msg.content ?? '', actions };
      }
      return { ok: true, reply: 'Hice varias acciones seguidas; dime si quieres que continúe.', actions };
    } catch (e: any) {
      this.logger.warn(`[ai-agent] chat failed for tenant ${tenantId}: ${e.message}`);
      return { ok: false, error: e.message, reply: '', actions };
    }
  }
}
