import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { Public } from '../../auth/decorators/public.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { THROTTLE_AUTH, THROTTLE_EMAIL } from '../../common/throttler.config';
import { CouponsService } from './coupons.service';

function patientId(user: any): string {
  if (user?.type !== 'patient' || !user?.userId) {
    throw new ForbiddenException('Disponível apenas para pacientes.');
  }
  return user.userId;
}

/** Hispora Benefícios — catalog and the patient's coupons. */
@ApiTags('Rewards')
@Controller('rewards')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
export class CouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Get('offers')
  @ApiOperation({ summary: 'Benefícios disponíveis e se o paciente pode resgatar cada um' })
  offers(@CurrentUser() user: any) {
    return this.coupons.listOffers(patientId(user));
  }

  @Post('offers/:id/redeem')
  @HttpCode(201)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @SkipThrottle({ [THROTTLE_EMAIL]: true, [THROTTLE_AUTH]: true })
  @ApiOperation({ summary: 'Troca pontos por um cupom (debita, emite no parceiro)' })
  redeem(@CurrentUser() user: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.redeem(patientId(user), id);
  }

  @Get('coupons')
  @ApiOperation({ summary: 'Cupons do paciente' })
  list(@CurrentUser() user: any) {
    return this.coupons.listCoupons(patientId(user));
  }

  @Get('coupons/:id')
  @ApiOperation({ summary: 'Detalhe do cupom (código e PIN enquanto válido)' })
  get(@CurrentUser() user: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.getCoupon(patientId(user), id);
  }

  @Post('coupons/:id/simulate-use')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @SkipThrottle({ [THROTTLE_EMAIL]: true, [THROTTLE_AUTH]: true })
  @ApiOperation({ summary: 'Sandbox: simula uma loja aceitando o cupom' })
  simulateUse(@CurrentUser() user: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.simulateUse(patientId(user), id);
  }
}

/** Provider → Hispora webhooks (signed; no JWT). */
@Controller('coupons/webhooks')
export class CouponWebhooksController {
  constructor(private readonly coupons: CouponsService) {}

  @Public()
  @Post('provider')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  provider(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-sandbox-signature') signature?: string,
    @Headers('x-sandbox-event-id') eventId?: string,
  ) {
    return this.coupons.handleWebhook(req.rawBody, signature, eventId);
  }
}
