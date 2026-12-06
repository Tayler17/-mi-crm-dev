import { Controller, Post, Body, UseGuards, Request, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AiAgentService } from './ai-agent.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantId } from '../../common/decorators/tenant.decorator';

@Controller('ai-agent')
@UseGuards(JwtAuthGuard)
export class AiAgentController {
  constructor(private readonly svc: AiAgentService) {}

  /** Business AI Assistant: send the conversation history, get the agent's reply + actions. */
  @Post('chat')
  chat(
    @Body() dto: { messages?: { role: 'user' | 'assistant'; content: string }[] },
    @TenantId() tenantId: string,
    @Request() req: any,
  ) {
    return this.svc.chat(tenantId, req?.user?.role, dto?.messages ?? []);
  }

  /** Streaming variant (Server-Sent Events): text deltas as they arrive + action/done/error. */
  @Post('chat/stream')
  async chatStream(
    @Body() dto: { messages?: { role: 'user' | 'assistant'; content: string }[] },
    @TenantId() tenantId: string,
    @Request() req: any,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // tell nginx not to buffer the stream
    res.flushHeaders?.();
    const emit = (event: { type: string; [k: string]: any }) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        (res as any).flush?.(); // flush past the compression middleware if present
      } catch {}
    };
    try {
      await this.svc.chatStream(tenantId, req?.user?.role, dto?.messages ?? [], emit);
    } catch (e: any) {
      emit({ type: 'error', error: e?.message || 'error' });
      emit({ type: 'done', actions: [] });
    } finally {
      res.end();
    }
  }
}
