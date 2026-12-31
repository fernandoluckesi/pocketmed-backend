import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SandboxOrder } from './entities/sandbox-order.entity';
import { SandboxProduct } from './entities/sandbox-product.entity';
import { SandboxVoucher } from './entities/sandbox-voucher.entity';
import { SandboxWebhookDelivery } from './entities/sandbox-webhook-delivery.entity';
import { SandboxProviderController } from './sandbox-provider.controller';
import { SandboxProviderService } from './sandbox-provider.service';

/** Simulated external coupon provider. Hispora talks to it only over HTTP. */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      SandboxProduct,
      SandboxOrder,
      SandboxVoucher,
      SandboxWebhookDelivery,
    ]),
  ],
  controllers: [SandboxProviderController],
  providers: [SandboxProviderService],
})
export class SandboxProviderModule {}
