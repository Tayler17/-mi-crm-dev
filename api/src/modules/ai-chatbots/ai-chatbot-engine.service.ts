import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import axios from 'axios';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const FormData = require('form-data');
import { WhatsappWebService } from '../connections/whatsapp-web.service';
import { ConnectionsService } from '../connections/connections.service';
import { NotificationsService } from '../notifications/notifications.service';
import { KnowledgeBaseService } from '../knowledge-base/knowledge-base.service';
import { PlatformSettingsService } from '../settings/platform-settings.service';
import { BillingService } from '../billing/billing.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { AuditService } from '../audit/audit.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { agentAddressableName } from '../contacts/contact-identity';
import { buildChatbotTools, toOpenAiChatbotTools, toAnthropicChatbotTools, toGeminiChatbotTools, mapChatbotToolCall } from './chatbot-tools';

interface MediaResult {
  /** Text to pass to the LLM (transcription for audio, empty for images) */
  text: string;
  /** Base64-encoded image data (for vision models) */
  imageBase64?: string;
  imageMimeType?: string;
  /** True when media couldn't be processed — skip AI and use fallback_message */
  unprocessable?: boolean;
}

/** Return value from every callAi* method */
interface AiResult {
  reply: string;
  /** The AI provider call failed (quota/credits exhausted, auth, network, 5xx). When set,
   *  the bot must NOT send the customer a fallback — it notifies an agent instead. */
  aiUnavailable?: boolean;
  errorDetail?: string;
  transferTo?: string;
  resolveConversation?: boolean;
  setWaiting?: boolean;
  createDeal?: { title: string; value?: number; currency?: string; stageName?: string; notes?: string };
  updateDeal?: { dealId: string; stageName?: string; value?: number; notes?: string; status?: string };
  addTag?: { tagName: string };
  removeTag?: { tagName: string };
  createTask?: { title: string; description?: string; dueDate?: string; priority?: string };
  updateContact?: { phone?: string; email?: string; jobTitle?: string; notes?: string; customFields?: Record<string, any> };
  confirmContactName?: { name: string; isCorrection?: boolean };
  setRecipient?: { name?: string; phone?: string; address?: string; document?: string };
  sendInteractive?: { kind: 'button' | 'list'; bodyText: string; buttons?: string[]; rows?: { title?: string; description?: string }[]; listButton?: string };
  createPaymentLink?: { amount: number; currency: string; description: string };
  dentallyListPractitioners?: boolean;
  dentallyCheckAvailability?: { date: string; practitionerName?: string; durationMinutes?: number };
  dentallyBook?: { date: string; time: string; practitionerName?: string; durationMinutes?: number; reason?: string; name?: string; phone?: string; email?: string; dateOfBirth?: string; gender?: string; title?: string };
  dentallyGetAppointments?: boolean;
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | any[];  // any[] for vision messages
};

@Injectable()
export class AiChatbotEngineService {
  private readonly logger = new Logger(AiChatbotEngineService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly waSvc: WhatsappWebService,
    private readonly connections: ConnectionsService,
    private readonly notifications: NotificationsService,
    private readonly kbSvc: KnowledgeBaseService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly billing: BillingService,
    private readonly integrations: IntegrationsService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
  ) {}

  // ── Core processing (called by BotQueueProcessor) ────────────────────────────

  /** Cheap heuristic to detect a message's language (es/en) so tool-composed text
   *  (Dentally slots/confirmations) matches what the customer is actually writing. */
  private detectMsgLang(text: string, fallback: 'es' | 'en'): 'es' | 'en' {
    const t = (text || '').toLowerCase();
    if (/[ñ¿¡áéíóú]/.test(t)) return 'es';
    if (/\b(hola|gracias|cita|quiero|quisiera|necesito|por favor|s[ií]|d[ií]a|ma[ñn]ana|buenos|buenas|cu[áa]nto|cu[áa]ndo|d[óo]nde|precio|doctor|disponibilidad|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo)\b/.test(t)) return 'es';
    if (/\b(hello|hi|thanks|thank|appointment|want|need|please|yes|today|tomorrow|morning|how much|when|where|price|available|book|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(t)) return 'en';
    return fallback;
  }

  async processMessage(tenantId: string, conversationId: string, inboundMsg: any) {
    // 0. Skip if a conversation flow session is active — flow runner has priority
    const [activeFlow] = await this.db.query(
      `SELECT id FROM flow_sessions WHERE conversation_id=$1 AND status='active' LIMIT 1`,
      [conversationId],
    );
    if (activeFlow) {
      this.logger.debug(`[engine] Skipping AI chatbot — active flow session for conv ${conversationId}`);
      return;
    }

    // 1. Load conversation + linked inbox + current queue
    const [conv] = await this.db.query(
      `SELECT c.id, c.inbox_id, c.contact_id, c.connection_id, c.queue_id,
              c.team_id, c.is_group, c.channel_type, c.external_id,
              cc.inbox_id AS conn_inbox_id
       FROM conversations c
       LEFT JOIN channel_connections cc ON cc.id = c.connection_id
       WHERE c.id = $1 AND c.tenant_id = $2`,
      [conversationId, tenantId],
    );
    if (!conv) {
      this.logger.warn(`[engine] Conversation ${conversationId} not found for tenant ${tenantId}`);
      return;
    }

    const effectiveInboxId = conv.inbox_id ?? conv.conn_inbox_id;
    if (!effectiveInboxId) {
      this.logger.warn(`[engine] No inbox for conversation ${conversationId}`);
      return;
    }

    if (!conv.inbox_id && conv.conn_inbox_id) {
      await this.db.query(`UPDATE conversations SET inbox_id = $1 WHERE id = $2`,
        [conv.conn_inbox_id, conversationId]).catch(() => {});
    }

    // 2. Find active bot — prefer a bot that already has an active session for this
    // conversation (post-transfer state where dest bot's session was pre-created),
    // then fall back to inbox/queue matching for the initial message.
    // NOTE: even when matching via session, we still verify the bot is assigned to
    // this inbox/queue/team — if an admin disconnected the bot from the channel,
    // the session should no longer be authoritative.
    let [bot] = await this.db.query(
      `SELECT b.* FROM ai_chatbots b
       INNER JOIN ai_chatbot_sessions s ON s.chatbot_id = b.id
       WHERE s.conversation_id = $1 AND s.status = 'active'
         AND b.tenant_id = $2 AND b.status = 'active'
         AND (
           $3::uuid = ANY(b.inbox_ids)
           OR ($4::uuid IS NOT NULL AND $4::uuid = ANY(b.queue_ids))
           OR ($5::uuid IS NOT NULL AND $5::uuid = ANY(b.team_ids))
         )
       ORDER BY s.created_at DESC LIMIT 1`,
      [conversationId, tenantId, effectiveInboxId, conv.queue_id ?? null, conv.team_id ?? null],
    );
    if (!bot) {
      [bot] = await this.db.query(
        `SELECT * FROM ai_chatbots
         WHERE tenant_id = $1 AND status = 'active'
           AND (
             $2::uuid = ANY(inbox_ids)
             OR ($3::uuid IS NOT NULL AND $3::uuid = ANY(queue_ids))
             OR ($4::uuid IS NOT NULL AND $4::uuid = ANY(team_ids))
           )
         ORDER BY
           ($2::uuid = ANY(inbox_ids)) DESC,
           ($3::uuid IS NOT NULL AND $3::uuid = ANY(queue_ids)) DESC,
           ($4::uuid IS NOT NULL AND $4::uuid = ANY(team_ids)) DESC
         LIMIT 1`,
        [tenantId, effectiveInboxId, conv.queue_id ?? null, conv.team_id ?? null],
      );
    }
    if (!bot) {
      this.logger.debug(`[engine] No active bot found for conversation ${conversationId} (inbox ${effectiveInboxId})`);
      return;
    }

    // Skip group conversations unless the bot explicitly opts in
    if (conv.is_group && !bot.respond_in_groups) {
      this.logger.debug(`[engine] Skipping group conversation ${conversationId} — bot "${bot.name}" has respond_in_groups=false`);
      return;
    }

    // Ensure only this bot has an active session for this conversation
    // (end any orphaned active sessions from a previous bot to prevent dual responses)
    await this.db.query(
      `UPDATE ai_chatbot_sessions SET status='ended', ended_at=NOW()
       WHERE conversation_id = $1 AND status='active' AND chatbot_id != $2`,
      [conversationId, bot.id],
    ).catch(() => {});

    // 3. Get/create session — only consider active/ended sessions for THIS bot
    // (a session marked 'ended' by a queue-transfer allows a fresh session here)
    let [session] = await this.db.query(
      `SELECT * FROM ai_chatbot_sessions
       WHERE chatbot_id = $1 AND conversation_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [bot.id, conversationId],
    );
    // Track whether this is a brand-new session for an existing conversation.
    // Used below to decide how far back to load history (if the session is new
    // but the conversation already had messages, we must not lose that context).
    let sessionIsNew = false;
    let prevSessionCreatedAt: Date | null = session?.created_at ?? null;
    // Create a new session if none exists OR if the last session was ended by a queue-transfer
    if (!session || session.status === 'ended') {
      sessionIsNew = !session; // true only when there was never a session (truly first contact)
      [session] = await this.db.query(
        `INSERT INTO ai_chatbot_sessions (tenant_id, chatbot_id, conversation_id, contact_id, status)
         VALUES ($1, $2, $3, $4, 'active') RETURNING *`,
        [tenantId, bot.id, conversationId, conv.contact_id],
      );
      // Only send welcome message on the very first session for this conversation.
      // If the session was 'ended' (reconnect / queue-return), skip it — the user
      // already saw it and the bot should continue the conversation silently.
      if (sessionIsNew && bot.welcome_message) {
        await this.saveBotMessage(tenantId, conversationId, bot.welcome_message);
        await this.db.query(
          `UPDATE ai_chatbots SET total_conversations = total_conversations + 1 WHERE id = $1`,
          [bot.id],
        );
      }
    }

    // 4. Skip if handed off to a human (ended = queue-transfer, handled above by new session)
    if (session.status === 'handed_off') return;

    // 4b. HUMAN TAKEOVER — if a human agent has replied in this conversation since the
    // bot's current session started, the human owns the chat. The bot goes silent (no
    // reply, no auto-resolve) so it never talks over or contradicts an agent handling
    // a live case. It resumes only after the conversation is resolved and later reopened
    // (which ends this session and starts a fresh one — see webhooks reopen).
    const [humanReply] = await this.db.query(
      `SELECT 1 FROM messages
         WHERE conversation_id=$1 AND is_private=false AND sender_type='agent'
           AND created_at >= $2 LIMIT 1`,
      [conversationId, session.created_at],
    ).catch(() => []);
    if (humanReply) {
      if (session.status !== 'handed_off') {
        await this.db.query(
          `UPDATE ai_chatbot_sessions SET status='handed_off', handed_off_at=NOW() WHERE id=$1`,
          [session.id],
        ).catch(() => {});
      }
      this.logger.debug(`[engine] Human agent active in conv ${conversationId} — bot staying silent`);
      return;
    }

    // 5. Handoff keyword
    const userText: string = (inboundMsg.body ?? '').toLowerCase().trim();
    const keyword: string  = (bot.handoff_keyword ?? 'agente').toLowerCase();
    if (keyword && userText.includes(keyword)) {
      await this.saveBotMessage(tenantId, conversationId, bot.handoff_message || 'Enseguida te conecto con un agente humano.');
      await this.db.query(
        `UPDATE ai_chatbot_sessions SET status='handed_off', handed_off_at=NOW() WHERE id=$1`, [session.id]);
      await this.db.query(
        `UPDATE ai_chatbots SET handoff_count=handoff_count+1 WHERE id=$1`, [bot.id]);
      // Clear queue so next message (if human doesn't pick up) routes to inbox-level bot
      await this.db.query(`UPDATE conversations SET queue_id=NULL, updated_at=NOW() WHERE id=$1`, [conversationId]).catch(() => {});
      return;
    }

    // 6. Resolve AI provider, model and API key.
    // If tenant's plan does not allow own API keys → always use platform config.
    // If it does → try tenant key first, fall back to platform key.
    const [tenantRow] = await this.db.query(
      `SELECT t.settings, p.allow_own_api_keys
       FROM tenants t LEFT JOIN plans p ON p.id = t.plan_id
       WHERE t.id = $1`,
      [tenantId],
    );
    const allowOwnApiKeys: boolean = tenantRow?.allow_own_api_keys ?? false;
    const platformAI = await this.platformSettings.getAI();

    let apiKey: string;
    if (allowOwnApiKeys) {
      const aiKeys: Record<string, string> = tenantRow?.settings?.aiKeys ?? {};
      apiKey = aiKeys[bot.provider];
      if (!apiKey && platformAI.provider === bot.provider && platformAI.apiKey) {
        apiKey = platformAI.apiKey;
        this.logger.log(`[engine] Using platform AI key for provider "${bot.provider}" (tenant ${tenantId})`);
      }
    } else {
      // Use platform provider + model + key regardless of what is stored on the bot
      bot = { ...bot, provider: platformAI.provider, model: platformAI.model ?? bot.model };
      apiKey = platformAI.apiKey;
      this.logger.log(`[engine] Plan without own API keys — using platform AI (${platformAI.provider}/${bot.model}) for tenant ${tenantId}`);
    }

    if (!apiKey) {
      this.logger.warn(`[engine] No API key for provider "${bot.provider}" in tenant ${tenantId} or platform — bot "${bot.name}" cannot respond.`);
      await this.saveBotMessage(tenantId, conversationId,
        bot.fallback_message || 'Lo siento, no estoy disponible en este momento. Por favor contacta a un agente.');
      return;
    }

    // 6b. Load all queues that have an active bot assigned — these are valid transfer destinations.
    // Any bot can transfer to any queue that has a bot serving it, regardless of the current bot's own queue_ids.
    let queueMap: Record<string, string> = {}; // lowercased name → id
    let systemPromptExtra = '';
    try {
      // Load all active queues for this tenant as transfer destinations.
      // bot_name = the bot serving that queue (if any), otherwise falls back to the queue name itself.
      const parsePgArray = (val: any): string[] => {
        if (!val) return [];
        if (Array.isArray(val)) return val.filter(Boolean);
        if (typeof val === 'string') return val.replace(/^\{|\}$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
        return [];
      };
      const currentBotQueueIds = parsePgArray(bot.queue_ids);
      // Include both the queue name and the bot name so the AI can match by either
      const transferableQueues: any[] = await this.db.query(
        `SELECT q.id, q.name AS queue_name,
           COALESCE((SELECT b2.name FROM ai_chatbots b2 WHERE b2.tenant_id = q.tenant_id AND b2.status = 'active' AND q.id = ANY(b2.queue_ids) LIMIT 1), q.name) AS bot_name
         FROM queues q
         WHERE q.tenant_id = $1 AND q.is_active = true
         ORDER BY q.name`,
        [tenantId],
      );
      // Exclude queues already served by the current bot (prevent self-transfer loops)
      const filtered = transferableQueues.filter((q: any) => !currentBotQueueIds.includes(q.id));
      if (filtered.length) {
        // Register both queue name and bot name as valid transfer keys
        filtered.forEach((q: any) => {
          queueMap[q.queue_name.toLowerCase()] = q.id;
          queueMap[q.bot_name.toLowerCase()] = q.id;
        });
        this.logger.log(`[engine] Queue transfer enabled via function calling: ${filtered.map((q: any) => q.bot_name).join(', ')}`);
      } else {
        this.logger.log(`[engine] No transfer destinations available for this bot`);
      }
    } catch (e: any) {
      this.logger.error(`[engine] Failed to load transfer queues: ${e.message}`);
    }

    // 6c. Load pipeline stages, existing open deals, tenant tags, and Stripe Connect status
    let stageNames: string[] = [];
    let stageMap: Record<string, string> = {}; // name.lower → id
    let existingDeals: any[] = [];
    let tagNames: string[] = [];
    let tagMap: Record<string, string> = {}; // name.lower → id
    let contactFields: any[] = []; // custom field definitions for contacts
    let stripeConnectEnabled = false;
    try {
      const [connectRow] = await this.db.query(
        `SELECT charges_enabled FROM payment_accounts WHERE tenant_id=$1 AND provider='stripe'`,
        [tenantId],
      ).catch(() => []);
      stripeConnectEnabled = !!(connectRow?.charges_enabled);
    } catch {}
    try {
      const stages = await this.db.query(
        `SELECT ps.id, ps.name FROM pipeline_stages ps
         JOIN pipelines p ON p.id = ps.pipeline_id
         WHERE p.tenant_id = $1
         ORDER BY ps.position`,
        [tenantId],
      ).catch(() => []);
      stageNames = stages.map((s: any) => s.name);
      stages.forEach((s: any) => { stageMap[s.name.toLowerCase()] = s.id; });
      if (conv.contact_id) {
        existingDeals = await this.db.query(
          `SELECT d.id, d.title, d.value, d.currency, ps.name AS stage_name
           FROM deals d
           LEFT JOIN pipeline_stages ps ON ps.id = d.stage_id
           WHERE d.contact_id = $1 AND d.status = 'open'
           ORDER BY d.created_at DESC LIMIT 5`,
          [conv.contact_id],
        ).catch(() => []);
      }
      const tags = await this.db.query(
        `SELECT id, name FROM tags WHERE tenant_id=$1 ORDER BY name`,
        [tenantId],
      ).catch(() => []);
      tagNames = tags.map((t: any) => t.name);
      tags.forEach((t: any) => { tagMap[t.name.toLowerCase()] = t.id; });
      contactFields = await this.db.query(
        `SELECT id, name, label, field_type AS "fieldType", options
         FROM custom_field_definitions WHERE tenant_id=$1 AND entity_type='contact'
         ORDER BY position, created_at`,
        [tenantId],
      ).catch(() => []);
    } catch {}

    // 7. Build message history. Anchor at the FIRST time THIS bot engaged this
    // conversation (not the last session) so a resolve/reopen no longer wipes the
    // context: the whole relationship with this customer in this chat stays visible
    // (capped to the most recent msgPerConv). Filtering by this bot's first session
    // still keeps a *different* bot's earlier messages out. Durable facts (name,
    // address, open shipments) are additionally injected via the contact profile.
    const memoryConvs = Math.min(parseInt(bot.memory_conversations ?? '5', 10) || 0, 50);
    const msgPerConv  = 40;

    let historyStart = session.created_at;
    if (!sessionIsNew) {
      const [firstSession] = await this.db.query(
        `SELECT MIN(created_at) AS first FROM ai_chatbot_sessions WHERE chatbot_id=$1 AND conversation_id=$2`,
        [bot.id, conversationId],
      ).catch(() => []);
      if (firstSession?.first) historyStart = firstSession.first;
      else if (prevSessionCreatedAt) historyStart = prevSessionCreatedAt;
    }
    const currentHistory = await this.db.query(
      `SELECT body, direction, sender_type, content_type
       FROM messages
       WHERE conversation_id=$1 AND is_private=false
         AND created_at >= $2
       ORDER BY created_at DESC LIMIT ${msgPerConv}`,
      [conversationId, historyStart],
    );
    currentHistory.reverse();

    let priorHistory: any[] = [];
    if (memoryConvs > 0 && conv.contact_id) {
      const priorConvs = await this.db.query(
        `SELECT id FROM conversations
         WHERE contact_id=$1 AND tenant_id=$2 AND id!=$3 AND status='resolved'
         ORDER BY updated_at DESC LIMIT $4`,
        [conv.contact_id, tenantId, conversationId, memoryConvs],
      );
      if (priorConvs.length > 0) {
        const ids = priorConvs.map((c: any) => c.id);
        const rows = await this.db.query(
          `SELECT m.body, m.direction, m.sender_type, m.content_type
           FROM messages m
           WHERE m.conversation_id = ANY($1::uuid[]) AND m.is_private=false
           ORDER BY m.created_at ASC`,
          [ids],
        ).catch(() => []);
        priorHistory = rows;
      }
    }

    const history = [...priorHistory, ...currentHistory];

    // 8. Pre-process inbound media (transcription / vision)
    this.logger.log(`[engine] msg body="${inboundMsg.body?.slice(0,60)}" content_type="${inboundMsg.content_type}"`);
    const media = await this.preprocessMedia(
      apiKey, bot.provider, tenantRow?.settings?.aiKeys ?? {},
      inboundMsg.body ?? '', inboundMsg.content_type ?? 'text',
    );
    this.logger.log(`[engine] preprocessMedia result text="${media.text?.slice(0,80)}" hasImage=${!!media.imageBase64}`);

    // 9. If media couldn't be processed (e.g. audio transcription failed), reply with
    // the bot's fallback_message instead of sending garbage text to the AI.
    if (media.unprocessable) {
      const fallback = bot.fallback_message || 'Lo siento, no pude procesar ese mensaje. ¿Puedes enviarlo como texto?';
      await this.saveBotMessage(tenantId, conversationId, fallback);
      return;
    }

    // 9b. RAG: search knowledge base for relevant context
    const ragContext = await this.kbSvc.searchRelevantContext(bot.id, tenantId, userText).catch(() => '');

    // 9b-2. Contact profile — inject the customer's saved CRM data so the bot doesn't
    // re-ask known info (name, address) and doesn't guess (e.g. the pickup zone from
    // their postcode). Durable facts live here regardless of the message window.
    const contactSummary = await this.buildContactSummary(tenantId, conv.contact_id, existingDeals);

    // 9b-3. Temporary operational status note — same-day incidents that must override
    // the permanent knowledge base (e.g. "no route today", "van broke down"). Only
    // applied while it exists and hasn't expired; it disappears on its own afterwards.
    const statusNote = await this.buildStatusNote(tenantId);

    const fullContext = [statusNote, contactSummary, ragContext].filter(Boolean).join('\n\n');

    // 9c. Call AI — pass queueMap + stages + deals + tags + stripeConnect so each provider can use function/tool calling
    const dentallyConnected = await this.integrations.isConnected(tenantId, 'dentally').catch(() => false);
    const whatsappInteractive = conv.channel_type === 'whatsapp'; // interactive msgs = Cloud API only
    const result = await this.callAi(bot, apiKey, history, media, queueMap, stageNames, stageMap, existingDeals, tagNames, tagMap, fullContext, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive);
    // AI provider outage (e.g. out of credits): stay SILENT to the customer and notify an
    // agent in the CRM — never spam the "no entendí" fallback on every incoming message.
    if (result?.aiUnavailable) {
      await this.notifyAiUnavailable(tenantId, conversationId, result.errorDetail);
      return;
    }
    if (!result) {
      this.logger.warn(`[engine] AI returned null for conv ${conversationId} (bot "${bot.name}", provider "${bot.provider}") — sending fallback`);
      await this.saveBotMessage(tenantId, conversationId,
        bot.fallback_message || 'Lo siento, estoy teniendo dificultades técnicas. Por favor intenta de nuevo en un momento.');
      return;
    }

    let { reply, transferTo, resolveConversation, setWaiting, createDeal, updateDeal, addTag, removeTag, createTask, updateContact, confirmContactName, setRecipient, createPaymentLink } = result;
    this.logger.log(`[engine] AI reply (first 120): "${reply?.slice(0, 120)}" transferTo="${transferTo ?? 'none'}" resolve=${!!resolveConversation} wait=${!!setWaiting} createDeal=${!!createDeal} updateDeal=${!!updateDeal} addTag=${addTag?.tagName ?? 'none'} removeTag=${removeTag?.tagName ?? 'none'} createTask=${createTask?.title ?? 'none'}`);

    // Dentally actions: execute and send the authoritative reply our code composes
    // (real slots / booking result / error), then stop. Scoped to this tenant.
    const { dentallyListPractitioners, dentallyCheckAvailability, dentallyBook, dentallyGetAppointments } = result;
    if (dentallyListPractitioners || dentallyCheckAvailability || dentallyBook || dentallyGetAppointments) {
      await this.db.query(`UPDATE ai_chatbot_sessions SET message_count=message_count+1 WHERE id=$1`, [session.id]).catch(() => {});
      // Dentally text is composed by our code (not re-processed by the model), so its
      // language must follow the CUSTOMER's actual message, not the bot's config —
      // otherwise a Spanish customer on an English bot gets English slots/confirmations.
      const botLang: 'es' | 'en' = String(bot.visual_config?.language || bot.language || 'es').startsWith('en') ? 'en' : 'es';
      const dlang: 'es' | 'en' = this.detectMsgLang(userText, botLang);
      let outMsg = '';
      try {
        if (dentallyListPractitioners) {
          outMsg = await this.integrations.botListPractitioners(tenantId, 'dentally', dlang);
        } else if (dentallyCheckAvailability) {
          outMsg = await this.integrations.botCheckAvailability(tenantId, 'dentally', dentallyCheckAvailability, dlang);
        } else if (dentallyBook) {
          outMsg = await this.integrations.botBook(tenantId, 'dentally', { contactId: conv.contact_id, ...dentallyBook }, dlang);
        } else if (dentallyGetAppointments) {
          outMsg = await this.integrations.botGetAppointments(tenantId, 'dentally', conv.contact_id, dlang);
        }
      } catch (e: any) {
        outMsg = `No pude completar la acción ahora mismo: ${e?.message || 'error'}.`;
      }
      if (reply && reply.trim()) await this.saveBotMessage(tenantId, conversationId, reply);
      if (outMsg) await this.saveBotMessage(tenantId, conversationId, outMsg);
      await this.saveActivityMessage(tenantId, conversationId, '🤖 Bot usó Dentally').catch(() => {});
      return;
    }

    // Interactive message (buttons/list) — replaces the text reply for this turn.
    // Only meaningful on WhatsApp Cloud API; on other channels fall back to plain text.
    const { sendInteractive } = result;
    if (sendInteractive && (sendInteractive.bodyText || reply)) {
      await this.db.query(`UPDATE ai_chatbot_sessions SET message_count=message_count+1 WHERE id=$1`, [session.id]).catch(() => {});
      const bodyText = (sendInteractive.bodyText || reply || '').trim();
      if (conv.channel_type === 'whatsapp') {
        const r: any = await this.connections.sendWhatsappInteractive(tenantId, {
          to: conv.external_id,
          conversationId,
          kind: sendInteractive.kind === 'list' ? 'list' : 'button',
          bodyText,
          buttons: sendInteractive.buttons,
          rows: sendInteractive.rows,
          listButton: sendInteractive.listButton,
        }).catch((e: any) => ({ ok: false, error: e?.message }));
        if (r?.ok) {
          await this.saveActivityMessage(tenantId, conversationId, '🤖 Bot envió opciones interactivas').catch(() => {});
        } else {
          // Fallback so the bot isn't silent if Meta rejects the interactive payload.
          this.logger.warn(`[engine] send_interactive failed: ${r?.error ?? 'unknown'}`);
          if (bodyText) await this.saveBotMessage(tenantId, conversationId, bodyText);
        }
      } else if (bodyText) {
        // Non-WhatsApp channel: interactive not supported → send the question as text.
        await this.saveBotMessage(tenantId, conversationId, bodyText);
      }
      return;
    }

    // If a CRM action was requested but the AI returned no message, use a generic confirmation
    // so the bot doesn't go silent after silently running a tool.
    const hasCrmAction = !!(createDeal || updateDeal || addTag || removeTag || createTask || updateContact || confirmContactName || setRecipient || resolveConversation || setWaiting);
    if (!reply && hasCrmAction && !transferTo) {
      reply = bot.language?.startsWith('es') !== false
        ? '¡Listo, lo he registrado!'
        : 'Done, all set!';
    }

    // Suppress reply when transferring — dest bot's welcome_message handles the greeting
    if (reply && !transferTo) {
      await this.saveBotMessage(tenantId, conversationId, reply);
    }
    await this.db.query(
      `UPDATE ai_chatbot_sessions SET message_count=message_count+1 WHERE id=$1`, [session.id]);

    // 10b. Handle resolve / set_waiting actions
    if (resolveConversation) {
      await this.db.query(
        `UPDATE conversations SET status='resolved', queue_id=NULL, updated_at=NOW() WHERE id=$1`,
        [conversationId],
      ).catch(() => {});
      await this.db.query(`UPDATE ai_chatbot_sessions SET status='ended', ended_at=NOW() WHERE id=$1`, [session.id]).catch(() => {});
      this.logger.log(`[engine] Conversation ${conversationId} resolved by bot`);
      await this.saveActivityMessage(tenantId, conversationId, '🤖 Bot resolvió la conversación');
    } else if (setWaiting) {
      await this.db.query(
        `UPDATE conversations SET assigned_user_id=NULL, queue_id=NULL, updated_at=NOW() WHERE id=$1`,
        [conversationId],
      ).catch(() => {});
      await this.db.query(`UPDATE ai_chatbot_sessions SET status='ended', ended_at=NOW() WHERE id=$1`, [session.id]).catch(() => {});
      this.logger.log(`[engine] Conversation ${conversationId} set to waiting by bot`);
      await this.saveActivityMessage(tenantId, conversationId, '🤖 Bot pasó la conversación a espera');
    }

    // 10c. Handle deal creation / update
    if (createDeal && conv.contact_id) {
      const { title, value, currency, stageName, notes } = createDeal;
      const stageId = stageName ? (stageMap[stageName.toLowerCase()] ?? null) : null;
      await this.db.query(
        `INSERT INTO deals (tenant_id, contact_id, title, value, currency, stage_id, notes, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'open',NOW(),NOW())`,
        [tenantId, conv.contact_id, title, value ?? 0, currency ?? 'USD', stageId, notes ?? null],
      ).catch((e: any) => this.logger.warn(`[engine] create_deal failed: ${e.message}`));
      this.logger.log(`[engine] Deal created: "${title}" stage="${stageName}"`);
      const dealLabel = value ? `${title} · ${value} ${currency ?? 'USD'}` : title;
      await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot creó un deal: ${dealLabel}`);
    }
    if (updateDeal) {
      const { dealId, stageName, value, notes, status } = updateDeal;
      const sets: string[] = [];
      const params: any[] = [];
      if (stageName) {
        const sid = stageMap[stageName.toLowerCase()];
        if (sid) { sets.push(`stage_id=$${params.length+1}`); params.push(sid); }
      }
      if (value !== undefined) { sets.push(`value=$${params.length+1}`); params.push(value); }
      if (notes)  { sets.push(`notes=$${params.length+1}`); params.push(notes); }
      if (status) { sets.push(`status=$${params.length+1}`); params.push(status); }
      if (sets.length) {
        params.push(dealId);
        await this.db.query(
          `UPDATE deals SET ${sets.join(',')}, updated_at=NOW() WHERE id=$${params.length}`,
          params,
        ).catch((e: any) => this.logger.warn(`[engine] update_deal failed: ${e.message}`));
        this.logger.log(`[engine] Deal ${dealId} updated`);
        const parts: string[] = [];
        if (stageName) parts.push(`etapa: ${stageName}`);
        if (value !== undefined) parts.push(`valor: ${value}`);
        if (status) parts.push(`estado: ${status}`);
        await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot actualizó deal${parts.length ? ` (${parts.join(', ')})` : ''}`);
      }
    }

    // 10d. Handle tag add / remove
    if (addTag) {
      const tagId = tagMap[addTag.tagName.toLowerCase()];
      if (tagId) {
        if (conv.contact_id) {
          await this.db.query(
            `INSERT INTO contact_tags (contact_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
            [conv.contact_id, tagId],
          ).catch(() => {});
        }
        await this.db.query(
          `INSERT INTO conversation_tags (conversation_id, tag_id, tenant_id, created_at) VALUES ($1,$2,$3,NOW()) ON CONFLICT DO NOTHING`,
          [conversationId, tagId, tenantId],
        ).catch(() => {});
        this.logger.log(`[engine] Tag "${addTag.tagName}" added to contact ${conv.contact_id} and conv ${conversationId}`);
        await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot añadió etiqueta: ${addTag.tagName}`);
      } else {
        this.logger.warn(`[engine] add_tag: unknown tag "${addTag.tagName}"`);
      }
    }
    if (removeTag) {
      const tagId = tagMap[removeTag.tagName.toLowerCase()];
      if (tagId) {
        if (conv.contact_id) {
          await this.db.query(
            `DELETE FROM contact_tags WHERE contact_id=$1 AND tag_id=$2`,
            [conv.contact_id, tagId],
          ).catch(() => {});
        }
        await this.db.query(
          `DELETE FROM conversation_tags WHERE conversation_id=$1 AND tag_id=$2`,
          [conversationId, tagId],
        ).catch(() => {});
        this.logger.log(`[engine] Tag "${removeTag.tagName}" removed from contact ${conv.contact_id} and conv ${conversationId}`);
        await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot eliminó etiqueta: ${removeTag.tagName}`);
      } else {
        this.logger.warn(`[engine] remove_tag: unknown tag "${removeTag.tagName}"`);
      }
    }

    // 10e. Handle task creation
    if (createTask) {
      await this.db.query(
        `INSERT INTO tasks (tenant_id, contact_id, title, description, due_date, priority, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::timestamptz,$6,'pending',NOW(),NOW())`,
        [tenantId, conv.contact_id ?? null, createTask.title, createTask.description ?? null, createTask.dueDate ?? null, createTask.priority ?? 'medium'],
      ).catch((e: any) => this.logger.warn(`[engine] create_task failed: ${e.message}`));
      this.logger.log(`[engine] Task created: "${createTask.title}" due=${createTask.dueDate ?? 'none'}`);
      const taskLabel = createTask.dueDate
        ? `${createTask.title} · vence ${new Date(createTask.dueDate).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' })}`
        : createTask.title;
      await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot creó tarea: ${taskLabel}`);
    }

    // 10e-0. Confirm the customer's OWN name (dedicated, verified path). The name can
    // ONLY be set through here — update_contact no longer touches it — so the model
    // can't quietly overwrite the contact's name with a recipient/third-party name.
    if (confirmContactName && conv.contact_id && String(confirmContactName.name ?? '').trim()) {
      await this.applyConfirmContactName(tenantId, conv.contact_id, conversationId, confirmContactName.name.trim());
    }

    // 10e-0b. Save the shipment RECIPIENT (destinatario/beneficiary) in the contact's open
    // deal NOTES — kept out of the sender's contact record, and tenant-neutral (no courier
    // columns imposed on every tenant). Creates a deal if none. Updates the recipient line
    // in place so it doesn't clobber other notes.
    if (setRecipient && conv.contact_id) {
      const { name, phone, address, document } = setRecipient;
      const parts: string[] = [];
      if (String(name ?? '').trim())     parts.push(`Nombre: ${name!.trim()}`);
      if (String(phone ?? '').trim())    parts.push(`Tel: ${phone!.trim()}`);
      if (String(address ?? '').trim())  parts.push(`Dir: ${address!.trim()}`);
      if (String(document ?? '').trim()) parts.push(`Cédula: ${document!.trim()}`);
      if (parts.length) {
        const [openDeal] = await this.db.query(
          `SELECT id, notes FROM deals WHERE tenant_id=$1 AND contact_id=$2 AND status='open' ORDER BY created_at DESC LIMIT 1`,
          [tenantId, conv.contact_id],
        ).catch(() => []);
        let dealId = openDeal?.id;
        let existingNotes: string = openDeal?.notes ?? '';
        if (!dealId) {
          const [created] = await this.db.query(
            `INSERT INTO deals (tenant_id, contact_id, title, status, created_at, updated_at)
             VALUES ($1,$2,$3,'open',NOW(),NOW()) RETURNING id`,
            [tenantId, conv.contact_id, 'Envío'],
          ).catch(() => [null]);
          dealId = created?.id;
          existingNotes = '';
        }
        if (dealId) {
          const marker = '📦 Destinatario:';
          // Drop any previous recipient line, keep the rest of the notes, append the new one.
          const kept = String(existingNotes || '')
            .split('\n').filter((l) => !l.trim().startsWith(marker)).join('\n').trim();
          const recipientLine = `${marker} ${parts.join(' | ')}`;
          const newNotes = kept ? `${kept}\n${recipientLine}` : recipientLine;
          await this.db.query(
            `UPDATE deals SET notes=$1, updated_at=NOW() WHERE id=$2 AND tenant_id=$3`,
            [newNotes, dealId, tenantId],
          ).catch((e: any) => this.logger.warn(`[engine] set_recipient failed: ${e.message}`));
          await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot guardó el destinatario del envío${name ? `: ${name.trim()}` : ''}`).catch(() => {});
        }
      }
    }

    // 10e-bis. Handle contact update (standard fields + custom fields) for THIS contact.
    // NOTE: name and phone are intentionally NOT settable here (name → confirm_contact_name;
    // phone is the WhatsApp identity/matching key and is human-only).
    if (updateContact && conv.contact_id) {
      const { phone, email, jobTitle, notes, customFields } = updateContact;
      if (String(phone ?? '').trim()) {
        this.logger.warn(`[engine] Bot attempted to change phone for contact ${conv.contact_id} — ignored (identity key).`);
      }
      const sets: string[] = [];
      const params: any[] = [];
      if (String(email ?? '').trim())    { params.push(email!.trim());    sets.push(`email=$${params.length}`); }
      if (String(jobTitle ?? '').trim()) { params.push(jobTitle!.trim()); sets.push(`job_title=$${params.length}`); }
      if (notes !== undefined && notes !== null) { params.push(String(notes)); sets.push(`notes=$${params.length}`); }
      const changed: string[] = [];
      if (sets.length) {
        params.push(conv.contact_id, tenantId);
        await this.db.query(
          `UPDATE contacts SET ${sets.join(',')}, updated_at=NOW() WHERE id=$${params.length - 1} AND tenant_id=$${params.length}`,
          params,
        ).catch((e: any) => this.logger.warn(`[engine] update_contact failed: ${e.message}`));
        if (String(email ?? '').trim())    changed.push('email');
        if (String(jobTitle ?? '').trim()) changed.push('puesto');
        if (notes !== undefined && notes !== null) changed.push('notas');
      }
      // Custom fields: resolve each provided field name → definition and upsert its value.
      if (customFields && typeof customFields === 'object' && contactFields.length) {
        const byName = new Map<string, any>(contactFields.map((f: any) => [String(f.name).toLowerCase(), f]));
        for (const [key, rawVal] of Object.entries(customFields)) {
          if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
          const def = byName.get(String(key).toLowerCase());
          if (!def) continue;
          await this.db.query(
            `INSERT INTO custom_field_values (tenant_id, definition_id, entity_id, entity_type, value, created_at, updated_at)
             VALUES ($1,$2,$3,'contact',$4,NOW(),NOW())
             ON CONFLICT (definition_id, entity_id) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`,
            [tenantId, def.id, conv.contact_id, String(rawVal)],
          ).catch((e: any) => this.logger.warn(`[engine] update_contact custom field "${key}" failed: ${e.message}`));
          changed.push(def.label || def.name);
        }
      }
      if (changed.length) {
        this.logger.log(`[engine] Contact ${conv.contact_id} updated by bot: ${changed.join(', ')}`);
        await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot actualizó el contacto (${changed.join(', ')})`);
      }
    }

    // 10f. Handle payment link creation
    if (createPaymentLink && stripeConnectEnabled) {
      const { amount, currency, description } = createPaymentLink;
      const clampedAmount = Math.max(1, Math.min(10000, amount ?? 0));
      if (clampedAmount < 1) {
        await this.saveBotMessage(tenantId, conversationId, 'El monto mínimo para generar un link de pago es $1.');
      } else {
        try {
          const { url, shortUrl } = await this.billing.createConnectPaymentLink(tenantId, {
            amount: clampedAmount,
            currency: (currency || 'USD').toUpperCase(),
            description: description || 'Pago',
            contactId: conv.contact_id ?? undefined,
          });
          await this.saveBotMessage(tenantId, conversationId, `💳 ${shortUrl || url}`);
          await this.saveActivityMessage(tenantId, conversationId,
            `🤖 Bot generó link de pago: ${clampedAmount} ${currency || 'USD'}`);
          this.logger.log(`[engine] Payment link generated for conv ${conversationId}: ${clampedAmount} ${currency}`);
        } catch (e: any) {
          this.logger.warn(`[engine] create_payment_link failed: ${e.message}`);
          await this.saveBotMessage(tenantId, conversationId,
            'Lo siento, no pude generar el link de pago en este momento. Por favor contacta a un agente.');
        }
      }
    }

    // 11. Execute transfer if the AI requested one via function call
    if (transferTo) {
      const targetQueueId = queueMap[transferTo.toLowerCase().trim()];
      if (targetQueueId) {
        await this.db.query(
          `UPDATE conversations SET queue_id = $1, updated_at = NOW() WHERE id = $2`,
          [targetQueueId, conversationId],
        );
        await this.db.query(
          `UPDATE ai_chatbot_sessions SET status='ended', ended_at=NOW() WHERE id=$1`,
          [session.id],
        );
        this.logger.log(`[engine] Transferred conv ${conversationId} to "${transferTo}" (${targetQueueId})`);
        await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot transfirió a: ${transferTo}`);

        const [destBot] = await this.db.query(
          `SELECT * FROM ai_chatbots WHERE tenant_id=$1 AND status='active' AND $2::uuid = ANY(queue_ids) LIMIT 1`,
          [tenantId, targetQueueId],
        ).catch(() => []);

        if (destBot) {
          const [newSession] = await this.db.query(
            `INSERT INTO ai_chatbot_sessions (tenant_id, chatbot_id, conversation_id, contact_id, status)
             VALUES ($1,$2,$3,$4,'active') RETURNING *`,
            [tenantId, destBot.id, conversationId, conv.contact_id],
          );
          await this.db.query(`UPDATE ai_chatbots SET total_conversations=total_conversations+1 WHERE id=$1`, [destBot.id]);

          if (destBot.welcome_message) {
            // Static welcome message configured — send it
            await this.saveBotMessage(tenantId, conversationId, destBot.welcome_message);
            await this.db.query(`UPDATE ai_chatbot_sessions SET message_count=message_count+1 WHERE id=$1`, [newSession.id]);
            this.logger.log(`[engine] Dest bot "${destBot.name}" sent welcome_message`);
          } else {
            // No welcome message — trigger destBot's AI immediately with full conversation history
            // so it generates a contextual opening (e.g. "Vi que quieres hacer una reserva, ¿para qué fecha?")
            this.logger.log(`[engine] Dest bot "${destBot.name}" has no welcome_message — triggering AI for contextual opener`);
            try {
              const destApiKey = tenantRow?.settings?.aiKeys?.[destBot.provider];
              if (destApiKey) {
                // Load full updated history (includes the transfer message just saved)
                const updatedHistory = await this.db.query(
                  `SELECT body, direction, sender_type, content_type
                   FROM messages WHERE conversation_id=$1 AND is_private=false
                   ORDER BY created_at DESC LIMIT 20`,
                  [conversationId],
                );
                updatedHistory.reverse();
                // Use the last inbound message as the trigger so the destBot responds to what the user actually said
              const inboundOnly = updatedHistory.filter((m: any) => m.direction === 'inbound');
              const lastUserMsg = inboundOnly[inboundOnly.length - 1];
              const triggerText = lastUserMsg?.body ?? '';
              // pass only inbound messages so bot B doesn't inherit bot A's persona
              const destResult = await this.callAi(destBot, destApiKey, inboundOnly, { text: triggerText });
                if (destResult?.reply) {
                  await this.saveBotMessage(tenantId, conversationId, destResult.reply);
                  await this.db.query(`UPDATE ai_chatbot_sessions SET message_count=message_count+1 WHERE id=$1`, [newSession.id]);
                }
              }
            } catch (e: any) {
              this.logger.warn(`[engine] Dest bot AI opener failed: ${e.message}`);
            }
          }
          this.logger.log(`[engine] Destination bot "${destBot.name}" active for conv ${conversationId}`);
        }
      } else {
        this.logger.warn(`[engine] Unknown transfer destination: "${transferTo}"`);
      }
    }
  }

  // ── Media pre-processing ──────────────────────────────────────────────────────

  /**
   * Pre-processes an inbound message:
   * - audio  → transcribe with Whisper (OpenAI) if key available, else description
   * - image  → read file as base64 for vision models
   * - others → pass body as-is
   */
  private async preprocessMedia(
    apiKey: string,
    provider: string,
    allApiKeys: Record<string, string>,
    body: string,
    contentType: string,
  ): Promise<MediaResult> {
    // Extract file path from body like "/uploads/file.ogg|originalname"
    const fileUrlPart = body.includes('|') ? body.split('|')[0] : body;
    const isUpload = fileUrlPart.startsWith('/uploads/');
    const filePath = isUpload ? join(process.cwd(), fileUrlPart) : null;

    // ── Audio: transcribe with Whisper ────────────────────────────────────────
    if (contentType === 'audio') {
      const openAiKey = allApiKeys['openai'] ?? (provider === 'openai' ? apiKey : null);
      const fileExists = filePath ? existsSync(filePath) : false;
      this.logger.log(`[audio] openAiKey=${!!openAiKey} filePath=${filePath} exists=${fileExists}`);
      if (!openAiKey) this.logger.warn(`[audio] No OpenAI key available for transcription`);
      if (filePath && !fileExists) this.logger.warn(`[audio] File not found: ${filePath}`);
      if (openAiKey && filePath && fileExists) {
        try {
          const transcription = await this.transcribeAudio(openAiKey, filePath);
          this.logger.log(`[audio] transcription="${transcription}"`);
          if (transcription) {
            // Pass the transcription as the user's plain message. A "[Nota de voz]:"
            // prefix made the model treat it as an unprocessable audio tag and reply
            // "I can't hear voice notes" even with the transcription present.
            return { text: transcription };
          }
        } catch (e: any) {
          this.logger.warn(`[audio] Transcription API failed: ${e.message}`);
        }
      }
      // Gemini can process audio natively
      if (provider === 'gemini' && filePath && fileExists) {
        try {
          const buffer = readFileSync(filePath);
          const base64 = buffer.toString('base64');
          // Detect mime from extension
          const ext = fileUrlPart.split('.').pop()?.toLowerCase() ?? 'ogg';
          const mimeMap: Record<string, string> = {
            ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4',
            wav: 'audio/wav', opus: 'audio/ogg',
          };
          const mimeType = mimeMap[ext] ?? 'audio/ogg';
          return { text: '', imageBase64: base64, imageMimeType: mimeType };
        } catch {}
      }
      return { text: '', unprocessable: true };
    }

    // ── Image: read as base64 ─────────────────────────────────────────────────
    if (contentType === 'image') {
      if (filePath && existsSync(filePath)) {
        try {
          const buffer = readFileSync(filePath);
          const base64 = buffer.toString('base64');
          const ext = fileUrlPart.split('.').pop()?.toLowerCase() ?? 'jpg';
          const mimeMap: Record<string, string> = {
            jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
            gif: 'image/gif', webp: 'image/webp',
          };
          const mimeType = mimeMap[ext] ?? 'image/jpeg';
          return { text: '', imageBase64: base64, imageMimeType: mimeType };
        } catch (e: any) {
          this.logger.warn(`Image read failed: ${e.message}`);
        }
      }
      return { text: this.mediaUnavailableHint('imagen') };
    }

    // ── Video / file ──────────────────────────────────────────────────────────
    if (contentType === 'video') return { text: this.mediaUnavailableHint('video') };
    if (contentType === 'file') {
      const origName = body.includes('|') ? body.split('|')[1] : 'archivo';
      return { text: `(El cliente envió un archivo adjunto: "${origName}", que no puedes abrir. Reconócelo con naturalidad y pídele que te diga qué contiene o qué necesita, o indícale que un agente lo revisará. NO digas que no puedes ayudar.)` };
    }

    // ── Plain text ────────────────────────────────────────────────────────────
    // When media failed to download earlier it is stored as a bare label ("[Imagen]",
    // "[Video]"…). Turn that into the same graceful instruction so the bot never refuses.
    const label = body.trim().toLowerCase();
    if (label === '[imagen]' || label === '[image]' || label === '[foto]') return { text: this.mediaUnavailableHint('imagen') };
    if (label === '[video]')   return { text: this.mediaUnavailableHint('video') };
    if (label === '[sticker]') return { text: this.mediaUnavailableHint('imagen') };
    return { text: body };
  }

  /** Instruction used when the customer sent media the bot can't actually see/process, so
   *  it acknowledges the media and asks for details or defers to a human instead of refusing. */
  private mediaUnavailableHint(kind: 'imagen' | 'video'): string {
    return `(El cliente envió un${kind === 'video' ? ' ' : 'a '}${kind} que el sistema no pudo procesar, así que NO puedes ver su contenido. Reconoce con naturalidad que recibiste ${kind === 'video' ? 'el video' : 'la foto'} y, según el caso, pídele que describa el artículo o te dé medidas/tamaño/peso, o dile que un agente la revisará y le responderá. NUNCA digas "no puedo ayudar con eso" ni "no puedo ver imágenes".)`;
  }

  /** Transcribe audio file using OpenAI Whisper */
  private async transcribeAudio(apiKey: string, filePath: string): Promise<string> {
    // Use the REAL file extension/mimetype — Whisper detects format by filename,
    // so a hardcoded .ogg breaks now that incoming audio is transcoded to mp3.
    const ext = (filePath.split('.').pop() ?? 'ogg').toLowerCase();
    const mimeMap: Record<string, string> = {
      ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
      mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4',
      wav: 'audio/wav', webm: 'audio/webm', aac: 'audio/aac',
    };
    const mime = mimeMap[ext] ?? 'audio/mpeg';
    const form = new FormData();
    form.append('file', readFileSync(filePath), { filename: `audio.${ext}`, contentType: mime });
    form.append('model', 'whisper-1');
    const res = await axios.post(
      'https://api.openai.com/v1/audio/transcriptions',
      form,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...form.getHeaders(),
        },
        timeout: 60000,
      },
    );
    return res.data.text?.trim() ?? '';
  }

  /** Confirms and VERIFIES the customer's OWN name (called only via the confirm_contact_name
   *  tool). Sets full_name + name_verified=true + source='customer', audits the change and
   *  emits contact.name_confirmed so other agents/automations see the verified identity. */
  private async applyConfirmContactName(tenantId: string, contactId: string, conversationId: string, name: string): Promise<void> {
    const [prev] = await this.db.query(
      `SELECT full_name, name_verified FROM contacts WHERE id=$1 AND tenant_id=$2`,
      [contactId, tenantId],
    ).catch(() => []);
    await this.db.query(
      `UPDATE contacts
          SET full_name=$1, name_verified=true, name_source='customer', name_verified_at=NOW(), updated_at=NOW()
        WHERE id=$2 AND tenant_id=$3`,
      [name, contactId, tenantId],
    ).catch((e: any) => this.logger.warn(`[engine] confirm_contact_name failed: ${e.message}`));

    await this.saveActivityMessage(tenantId, conversationId, `🤖 Bot confirmó el nombre del cliente: ${name}`);
    await this.audit.log({
      tenantId,
      entityType: 'contact',
      entityId: contactId,
      action: 'contact.name_confirmed',
      oldValues: prev ? { full_name: prev.full_name, name_verified: prev.name_verified } : undefined,
      newValues: { full_name: name, name_verified: true, name_source: 'customer' },
    }).catch(() => {});
    this.events.emit('contact.name_confirmed', { tenantId, contactId, name, source: 'customer' });
    this.logger.log(`[engine] Contact ${contactId} name confirmed by customer: "${name}"`);
  }

  /** Returns the tenant's active temporary operational status note (empty if none or
   *  expired). This overrides the permanent knowledge base for same-day incidents. */
  private async buildStatusNote(tenantId: string): Promise<string> {
    const [row] = await this.db.query(
      `SELECT note FROM chatbot_status_note
        WHERE tenant_id=$1 AND COALESCE(note,'') <> ''
          AND (expires_at IS NULL OR expires_at > now())`,
      [tenantId],
    ).catch(() => []);
    if (!row?.note) return '';
    return `ESTADO OPERATIVO ACTUAL (aviso TEMPORAL de hoy — tiene PRIORIDAD sobre el conocimiento general; aplícalo cuando el cliente pregunte por recogidas, entregas, rutas o tiempos):\n${row.note}`;
  }

  /** Builds a compact summary of the customer's saved CRM data (name, phone, address,
   *  custom fields, open shipments) so the bot uses known info instead of re-asking or
   *  guessing. Returns '' when there is nothing useful. */
  private async buildContactSummary(tenantId: string, contactId: string | null | undefined, existingDeals: any[] = []): Promise<string> {
    if (!contactId) return '';
    const [c] = await this.db.query(
      `SELECT full_name, phone, email, location, notes, whatsapp_display_name, name_verified
         FROM contacts WHERE id=$1 AND tenant_id=$2`,
      [contactId, tenantId],
    ).catch(() => []);
    if (!c) return '';
    const cfVals = await this.db.query(
      `SELECT d.label, d.name, v.value
         FROM custom_field_values v
         JOIN custom_field_definitions d ON d.id = v.definition_id
        WHERE v.entity_id=$1 AND v.entity_type='contact' AND d.tenant_id=$2
          AND COALESCE(v.value, '') <> ''
        ORDER BY d.position, d.created_at`,
      [contactId, tenantId],
    ).catch(() => []);

    const lines: string[] = [];
    // Name handling: only a VERIFIED name may be used to address the customer. An
    // unverified name (usually the WhatsApp display name) must NOT be used as a real name.
    const addressable = agentAddressableName(c);
    if (addressable) {
      lines.push(`Nombre confirmado: ${addressable} (puedes dirigirte al cliente por este nombre)`);
    } else {
      const wa = c.whatsapp_display_name || c.full_name;
      lines.push(`Nombre del cliente: SIN CONFIRMAR. ${wa ? `Su nombre en WhatsApp es "${wa}", pero puede NO ser su nombre real` : 'No lo conocemos'} — NO te dirijas a él por ese nombre. Si necesitas su nombre, pregúntaselo con naturalidad (una sola vez) y guárdalo con confirm_contact_name.`);
    }
    if (c.phone)     lines.push(`Teléfono: ${c.phone}`);
    if (c.email)     lines.push(`Email: ${c.email}`);
    if (c.location)  lines.push(`Dirección/ubicación: ${c.location}`);
    for (const f of cfVals) lines.push(`${f.label || f.name}: ${f.value}`);
    if (c.notes)     lines.push(`Notas: ${c.notes}`);
    if (existingDeals.length) {
      lines.push(`Envíos/tratos abiertos: ${existingDeals.map((d: any) => `${d.title}${d.stage_name ? ` (${d.stage_name})` : ''}`).join('; ')}`);
    }
    if (!lines.length) return '';
    return `FICHA DEL CONTACTO (datos ya guardados en el CRM sobre ESTE cliente — úsalos y NO se los vuelvas a preguntar; si un dato no está aquí y lo necesitas, pídelo solo entonces):\n${lines.join('\n')}`;
  }

  // ── AI provider calls ─────────────────────────────────────────────────────────

  private async callAi(
    bot: any,
    apiKey: string,
    history: Array<{ body: string; direction: string; sender_type: string; content_type?: string }>,
    media: MediaResult,
    queueMap: Record<string, string> = {},
    stageNames: string[] = [],
    stageMap: Record<string, string> = {},
    existingDeals: any[] = [],
    tagNames: string[] = [],
    tagMap: Record<string, string> = {},
    ragContext: string = '',
    stripeConnectEnabled = false,
    dentallyConnected = false,
    contactFields: any[] = [],
    whatsappInteractive = false,
  ): Promise<AiResult | null> {
    try {
      const maxTokens   = parseInt(bot.max_tokens,  10) || 300;
      const temperature = parseFloat(bot.temperature)   || 0.7;
      const transferTargets = [...new Set(Object.keys(queueMap))];

      // Build CRM-tool instructions dynamically based on what tools are available
      const crmLines: string[] = ['HERRAMIENTAS CRM (úsalas de forma silenciosa, sin mencionarlas al usuario):'];
      if (stageNames.length > 0) {
        crmLines.push(`- create_deal: cuando el usuario solicite un servicio, producto o trato NUEVO y distinto a los que ya tiene abiertos. Etapas disponibles: ${stageNames.join(', ')}.`);
      }
      if (existingDeals.length > 0) {
        const dealSummary = existingDeals.map((d: any) => `"${d.title}" (etapa: ${d.stage_name ?? 'sin etapa'})`).join(', ');
        crmLines.push(`- update_deal: para actualizar un trato existente. Tratos abiertos actuales de este contacto: ${dealSummary}. Usa update_deal si el usuario hace seguimiento a uno de estos, y create_deal solo si pide algo completamente nuevo y diferente.`);
      }
      if (tagNames.length > 0)   crmLines.push(`- add_tag: OBLIGATORIO — en cuanto identifiques la intención principal del usuario, aplica la etiqueta más apropiada de esta lista: ${tagNames.join(', ')}. Úsala en la misma respuesta en que queda clara la intención, no esperes al final de la conversación. Si el tema cambia, usa remove_tag para la anterior y add_tag para la nueva.`);
      crmLines.push('- create_task: cuando el usuario pida callback, cotización, recordatorio o cualquier acción de seguimiento.');
      crmLines.push(`- confirm_contact_name: úsalo SOLO cuando el cliente te dé o corrija SU PROPIO nombre (ej. "me llamo José Martínez" o "soy José, no Juan"). NUNCA lo uses con el nombre del DESTINATARIO/beneficiario en destino, de una empresa, de un conductor o de un tercero. Si no estás seguro de que el nombre es de la persona con la que chateas, no lo llames.`);
      crmLines.push(`- set_recipient: úsalo cuando el cliente te dé los datos del DESTINATARIO/beneficiario en destino (quien RECIBE el paquete): su nombre, teléfono, dirección y/o cédula. Esos datos son del destinatario, NO del cliente — van al envío, nunca a su ficha. Envía solo los campos que el cliente realmente dio.`);
      crmLines.push(`- update_contact: ÚSALO SOLO para datos del cliente SOBRE SÍ MISMO (email, puesto, notas${contactFields.length ? `, o los campos: ${contactFields.map((f: any) => f.label || f.name).join(', ')}` : ''}). NO incluye el nombre (eso va por confirm_contact_name) ni el teléfono (lo maneja un humano). NUNCA lo uses para datos de OTRA persona (destinatario/beneficiario, tercero, tarjeta de contacto): esos NO son del cliente — anótalos para el envío o pásalos a un agente. Envía solo lo que el cliente dio sobre él mismo.`);
      if (whatsappInteractive) crmLines.push('- send_interactive: cuando ofrezcas al cliente un conjunto claro de opciones para elegir (confirmar/cancelar, elegir servicio, elegir horario, menú). Úsala en vez de escribir las opciones como lista numerada de texto. kind="button" para hasta 3 opciones, kind="list" para 4–10. La pregunta va en body_text; esta herramienta REEMPLAZA tu respuesta de texto en ese turno. No la uses para respuestas abiertas ni cuando el cliente debe escribir texto libre.');
      if (stripeConnectEnabled) crmLines.push('- create_payment_link: SOLO cuando el cliente confirme EXPLÍCITAMENTE que quiere pagar y hayas acordado el monto exacto. Siempre pregunta primero "¿Confirmas el pago de $X [moneda]?" antes de llamar esta herramienta. Monto mínimo $1, máximo $10,000.');
      if (transferTargets.length > 0) crmLines.push(`- transfer_conversation: solo cuando el usuario pida explícitamente hablar con otro departamento o cuando claramente necesitas un servicio que no puedes ofrecer. Destinos: ${transferTargets.join(', ')}.`);
      crmLines.push('- resolve_conversation: cuando el caso del usuario haya quedado completamente resuelto.');
      if (dentallyConnected) {
        crmLines.push('- dentally_get_appointments: para consultar las citas que YA tiene el cliente (cuándo es, con qué doctor). Úsala cuando pregunte "¿cuándo es mi cita?", "¿con qué doctor tengo la cita?", "¿tengo alguna cita?". NUNCA inventes los datos de una cita: llama esta herramienta y usa su resultado real.');
        crmLines.push('- dentally_list_practitioners: para listar los profesionales/doctores disponibles para citas.');
        crmLines.push('- dentally_check_availability: para ver los horarios libres de un día (parámetro date en formato YYYY-MM-DD; practitioner_name es OPCIONAL). Lo único obligatorio es la fecha. Úsala SOLO cuando el cliente ya te haya dado una fecha concreta; NUNCA asumas la fecha de hoy: si el cliente quiere cita pero no dijo qué día, PREGÚNTALE primero qué día desea. El profesional es opcional: si el cliente menciona uno, pásalo en practitioner_name; si no menciona ninguno, NO le preguntes por el profesional y consulta con todos (deja practitioner_name vacío). Si la herramienta responde que no hay cupos ese día, YA te da el día más próximo disponible: ofréceselo directamente, NO preguntes fecha por fecha. Si el cliente pide "lo antes posible" o "la cita más próxima" sin decir un día, usa la fecha de HOY como date.');
        crmLines.push('- dentally_book_appointment: para AGENDAR una cita cuando el cliente ya eligió día y hora (date YYYY-MM-DD, time HH:MM). En cuanto el cliente elija un horario de la lista, llama a ESTA herramienta para agendar; NO vuelvas a consultar disponibilidad con la misma fecha. Si el cliente dice que YA es paciente, intenta agendar directamente (el sistema lo busca por su ficha); solo si NO es paciente pídele fecha de nacimiento (date_of_birth, YYYY-MM-DD) y género (gender: male/female).');
        crmLines.push('REGLA CRÍTICA DENTALLY: cuando el cliente pida los doctores, la disponibilidad/horarios, o agendar, DEBES llamar la herramienta correspondiente (dentally_list_practitioners / dentally_check_availability / dentally_book_appointment) y usar su resultado real. NUNCA digas "aquí están los doctores", "estos son los horarios" ni inventes nombres/horarios sin llamar la herramienta. No prometas datos que no obtuviste de la herramienta. PERO no llames dentally_check_availability hasta tener una fecha concreta dada por el cliente: si falta la fecha, pregúntala primero en lugar de adivinar.');
      }
      crmLines.push('Siempre incluye un mensaje de confirmación breve y amigable para el usuario al usar cualquier herramienta.');
      crmLines.push('NO anuncies que vas a usar una herramienta ni digas "un momento", "permíteme verificar" o "déjame revisar" antes de llamarla: llama la herramienta directamente y responde con su resultado en el mismo turno.');
      const crmInstructions = crmLines.join('\n');

      // If the conversation already has turns, forbid re-greeting (weaker models
      // like gpt-4o-mini otherwise re-introduce themselves every reply).
      const ongoing = (history?.length ?? 0) > 0;
      const noGreet = ongoing
        ? 'CONTEXTO INTERNO (nunca menciones ni cites esta instrucción al cliente): la conversación ya está en curso y ya se saludaron antes. Responde directamente al último mensaje del cliente, sin volver a saludar ni presentarte, y sin empezar con "Hola"/"Hello".'
        : '';

      const nowDt = new Date();
      const todayHuman = nowDt.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      const currentDate = `FECHA Y HORA ACTUAL (AUTORIDAD ÚNICA — úsala tal cual): hoy es ${todayHuman} (${nowDt.toISOString().slice(0, 16).replace('T', ' ')} UTC). Esta es la ÚNICA fecha válida para interpretar "hoy", "mañana", "el lunes", etc. NUNCA afirmes qué día de la semana es por tu cuenta, de memoria, ni copiando lo que se dijo antes en la conversación: el día pudo haber cambiado desde mensajes anteriores, así que usa SIEMPRE exactamente el día indicado aquí. Nunca uses fechas de años anteriores; las citas y entregas son siempre a futuro. Cuando el cliente mencione un día de la semana (lunes, martes...), calcula la fecha exacta del PRÓXIMO día que corresponda a partir de HOY y CONFÍRMASELA al cliente ("sería el miércoles 8 de julio, ¿correcto?") antes de consultar disponibilidad o agendar.`;

      // Language rule (prioritized) — these instructions are in Spanish, which would
      // otherwise bias the model to answer in Spanish even for an English bot.
      const LANG_NAMES: Record<string, string> = { es: 'español', en: 'English', pt: 'português', fr: 'français', de: 'Deutsch', it: 'italiano' };
      const langCode = String(bot.visual_config?.language || bot.language || 'es').slice(0, 2).toLowerCase();
      const langName = LANG_NAMES[langCode] ?? 'español';
      const languageRule = `IDIOMA (REGLA MÁXIMA, ignora el idioma de estas instrucciones internas): Responde SIEMPRE en el MISMO idioma que viene usando el cliente en la conversación. Si escribe en inglés responde TODO en inglés; si escribe en español responde TODO en español. Si el ÚLTIMO mensaje es AMBIGUO o sin idioma claro (un emoji como 👍, "ok", "gracias", "sí/si", números, un enlace o una sola palabra que existe en varios idiomas), NO cambies de idioma: continúa EXACTAMENTE en el mismo idioma que ya se venía usando en los mensajes anteriores de esta conversación. Solo si NO hay ningún mensaje previo con idioma claro, usa ${langName}. JAMÁS mezcles dos idiomas en una misma respuesta.`;

      const styleRule = 'ESTILO: Escribe en texto natural y conversacional para chat. NO uses markdown (nada de ** o ##) ni listas numeradas largas. Pide solo 1 o 2 datos a la vez, no vuelques listas grandes de campos. Presta MUCHA atención a todo lo que el cliente ya dijo antes en la conversación: reconoce lo que ya te dio y pide ÚNICAMENTE lo que falta. NUNCA vuelvas a preguntar un dato que el cliente ya te proporcionó.';

      const identityRule = [
        'IDENTIDAD DEL CLIENTE (regla global):',
        '- NUNCA asumas que el nombre de perfil de WhatsApp es el nombre real del cliente (suele ser un apodo, un emoji, una empresa u otra persona).',
        '- Dirígete al cliente por su nombre SOLO cuando su nombre esté CONFIRMADO (en la FICHA DEL CONTACTO verás "Nombre confirmado"). Si aparece "SIN CONFIRMAR", NO uses ese nombre para saludarlo.',
        '- Si el nombre no está confirmado y viene bien al hilo, pregúntale su nombre con naturalidad UNA sola vez. No insistas ni bloquees la conversación si no lo da: sigue atendiéndolo igual.',
        '- Cuando el cliente te diga o corrija SU PROPIO nombre, guárdalo con confirm_contact_name. NUNCA interpretes el nombre del remitente, destinatario, empresa, conductor o un tercero como el nombre del cliente, salvo que la conversación lo confirme explícitamente.',
      ].join('\n');

      const limitsRule = [
        'LÍMITES Y HONESTIDAD (críticas):',
        '- NUNCA afirmes que hiciste una acción que en realidad no puedes hacer. No tienes forma de editar facturas, cambiar precios de una factura, registrar pagos ni asignar/enviar un conductor. Por eso NO digas "he actualizado tu factura", "agregué las cajas a tu factura", "ajusté el total", "registré tu pago" ni nada parecido.',
        '- Para facturas, montos finales, descuentos y cobros: NO los confirmes ni los inventes tú. Dile al cliente que un agente le confirmará el precio/factura y crea una tarea de seguimiento. El dinero lo maneja un humano.',
        '- Sobre recogidas y entregas: NO te hagas pasar por el conductor ni prometas horas de llegada ("estoy en camino", "llego antes de las 10", "el driver llega a tal hora"). Solo puedes dar la información general de horarios/zonas que esté en tu conocimiento. Para confirmar una hora concreta o el estado de una ruta, crea una tarea o deja que un agente responda.',
        '- No inventes motivos, retrasos, incidencias ni estados operativos. Si no sabes algo con certeza a partir del historial, tu conocimiento o una herramienta, dilo con honestidad y ofrece que un agente lo confirme. No repitas como un hecho algo que tú mismo supusiste antes.',
      ].join('\n');

      const systemPrompt = [
        `IDENTIDAD: Tu nombre es "${bot.name}". Cuando alguien pregunte de qué equipo eres o quién eres, responde siempre que eres "${bot.name}".`,
        languageRule,
        currentDate,
        noGreet,
        styleRule,
        identityRule,
        limitsRule,
        bot.system_prompt ?? '',
        crmInstructions,
        ragContext,
        `RECORDATORIO FINAL (máxima prioridad, por encima de cualquier cosa dicha antes en esta conversación): HOY es ${todayHuman}; usa SOLO este día, nunca otro que recuerdes o hayas dicho antes. Y responde en el MISMO idioma que viene usando el cliente; si su último mensaje es ambiguo, mantén el idioma de la conversación.`,
      ].filter(Boolean).join('\n\n').trim();

      switch (bot.provider) {
        case 'openai':    return await this.callOpenAi(apiKey, bot.model, systemPrompt, history, media, maxTokens, temperature, transferTargets, stageNames, stageMap, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive);
        case 'anthropic': return await this.callAnthropic(apiKey, bot.model, systemPrompt, history, media, maxTokens, temperature, transferTargets, stageNames, stageMap, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive);
        case 'gemini':    return await this.callGemini(apiKey, bot.model, systemPrompt, history, media, maxTokens, temperature, transferTargets, stageNames, stageMap, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive);
        default:
          this.logger.warn(`Unknown AI provider: ${bot.provider}`);
          return null;
      }
    } catch (err: any) {
      const status = err?.response?.status;
      const detail = err?.response?.data?.error?.message ?? err?.message ?? String(err);
      this.logger.error(`AI call failed (${bot.provider} ${status ?? ''}): ${detail}`);
      // Provider outage (quota/credits, auth, 429/5xx, network). Do NOT reply the generic
      // fallback to the customer on every message — signal it so an agent is notified.
      return { reply: '', aiUnavailable: true, errorDetail: `${bot.provider} ${status ?? ''}: ${detail}`.trim() };
    }
  }

  /** Convert history messages to simple { role, content } objects */
  private historyToMsgs(history: Array<{ body: string; direction: string; content_type?: string }>) {
    const msgs: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const h of history.slice(0, -1)) {
      // Summarize non-text history items
      let text = h.body ?? '';
      if (['audio', 'image', 'video', 'file'].includes(h.content_type ?? '') || text.startsWith('/uploads/')) {
        const labels: Record<string, string> = { audio: '[Audio]', image: '[Imagen]', video: '[Video]', file: '[Archivo]' };
        text = labels[h.content_type ?? ''] ?? '[Media]';
      }
      if (!text.trim()) continue;
      msgs.push({ role: h.direction === 'inbound' ? 'user' : 'assistant', content: text });
    }
    return msgs;
  }

  private async callOpenAi(
    apiKey: string, model: string, systemPrompt: string | null,
    history: any[], media: MediaResult, maxTokens: number, temperature: number,
    transferTargets: string[] = [], stageNames: string[] = [], _stageMap: Record<string, string> = {}, existingDeals: any[] = [], tagNames: string[] = [], stripeConnectEnabled = false, dentallyConnected = false, contactFields: any[] = [], whatsappInteractive = false,
  ): Promise<AiResult> {
    const messages: any[] = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push(...this.historyToMsgs(history));
    if (media.imageBase64 && media.imageMimeType) {
      messages.push({ role: 'user', content: [...(media.text ? [{ type: 'text', text: media.text }] : []), { type: 'image_url', image_url: { url: `data:${media.imageMimeType};base64,${media.imageBase64}` } }] });
    } else {
      messages.push({ role: 'user', content: media.text });
    }

    const body: any = { model, messages, max_tokens: maxTokens, temperature };
    body.tools = toOpenAiChatbotTools(buildChatbotTools({ transferTargets, stageNames, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive }));
    body.tool_choice = 'auto';

    const res = await axios.post('https://api.openai.com/v1/chat/completions', body, { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 30000 });
    const choice = res.data.choices?.[0];
    const toolCall = choice?.message?.tool_calls?.[0];
    if (toolCall) {
      try {
        const args = JSON.parse(toolCall.function.arguments);
        const intent = mapChatbotToolCall(toolCall.function.name, args);
        if (intent) return intent;
      } catch { /* fall through */ }
    }
    return { reply: choice?.message?.content?.trim() ?? '' };
  }

  private async callAnthropic(
    apiKey: string, model: string, systemPrompt: string | null,
    history: any[], media: MediaResult, maxTokens: number, temperature: number,
    transferTargets: string[] = [], stageNames: string[] = [], _stageMap: Record<string, string> = {}, existingDeals: any[] = [], tagNames: string[] = [], stripeConnectEnabled = false, dentallyConnected = false, contactFields: any[] = [], whatsappInteractive = false,
  ): Promise<AiResult> {
    const chatMsgs: any[] = [...this.historyToMsgs(history)];
    if (media.imageBase64 && media.imageMimeType) {
      chatMsgs.push({ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: media.imageMimeType, data: media.imageBase64 } }, ...(media.text ? [{ type: 'text', text: media.text }] : [{ type: 'text', text: 'Describe esta imagen.' }])] });
    } else {
      chatMsgs.push({ role: 'user', content: media.text });
    }
    const body: any = { model, messages: chatMsgs, max_tokens: maxTokens, temperature };
    if (systemPrompt) body.system = systemPrompt;

    body.tools = toAnthropicChatbotTools(buildChatbotTools({ transferTargets, stageNames, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive }));

    const res = await axios.post('https://api.anthropic.com/v1/messages', body, { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, timeout: 30000 });
    for (const block of res.data.content ?? []) {
      if (block.type === 'tool_use') {
        const intent = mapChatbotToolCall(block.name, block.input ?? {});
        if (intent) return intent;
      }
    }
    return { reply: res.data.content?.find((b: any) => b.type === 'text')?.text?.trim() ?? '' };
  }

  private async callGemini(
    apiKey: string, model: string, systemPrompt: string | null,
    history: any[], media: MediaResult, maxTokens: number, temperature: number,
    transferTargets: string[] = [], stageNames: string[] = [], _stageMap: Record<string, string> = {}, existingDeals: any[] = [], tagNames: string[] = [], stripeConnectEnabled = false, dentallyConnected = false, contactFields: any[] = [], whatsappInteractive = false,
  ): Promise<AiResult> {
    const histMsgs = this.historyToMsgs(history);
    const contents = histMsgs.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    if (media.imageBase64 && media.imageMimeType) {
      const parts: any[] = [{ inline_data: { mime_type: media.imageMimeType, data: media.imageBase64 } }];
      if (media.text) parts.push({ text: media.text });
      contents.push({ role: 'user', parts });
    } else {
      contents.push({ role: 'user', parts: [{ text: media.text }] });
    }
    const body: any = { contents, generationConfig: { maxOutputTokens: maxTokens, temperature } };
    if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };

    body.tools = [{ functionDeclarations: toGeminiChatbotTools(buildChatbotTools({ transferTargets, stageNames, existingDeals, tagNames, stripeConnectEnabled, dentallyConnected, contactFields, whatsappInteractive })) }];

    const res = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, body, { headers: { 'Content-Type': 'application/json' }, timeout: 30000 });
    const part = res.data.candidates?.[0]?.content?.parts?.[0];
    if (part?.functionCall) {
      const { name, args } = part.functionCall;
      const intent = mapChatbotToolCall(name, args);
      if (intent) return intent;
    }
    return { reply: part?.text?.trim() ?? '' };
  }

  // ── Test endpoint ─────────────────────────────────────────────────────────────

  async testBotMessage(botId: string, tenantId: string, message: string, history: { role: string; content: string }[] = []): Promise<{ reply: string | null; error?: string }> {
    const [rawBot] = await this.db.query(`SELECT * FROM ai_chatbots WHERE id=$1 AND tenant_id=$2`, [botId, tenantId]);
    if (!rawBot) return { reply: null, error: 'Bot no encontrado' };
    let bot = rawBot;

    const [tenant] = await this.db.query(`SELECT settings FROM tenants WHERE id=$1`, [tenantId]);
    let apiKey = tenant?.settings?.aiKeys?.[bot.provider];
    let effectiveProvider = bot.provider;
    if (!apiKey) {
      const platformAI = await this.platformSettings.getAI();
      if (platformAI.apiKey) {
        apiKey = platformAI.apiKey;
        effectiveProvider = platformAI.provider;
        bot = { ...bot, provider: platformAI.provider as any, model: platformAI.model ?? bot.model };
      }
    }
    if (!apiKey) {
      return { reply: null, error: `No hay API key configurada para "${effectiveProvider}". Configúrala en Configuración → Integraciones de IA o pide al administrador que configure la key de plataforma.` };
    }
    try {
      const mapped = (history ?? [])
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-20)
        .map((m) => m.role === 'assistant'
          ? { body: m.content, direction: 'outbound', sender_type: 'bot' }
          : { body: m.content, direction: 'inbound', sender_type: 'contact' });
      // Inject knowledge-base context + Dentally tools so the test mirrors production.
      const ragContext = await this.kbSvc.searchRelevantContext(botId, tenantId, message).catch(() => '');
      const dentallyConnected = await this.integrations.isConnected(tenantId, 'dentally').catch(() => false);
      const result = await this.callAi(bot, apiKey, mapped, { text: message }, {}, [], {}, [], [], {}, ragContext, false, dentallyConnected);
      let reply = result?.reply ?? null;

      // Execute Dentally tools in the test panel too (production does this in
      // processMessage) so the tester sees the real result instead of a blank.
      if (result?.dentallyListPractitioners || result?.dentallyCheckAvailability || result?.dentallyBook || result?.dentallyGetAppointments) {
        const botLang: 'es' | 'en' = String(bot.visual_config?.language || bot.language || 'es').startsWith('en') ? 'en' : 'es';
        const dlang: 'es' | 'en' = this.detectMsgLang(message, botLang);
        let outMsg = '';
        try {
          if (result.dentallyListPractitioners) outMsg = await this.integrations.botListPractitioners(tenantId, 'dentally', dlang);
          else if (result.dentallyCheckAvailability) outMsg = await this.integrations.botCheckAvailability(tenantId, 'dentally', result.dentallyCheckAvailability, dlang);
          else if (result.dentallyGetAppointments) outMsg = dlang === 'en'
            ? 'In a real conversation I would look up your appointments here. (Test mode has no real contact.)'
            : 'En una conversación real consultaría aquí tus citas. (El modo prueba no tiene un contacto real.)';
          else if (result.dentallyBook) {
            // The test panel has no real contact, so we can't (and shouldn't) create a
            // real Dentally appointment. Simulate the confirmation instead of failing.
            const b: any = result.dentallyBook;
            const isEs = dlang === 'es';
            outMsg = isEs
              ? `✅ (Modo prueba) La cita quedaría agendada para el ${b.date} a las ${b.time}. En una conversación real con un contacto se confirma en Dentally.`
              : `✅ (Test mode) The appointment would be booked for ${b.date} at ${b.time}. In a real conversation with a contact it is confirmed in Dentally.`;
          }
        } catch (e: any) {
          outMsg = `No pude completar la acción: ${e?.message || 'error'}.`;
        }
        reply = [reply, outMsg].filter((s) => s && String(s).trim()).join('\n\n') || outMsg || reply;
      }
      return { reply };
    } catch (err: any) {
      return { reply: null, error: err?.message ?? 'Error al llamar a la IA' };
    }
  }

  // ── Webchat (synchronous, no queue) ──────────────────────────────────────────

  /**
   * Called by WebchatService to get an AI reply for a webchat message.
   * Does NOT save anything — the caller handles message persistence.
   */
  async generateWebchatReply(
    botId: string,
    tenantId: string,
    conversationId: string,
    userMessage: string,
  ): Promise<string | null> {
    const [rawBot2] = await this.db.query(
      `SELECT * FROM ai_chatbots WHERE id=$1 AND tenant_id=$2 AND status='active'`,
      [botId, tenantId],
    );
    if (!rawBot2) return null;
    let bot = rawBot2;

    const [tenant] = await this.db.query(`SELECT settings FROM tenants WHERE id=$1`, [tenantId]);
    let apiKey = tenant?.settings?.aiKeys?.[bot.provider];
    if (!apiKey) {
      const platformAI = await this.platformSettings.getAI();
      if (platformAI.apiKey) {
        apiKey = platformAI.apiKey;
        bot = { ...bot, provider: platformAI.provider as any, model: platformAI.model ?? bot.model };
      }
    }
    if (!apiKey) return bot.fallback_message ?? null;

    const history = await this.db.query(
      `SELECT body, direction, sender_type, content_type
       FROM messages
       WHERE conversation_id=$1 AND is_private=false
       ORDER BY created_at DESC LIMIT 20`,
      [conversationId],
    );
    history.reverse();

    const ragContext = await this.kbSvc
      .searchRelevantContext(botId, tenantId, userMessage)
      .catch(() => '');

    const result = await this.callAi(
      bot, apiKey, history, { text: userMessage }, {}, [], {}, [], [], {}, ragContext,
    ).catch(() => null);

    return result?.reply ?? bot.fallback_message ?? null;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────

  /** AI provider is down (usually out of credits). Post ONE internal notice per conversation
   *  every 2h so agents are alerted, and never send the customer a fallback. The notice is a
   *  system/activity message (shown in the CRM, NOT sent to the customer's WhatsApp). */
  private async notifyAiUnavailable(tenantId: string, conversationId: string, detail?: string): Promise<void> {
    this.logger.error(`[engine] AI unavailable for conv ${conversationId}: ${detail ?? 'unknown'}`);
    const [recent] = await this.db.query(
      `SELECT 1 FROM messages
         WHERE conversation_id=$1 AND content_type='activity'
           AND body LIKE '⚠️ Asistente de IA no disponible%'
           AND created_at > now() - interval '2 hours' LIMIT 1`,
      [conversationId],
    ).catch(() => []);
    if (recent) return; // already flagged recently — stay silent, don't duplicate the notice
    await this.saveActivityMessage(
      tenantId,
      conversationId,
      '⚠️ Asistente de IA no disponible (posible falta de créditos o error del proveedor). El bot no respondió a este cliente — necesita atención de un agente.',
    ).catch(() => {});
  }

  private async saveActivityMessage(tenantId: string, conversationId: string, body: string) {
    const [msg] = await this.db.query(
      `INSERT INTO messages
         (tenant_id, conversation_id, body, content_type, direction, sender_type, is_private, created_at, updated_at)
       VALUES ($1,$2,$3,'activity','outbound','system',false,NOW(),NOW()) RETURNING *`,
      [tenantId, conversationId, body],
    ).catch(() => [null]);
    if (msg) {
      this.notifications.emit({
        tenantId, type: 'message_created',
        payload: { conversationId, message: msg },
      });
    }
  }

  private async saveBotMessage(tenantId: string, conversationId: string, body: string) {
    // Append the bot's signature (if configured) so the customer sees who is writing.
    let finalBody = body;
    try {
      const [row] = await this.db.query(
        `SELECT b.signature FROM ai_chatbot_sessions s
           JOIN ai_chatbots b ON b.id = s.chatbot_id
          WHERE s.conversation_id = $1 AND s.status = 'active'
          ORDER BY s.created_at DESC LIMIT 1`,
        [conversationId],
      );
      const sig = String(row?.signature ?? '').trim();
      if (sig && body && !String(body).trimEnd().endsWith(sig)) finalBody = `${body}\n\n${sig}`;
    } catch { /* signature is best-effort */ }

    const [msg] = await this.db.query(
      `INSERT INTO messages
         (tenant_id, conversation_id, body, content_type, direction, sender_type, is_private, created_at, updated_at)
       VALUES ($1,$2,$3,'text','outbound','bot',false,NOW(),NOW()) RETURNING *`,
      [tenantId, conversationId, finalBody],
    );
    await this.db.query(
      `UPDATE conversations SET last_message_at=NOW(), updated_at=NOW() WHERE id=$1`, [conversationId]);
    this.notifications.emit({
      tenantId, type: 'message_created',
      payload: { conversationId, message: msg },
    });
    await this.deliverOutbound(conversationId, tenantId, finalBody, msg.id).catch((e) =>
      this.logger.error(`[bot deliverOutbound] ${e.message}`));
  }

  private async deliverOutbound(conversationId: string, tenantId: string, text: string, messageId?: string) {
    if (!text) return;
    const [conv] = await this.db.query(
      `SELECT c.channel_type, c.connection_id, c.external_id, c.subject,
              cc.channel_type AS conn_channel_type, cc.credentials,
              (SELECT email FROM contacts ct WHERE ct.id = c.contact_id) AS contact_email
       FROM conversations c
       LEFT JOIN channel_connections cc ON cc.id = c.connection_id
       WHERE c.id=$1 AND c.tenant_id=$2 LIMIT 1`,
      [conversationId, tenantId],
    );
    if (!conv) return;
    // Prefer the actual connection's channel type — conversation.channel_type may be stale/default
    const channelType = conv.conn_channel_type ?? conv.channel_type;
    switch (channelType) {
      case 'whatsapp_web': {
        if (!conv.external_id || !conv.connection_id) return;
        // Safety: never send an uploaded-file path as text (deliver as media instead).
        if (/^\/uploads\/\S+/.test(text)) {
          const [fileUrl, , cap] = text.split('|');
          const ext = (fileUrl.split('.').pop() ?? '').toLowerCase();
          const ct = /^(jpe?g|png|gif|webp|bmp|heic)$/.test(ext) ? 'image'
            : /^(mp3|ogg|oga|m4a|wav|opus|aac)$/.test(ext) ? 'audio'
            : /^(mp4|mov|avi|webm|3gp)$/.test(ext) ? 'video' : 'file';
          const fid = await this.waSvc.sendFile(conv.connection_id, conv.external_id, fileUrl, ct, cap || undefined);
          if (fid && messageId && typeof fid === 'string') {
            await this.db.query(`UPDATE messages SET external_id=$1 WHERE id=$2`, [fid, messageId]).catch(() => {});
          }
          break;
        }
        const waId = await this.waSvc.sendMessage(conv.connection_id, conv.external_id, text);
        if (!waId) this.logger.warn(`[bot] WA session not connected for ${conversationId}`);
        else if (messageId && typeof waId === 'string') {
          await this.db.query(`UPDATE messages SET external_id=$1 WHERE id=$2`, [waId, messageId]).catch(() => {});
        }
        break;
      }
      case 'telegram': {
        const creds = conv.credentials ?? {};
        if (!conv.external_id || !creds.botToken) return;
        await (globalThis as any).fetch(
          `https://api.telegram.org/bot${creds.botToken}/sendMessage`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: conv.external_id, text }),
            signal: AbortSignal.timeout(8000) },
        ).catch(() => {});
        break;
      }
      case 'whatsapp': {
        const creds = conv.credentials ?? {};
        if (!creds.phoneNumberId || !creds.accessToken || !conv.external_id) return;
        await (globalThis as any).fetch(
          `https://graph.facebook.com/v19.0/${creds.phoneNumberId}/messages`,
          { method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.accessToken}` },
            body: JSON.stringify({ messaging_product: 'whatsapp', to: conv.external_id, type: 'text', text: { body: text } }),
            signal: AbortSignal.timeout(8000) },
        ).catch(() => {});
        break;
      }
      case 'facebook':
      case 'instagram': {
        const creds = conv.credentials ?? {};
        const recipientId = conv.external_id;
        const token = creds.accessToken;
        if (!recipientId || !token) return;
        await (globalThis as any).fetch(
          `https://graph.facebook.com/v19.0/me/messages?access_token=${token}`,
          { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipient: { id: recipientId }, message: { text } }),
            signal: AbortSignal.timeout(8000) },
        ).catch(() => {});
        break;
      }
      case 'email': {
        const toEmail = conv.external_id || conv.contact_email;
        let creds = conv.credentials ?? {};
        if (!creds.host) {
          const [ec] = await this.db.query(
            `SELECT id, credentials FROM channel_connections
              WHERE tenant_id=$1 AND channel_type='email' AND is_active=true
                AND (credentials->>'host') IS NOT NULL AND (credentials->>'host') != ''
              ORDER BY updated_at DESC LIMIT 1`,
            [tenantId],
          );
          if (ec?.credentials) {
            creds = ec.credentials;
            await this.db.query(`UPDATE conversations SET connection_id=$1 WHERE id=$2 AND connection_id IS NULL`, [ec.id, conversationId]).catch(() => {});
          }
        }
        if (!toEmail || !creds.host) {
          this.logger.warn(`[bot email] cannot send: to=${toEmail ?? 'null'} host=${creds.host ?? 'null'} conv=${conversationId}`);
          return;
        }
        const nodemailer = await import('nodemailer');
        const secure = String(creds.encryption ?? '').toUpperCase() === 'SSL' || Number(creds.port) === 465;
        const transport = nodemailer.createTransport({
          host: String(creds.host).trim(),
          port: Number(creds.port) || 587,
          secure,
          auth: creds.user ? { user: String(creds.user).trim(), pass: String(creds.password ?? '') } : undefined,
          tls: { rejectUnauthorized: false },
          connectionTimeout: 10000, greetingTimeout: 8000, socketTimeout: 15000,
        });
        const fromName = creds.fromName || 'Soporte';
        const fromAddr = String(creds.user || '').trim();
        const baseSubject = conv.subject && conv.subject !== '(sin asunto)' ? conv.subject : 'Mensaje';
        const subject = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`;
        const [lastIn] = await this.db.query(
          `SELECT external_id FROM messages WHERE conversation_id=$1 AND direction='inbound' AND external_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
          [conversationId],
        );
        const threadRefs = lastIn?.external_id ? { inReplyTo: lastIn.external_id, references: lastIn.external_id } : {};
        try {
          const info = await transport.sendMail({
            from: fromAddr ? `${fromName} <${fromAddr}>` : fromName,
            to: toEmail,
            subject,
            text,
            html: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>'),
            ...threadRefs,
          });
          if (messageId && info?.messageId) {
            await this.db.query(`UPDATE messages SET external_id=$1 WHERE id=$2`, [info.messageId, messageId]).catch(() => {});
          }
        } finally {
          transport.close();
        }
        break;
      }
    }
  }

  // ── Improve system prompt using platform AI ────────────────────────────────

  async improveSystemPrompt(systemPrompt: string): Promise<string> {
    if (!systemPrompt?.trim()) return systemPrompt;
    const platformAI = await this.platformSettings.getAI();
    if (!platformAI?.apiKey) return systemPrompt;

    const instruction = `Mejora el siguiente System Prompt para un chatbot de atención al cliente empresarial.
Hazlo más claro, específico y efectivo. Mantén el idioma y el propósito original.
Añade estructura con numeración o viñetas si no la tiene.
No cambies la personalidad ni el objetivo del bot.
Responde SOLO con el prompt mejorado, sin explicaciones adicionales.

System Prompt original:
${systemPrompt}`;

    try {
      if (platformAI.provider === 'openai') {
        const res = await axios.post(
          'https://api.openai.com/v1/chat/completions',
          { model: platformAI.model ?? 'gpt-4o-mini', messages: [{ role: 'user', content: instruction }], temperature: 0.3, max_tokens: 1000 },
          { headers: { Authorization: `Bearer ${platformAI.apiKey}` }, timeout: 20000 },
        );
        return res.data.choices?.[0]?.message?.content ?? systemPrompt;
      }
      if (platformAI.provider === 'anthropic') {
        const res = await axios.post(
          'https://api.anthropic.com/v1/messages',
          { model: platformAI.model ?? 'claude-haiku-4-5-20251001', messages: [{ role: 'user', content: instruction }], max_tokens: 1000 },
          { headers: { 'x-api-key': platformAI.apiKey, 'anthropic-version': '2023-06-01' }, timeout: 20000 },
        );
        return res.data.content?.[0]?.text ?? systemPrompt;
      }
      if (platformAI.provider === 'gemini') {
        const res = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${platformAI.model ?? 'gemini-1.5-flash'}:generateContent?key=${platformAI.apiKey}`,
          { contents: [{ parts: [{ text: instruction }] }] },
          { timeout: 20000 },
        );
        return res.data.candidates?.[0]?.content?.parts?.[0]?.text ?? systemPrompt;
      }
    } catch (e: any) {
      this.logger.warn(`[improveSystemPrompt] AI call failed: ${e.message}`);
    }
    return systemPrompt;
  }
}
