import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  AdminTransactionsQueryDto,
  FraudEventsQueryDto,
  ManualAdjustmentDto,
  ReverseTransactionDto,
  ReviewFraudEventDto,
  UpdateCampaignDto,
  UpdateRuleDto,
  UpdateWalletDto,
} from './dto/rewards.dto';
import { RewardsAdminService } from './rewards-admin.service';

/** Hispora Benefícios — backoffice management (rules, campaigns, ledger, fraud review). */
@ApiTags('Backoffice - Rewards')
@Controller('backoffice/rewards')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('backoffice')
@ApiBearerAuth('JWT-auth')
export class RewardsAdminController {
  constructor(private readonly admin: RewardsAdminService) {}

  @Get('campaigns')
  campaigns() {
    return this.admin.listCampaigns();
  }

  @Patch('campaigns/:id')
  @ApiOperation({ summary: 'Altera status, período ou tetos (versão +1, auditado)' })
  updateCampaign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCampaignDto,
    @CurrentUser() user: any,
  ) {
    return this.admin.updateCampaign(id, dto, user.userId);
  }

  @Get('rules')
  rules() {
    return this.admin.listRules();
  }

  @Patch('rules/:code')
  @ApiOperation({ summary: 'Altera pontos/limites de uma regra (versão +1, auditado)' })
  updateRule(@Param('code') code: string, @Body() dto: UpdateRuleDto, @CurrentUser() user: any) {
    return this.admin.updateRule(code, dto, user.userId);
  }

  @Get('transactions')
  transactions(@Query() q: AdminTransactionsQueryDto) {
    return this.admin.listTransactions(q);
  }

  @Post('transactions/:id/reverse')
  @ApiOperation({ summary: 'Estorna um crédito aprovado (transação inversa vinculada)' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseTransactionDto,
    @CurrentUser() user: any,
  ) {
    return this.admin.reverseTransaction(id, dto, user.userId);
  }

  @Post('adjustments')
  @ApiOperation({ summary: 'Crédito ou débito manual com justificativa' })
  adjust(@Body() dto: ManualAdjustmentDto, @CurrentUser() user: any) {
    return this.admin.manualAdjustment(dto, user.userId);
  }

  @Patch('wallets/:patientId')
  @ApiOperation({ summary: 'Suspende ou reativa a participação de um paciente' })
  updateWallet(
    @Param('patientId', ParseUUIDPipe) patientId: string,
    @Body() dto: UpdateWalletDto,
    @CurrentUser() user: any,
  ) {
    return this.admin.updateWallet(patientId, dto, user.userId);
  }

  @Get('fraud-events')
  fraudEvents(@Query() q: FraudEventsQueryDto) {
    return this.admin.listFraudEvents(q);
  }

  @Get('fraud-events/:id')
  fraudEvent(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.getFraudEvent(id);
  }

  @Post('fraud-events/:id/review')
  @ApiOperation({ summary: 'Decide um evento suspeito (justificativa obrigatória)' })
  review(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewFraudEventDto,
    @CurrentUser() user: any,
  ) {
    return this.admin.reviewFraudEvent(id, dto, user.userId);
  }

  @Get('reports')
  reports() {
    return this.admin.reports();
  }
}
