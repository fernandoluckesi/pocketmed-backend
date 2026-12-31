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
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import {
  CancelRedemptionDto,
  ProviderLogsQueryDto,
  RedemptionsQueryDto,
  UpdateOfferDto,
} from './coupons.dto';
import { CouponsAdminService } from './coupons-admin.service';
import { CouponsService } from './coupons.service';

/** Hispora Benefícios — coupons in the backoffice. */
@ApiTags('Backoffice - Rewards')
@Controller('backoffice/rewards')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('backoffice')
@ApiBearerAuth('JWT-auth')
export class CouponsAdminController {
  constructor(
    private readonly admin: CouponsAdminService,
    private readonly coupons: CouponsService,
  ) {}

  @Get('offers')
  offers() {
    return this.admin.listOffers();
  }

  @Patch('offers/:id')
  @ApiOperation({
    summary: 'Altera custo, estoque, limites ou ativa/desativa um benefício (auditado)',
  })
  updateOffer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOfferDto,
    @CurrentUser() user: any,
  ) {
    return this.admin.updateOffer(id, dto, user.userId);
  }

  @Get('redemptions')
  redemptions(@Query() q: RedemptionsQueryDto) {
    return this.admin.listRedemptions(q);
  }

  @Get('redemptions/:id')
  @ApiOperation({ summary: 'Resgate com linha do tempo, chamadas ao parceiro e webhooks' })
  redemption(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.getRedemption(id);
  }

  @Post('redemptions/:id/cancel')
  @ApiOperation({ summary: 'Cancela no parceiro um cupom não usado e devolve os pontos' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelRedemptionDto,
    @CurrentUser() user: any,
  ) {
    return this.coupons.adminCancel(id, user.userId, dto.reason);
  }

  @Post('redemptions/:id/reconcile')
  @ApiOperation({ summary: 'Consulta o parceiro e aplica o estado real do cupom' })
  reconcile(@Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.adminReconcile(id);
  }

  @Get('coupons/report')
  report() {
    return this.admin.report();
  }

  @Get('coupons/provider-logs')
  providerLogs(@Query() q: ProviderLogsQueryDto) {
    return this.admin.listProviderLogs(q);
  }
}
