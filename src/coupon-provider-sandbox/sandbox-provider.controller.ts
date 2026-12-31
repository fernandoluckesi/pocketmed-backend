import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { randomBytes } from 'crypto';
import { Public } from '../auth/decorators/public.decorator';
import { SandboxCreateOrderDto, SandboxMerchantRedeemDto } from './sandbox.dto';
import { SandboxProviderService } from './sandbox-provider.service';

/**
 * SANDBOX COUPON PROVIDER — public HTTP API of the simulated provider. Not a
 * Hispora endpoint: it has its own auth (API key / merchant key), not our JWT.
 */
@ApiExcludeController()
@Public()
@Controller('sandbox/coupon-provider/v1')
export class SandboxProviderController {
  constructor(private readonly sandbox: SandboxProviderService) {}

  private requestId(res: Response) {
    res.setHeader('X-Request-Id', `req_${randomBytes(8).toString('hex')}`);
  }

  @Get('catalog')
  async catalog(@Headers('authorization') auth: string, @Res({ passthrough: true }) res: Response) {
    this.requestId(res);
    this.sandbox.authenticateClient(auth);
    await this.sandbox.chaos();
    return this.sandbox.catalog();
  }

  @Post('orders')
  @HttpCode(201)
  async createOrder(
    @Headers('authorization') auth: string,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body() body: SandboxCreateOrderDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    const clientId = this.sandbox.authenticateClient(auth);
    await this.sandbox.chaos();
    const { replayed, order } = await this.sandbox.createOrder(clientId, idempotencyKey, body);
    if (replayed) {
      res.status(200);
      res.setHeader('Idempotent-Replayed', 'true');
    }
    return order;
  }

  @Get('orders')
  async searchOrders(
    @Headers('authorization') auth: string,
    @Query('externalReference') externalReference: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    const clientId = this.sandbox.authenticateClient(auth);
    return this.sandbox.searchOrders(clientId, externalReference);
  }

  @Get('orders/:id')
  async getOrder(
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    const clientId = this.sandbox.authenticateClient(auth);
    return this.sandbox.getOrder(clientId, id);
  }

  @Get('vouchers/:id')
  async getVoucher(
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    const clientId = this.sandbox.authenticateClient(auth);
    return this.sandbox.getVoucher(clientId, id);
  }

  @Post('vouchers/:id/cancel')
  @HttpCode(200)
  async cancelVoucher(
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    const clientId = this.sandbox.authenticateClient(auth);
    await this.sandbox.chaos();
    return this.sandbox.cancelVoucher(clientId, id);
  }

  /** Simulated store checkout (merchant POS integration). */
  @Post('merchant/redemptions')
  @HttpCode(200)
  async merchantRedeem(
    @Headers('x-merchant-key') merchantKey: string,
    @Body() body: SandboxMerchantRedeemDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requestId(res);
    this.sandbox.authenticateMerchant(merchantKey);
    return this.sandbox.merchantRedeem(body);
  }
}
