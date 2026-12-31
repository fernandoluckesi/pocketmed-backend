import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CouponProviderLog } from '../entities/coupon-provider-log.entity';
import { CouponRedemptionEvent } from '../entities/coupon-redemption-event.entity';
import { CouponRedemption } from '../entities/coupon-redemption.entity';
import { CouponWebhookEvent } from '../entities/coupon-webhook-event.entity';
import { RewardOffer } from '../entities/reward-offer.entity';
import { FraudEvent } from '../entities/fraud-event.entity';
import { FraudReview } from '../entities/fraud-review.entity';
import { PointsTransaction } from '../entities/points-transaction.entity';
import { RewardCampaign } from '../entities/reward-campaign.entity';
import { RewardRule } from '../entities/reward-rule.entity';
import { RewardWallet } from '../entities/reward-wallet.entity';
import { CouponProviderClient } from './coupons/coupon-provider.client';
import { CouponsAdminController } from './coupons/coupons-admin.controller';
import { CouponsAdminService } from './coupons/coupons-admin.service';
import { CouponsController, CouponWebhooksController } from './coupons/coupons.controller';
import { CouponsService } from './coupons/coupons.service';
import { RewardsAdminController } from './rewards-admin.controller';
import { RewardsAdminService } from './rewards-admin.service';
import { RewardsEligibilityService } from './rewards-eligibility.service';
import { RewardsRiskService } from './rewards-risk.service';
import { RewardsController } from './rewards.controller';
import { RewardsService } from './rewards.service';

/** Hispora Benefícios — docs: archives/docs/features/benefits-program/. */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      RewardCampaign,
      RewardRule,
      RewardWallet,
      PointsTransaction,
      FraudEvent,
      FraudReview,
      RewardOffer,
      CouponRedemption,
      CouponRedemptionEvent,
      CouponProviderLog,
      CouponWebhookEvent,
    ]),
  ],
  controllers: [
    RewardsController,
    RewardsAdminController,
    CouponsController,
    CouponWebhooksController,
    CouponsAdminController,
  ],
  providers: [
    RewardsService,
    RewardsEligibilityService,
    RewardsRiskService,
    RewardsAdminService,
    CouponProviderClient,
    CouponsService,
    CouponsAdminService,
  ],
  exports: [RewardsService],
})
export class RewardsModule {}
