import { Module } from '@nestjs/common';
import { AiAgentService } from './ai-agent.service';
import { AiAgentController } from './ai-agent.controller';
import { SettingsModule } from '../settings/settings.module';
import { ConnectionsModule } from '../connections/connections.module';
import { InvoicesModule } from '../invoices/invoices.module';

@Module({
  imports: [SettingsModule, ConnectionsModule, InvoicesModule],
  controllers: [AiAgentController],
  providers: [AiAgentService],
})
export class AiAgentModule {}
