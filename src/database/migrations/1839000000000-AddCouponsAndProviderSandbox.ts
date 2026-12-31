import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hispora Benefícios — phase 4: coupons.
 * Docs: archives/docs/features/benefits-program/benefits-program-tecnico.md
 *
 * Hispora side:
 * - reward_offers:             catalog (points cost, our stock, per-user limit).
 * - coupon_redemptions:        each coupon bought with points (our source of truth).
 * - coupon_redemption_events:  append-only timeline per coupon.
 * - coupon_provider_logs:      every provider API call / webhook (sanitized).
 * - coupon_webhook_events:     inbound webhooks, unique per provider event id.
 *
 * Simulated provider ("sandbox", its own tables, reached only over HTTP):
 * - sandbox_cp_products / _orders / _vouchers / _webhook_deliveries.
 *
 * Seeds: 3 offers (400/700/1200 points → R$ 5/7/12, fictional sandbox
 * partners) and the matching sandbox products. Idempotent throughout.
 */
export class AddCouponsAndProviderSandbox1839000000000 implements MigrationInterface {
  name = 'AddCouponsAndProviderSandbox1839000000000';

  private async tableExists(qr: QueryRunner, table: string): Promise<boolean> {
    const rows = await qr.query(
      `SELECT COUNT(*) AS c FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [table],
    );
    return Number(rows[0].c) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const create = async (table: string, sql: string) => {
      if (!(await this.tableExists(queryRunner, table))) await queryRunner.query(sql);
    };

    await create(
      'reward_offers',
      `CREATE TABLE \`reward_offers\` (
        \`id\` varchar(36) NOT NULL,
        \`code\` varchar(60) NOT NULL,
        \`title\` varchar(120) NOT NULL,
        \`description\` varchar(255) NULL,
        \`partnerName\` varchar(120) NOT NULL,
        \`category\` varchar(40) NOT NULL DEFAULT 'pharmacy',
        \`pointsCost\` int NOT NULL,
        \`faceValueCents\` int NOT NULL,
        \`minPurchaseCents\` int NULL,
        \`providerSku\` varchar(60) NOT NULL,
        \`partnerFundedPercent\` int NOT NULL DEFAULT 0,
        \`stockLimit\` int NULL,
        \`issuedCount\` int NOT NULL DEFAULT 0,
        \`maxPerUserPer30Days\` int NOT NULL DEFAULT 2,
        \`validityDays\` int NOT NULL DEFAULT 30,
        \`terms\` text NULL,
        \`active\` tinyint NOT NULL DEFAULT 1,
        \`sortOrder\` int NOT NULL DEFAULT 0,
        \`startsAt\` datetime NULL,
        \`endsAt\` datetime NULL,
        \`version\` int NOT NULL DEFAULT 1,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_reward_offers_code\` (\`code\`)
      ) ENGINE=InnoDB`,
    );

    await create(
      'coupon_redemptions',
      `CREATE TABLE \`coupon_redemptions\` (
        \`id\` varchar(36) NOT NULL,
        \`patientId\` varchar(36) NOT NULL,
        \`walletId\` varchar(36) NOT NULL,
        \`offerId\` varchar(36) NOT NULL,
        \`offerCode\` varchar(60) NOT NULL,
        \`offerTitle\` varchar(120) NOT NULL,
        \`partnerName\` varchar(120) NOT NULL,
        \`pointsCost\` int NOT NULL,
        \`faceValueCents\` int NOT NULL,
        \`minPurchaseCents\` int NULL,
        \`partnerFundedPercent\` int NOT NULL DEFAULT 0,
        \`hisporaCostCents\` int NOT NULL DEFAULT 0,
        \`provider\` varchar(40) NOT NULL,
        \`providerSku\` varchar(60) NOT NULL,
        \`providerOrderId\` varchar(64) NULL,
        \`providerVoucherId\` varchar(64) NULL,
        \`code\` varchar(64) NULL,
        \`pin\` varchar(16) NULL,
        \`status\` enum('processing','issued','redeemed','expired','cancelled','failed') NOT NULL DEFAULT 'processing',
        \`failureCode\` varchar(60) NULL,
        \`failureMessage\` varchar(255) NULL,
        \`attempts\` int NOT NULL DEFAULT 0,
        \`nextAttemptAt\` datetime NULL,
        \`debitTransactionId\` varchar(36) NULL,
        \`refundTransactionId\` varchar(36) NULL,
        \`issuedAt\` datetime NULL,
        \`expiresAt\` datetime NULL,
        \`redeemedAt\` datetime NULL,
        \`redeemedMerchant\` varchar(120) NULL,
        \`cancelledAt\` datetime NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        KEY \`IDX_coupon_redemptions_patient_created\` (\`patientId\`, \`createdAt\`),
        KEY \`IDX_coupon_redemptions_status_next\` (\`status\`, \`nextAttemptAt\`),
        KEY \`IDX_coupon_redemptions_offer\` (\`offerId\`),
        KEY \`IDX_coupon_redemptions_voucher\` (\`providerVoucherId\`),
        CONSTRAINT \`FK_coupon_redemptions_patient\` FOREIGN KEY (\`patientId\`)
          REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
      ) ENGINE=InnoDB`,
    );

    await create(
      'coupon_redemption_events',
      `CREATE TABLE \`coupon_redemption_events\` (
        \`id\` varchar(36) NOT NULL,
        \`redemptionId\` varchar(36) NOT NULL,
        \`type\` varchar(40) NOT NULL,
        \`actor\` varchar(20) NOT NULL,
        \`actorId\` varchar(36) NULL,
        \`message\` varchar(255) NOT NULL,
        \`data\` json NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        KEY \`IDX_coupon_events_redemption\` (\`redemptionId\`, \`createdAt\`),
        CONSTRAINT \`FK_coupon_events_redemption\` FOREIGN KEY (\`redemptionId\`)
          REFERENCES \`coupon_redemptions\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
      ) ENGINE=InnoDB`,
    );

    await create(
      'coupon_provider_logs',
      `CREATE TABLE \`coupon_provider_logs\` (
        \`id\` varchar(36) NOT NULL,
        \`provider\` varchar(40) NOT NULL,
        \`direction\` varchar(10) NOT NULL,
        \`method\` varchar(8) NOT NULL,
        \`path\` varchar(255) NOT NULL,
        \`statusCode\` int NULL,
        \`durationMs\` int NOT NULL DEFAULT 0,
        \`success\` tinyint NOT NULL,
        \`errorCode\` varchar(60) NULL,
        \`idempotencyKey\` varchar(100) NULL,
        \`redemptionId\` varchar(36) NULL,
        \`providerRequestId\` varchar(64) NULL,
        \`requestBody\` json NULL,
        \`responseBody\` json NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        KEY \`IDX_coupon_provider_logs_created\` (\`createdAt\`),
        KEY \`IDX_coupon_provider_logs_redemption\` (\`redemptionId\`)
      ) ENGINE=InnoDB`,
    );

    await create(
      'coupon_webhook_events',
      `CREATE TABLE \`coupon_webhook_events\` (
        \`id\` varchar(36) NOT NULL,
        \`provider\` varchar(40) NOT NULL,
        \`providerEventId\` varchar(64) NOT NULL,
        \`type\` varchar(40) NOT NULL,
        \`redemptionId\` varchar(36) NULL,
        \`status\` varchar(20) NOT NULL DEFAULT 'received',
        \`processingError\` varchar(255) NULL,
        \`payload\` json NULL,
        \`receivedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`processedAt\` datetime NULL,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_coupon_webhook_events_event\` (\`providerEventId\`)
      ) ENGINE=InnoDB`,
    );

    // ── Simulated provider ────────────────────────────────────────────────────
    await create(
      'sandbox_cp_products',
      `CREATE TABLE \`sandbox_cp_products\` (
        \`sku\` varchar(60) NOT NULL,
        \`name\` varchar(120) NOT NULL,
        \`merchantName\` varchar(120) NOT NULL,
        \`faceValueCents\` int NOT NULL,
        \`minPurchaseCents\` int NULL,
        \`currency\` varchar(3) NOT NULL DEFAULT 'BRL',
        \`stock\` int NOT NULL,
        \`validityDays\` int NOT NULL DEFAULT 30,
        \`active\` tinyint NOT NULL DEFAULT 1,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`sku\`)
      ) ENGINE=InnoDB`,
    );

    await create(
      'sandbox_cp_orders',
      `CREATE TABLE \`sandbox_cp_orders\` (
        \`id\` varchar(40) NOT NULL,
        \`clientId\` varchar(40) NOT NULL,
        \`idempotencyKey\` varchar(100) NOT NULL,
        \`requestHash\` char(64) NOT NULL,
        \`externalReference\` varchar(100) NULL,
        \`customerReference\` varchar(64) NULL,
        \`sku\` varchar(60) NOT NULL,
        \`status\` varchar(20) NOT NULL,
        \`amountCents\` int NOT NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_sandbox_cp_orders_idem\` (\`clientId\`, \`idempotencyKey\`),
        KEY \`IDX_sandbox_cp_orders_ref\` (\`clientId\`, \`externalReference\`)
      ) ENGINE=InnoDB`,
    );

    await create(
      'sandbox_cp_vouchers',
      `CREATE TABLE \`sandbox_cp_vouchers\` (
        \`id\` varchar(40) NOT NULL,
        \`orderId\` varchar(40) NOT NULL,
        \`clientId\` varchar(40) NOT NULL,
        \`sku\` varchar(60) NOT NULL,
        \`code\` varchar(32) NOT NULL,
        \`pin\` varchar(8) NOT NULL,
        \`faceValueCents\` int NOT NULL,
        \`minPurchaseCents\` int NULL,
        \`status\` varchar(20) NOT NULL DEFAULT 'active',
        \`expiresAt\` datetime NOT NULL,
        \`redeemedAt\` datetime NULL,
        \`redeemedMerchantId\` varchar(60) NULL,
        \`purchaseAmountCents\` int NULL,
        \`cancelledAt\` datetime NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_sandbox_cp_vouchers_code\` (\`code\`),
        KEY \`IDX_sandbox_cp_vouchers_order\` (\`orderId\`),
        KEY \`IDX_sandbox_cp_vouchers_status_exp\` (\`status\`, \`expiresAt\`)
      ) ENGINE=InnoDB`,
    );

    await create(
      'sandbox_cp_webhook_deliveries',
      `CREATE TABLE \`sandbox_cp_webhook_deliveries\` (
        \`id\` varchar(40) NOT NULL,
        \`clientId\` varchar(40) NOT NULL,
        \`type\` varchar(40) NOT NULL,
        \`payload\` json NOT NULL,
        \`status\` varchar(20) NOT NULL DEFAULT 'pending',
        \`attempts\` int NOT NULL DEFAULT 0,
        \`nextAttemptAt\` datetime NULL,
        \`lastStatusCode\` int NULL,
        \`lastError\` varchar(255) NULL,
        \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`deliveredAt\` datetime NULL,
        PRIMARY KEY (\`id\`),
        KEY \`IDX_sandbox_cp_deliveries_due\` (\`status\`, \`nextAttemptAt\`)
      ) ENGINE=InnoDB`,
    );

    // ── Seeds ─────────────────────────────────────────────────────────────────
    // [sku, name, merchant, faceCents, minPurchaseCents, stock, validityDays]
    const products: [string, string, string, number, number, number, number][] = [
      ['SBX-FARMA-500', 'Vale-desconto R$ 5', 'Farmácia Parceira (sandbox)', 500, 2500, 500, 30],
      ['SBX-FARMA-700', 'Vale-desconto R$ 7', 'Farmácia Parceira (sandbox)', 700, 3500, 500, 30],
      [
        'SBX-BEMESTAR-1200',
        'Vale-desconto R$ 12',
        'Loja Bem-estar Parceira (sandbox)',
        1200,
        6000,
        300,
        45,
      ],
    ];
    for (const [sku, name, merchant, face, min, stock, validity] of products) {
      await queryRunner.query(
        `INSERT IGNORE INTO \`sandbox_cp_products\`
          (\`sku\`, \`name\`, \`merchantName\`, \`faceValueCents\`, \`minPurchaseCents\`, \`stock\`, \`validityDays\`)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sku, name, merchant, face, min, stock, validity],
      );
    }

    // [code, title, description, partner, category, points, face, min, sku, partner%, stock, perUser30d, validity, sort]
    const offers: [
      string,
      string,
      string,
      string,
      string,
      number,
      number,
      number,
      string,
      number,
      number,
      number,
      number,
      number,
    ][] = [
      [
        'cupom-farmacia-5',
        'R$ 5 de desconto na farmácia',
        'Desconto em compras a partir de R$ 25 na farmácia parceira.',
        'Farmácia Parceira (sandbox)',
        'pharmacy',
        400,
        500,
        2500,
        'SBX-FARMA-500',
        70,
        100,
        2,
        30,
        1,
      ],
      [
        'cupom-farmacia-7',
        'R$ 7 de desconto na farmácia',
        'Desconto em compras a partir de R$ 35 na farmácia parceira.',
        'Farmácia Parceira (sandbox)',
        'pharmacy',
        700,
        700,
        3500,
        'SBX-FARMA-700',
        70,
        100,
        2,
        30,
        2,
      ],
      [
        'cupom-bem-estar-12',
        'R$ 12 em produtos de bem-estar',
        'Desconto em compras a partir de R$ 60 na loja de bem-estar parceira.',
        'Loja Bem-estar Parceira (sandbox)',
        'wellness',
        1200,
        1200,
        6000,
        'SBX-BEMESTAR-1200',
        50,
        50,
        1,
        45,
        3,
      ],
    ];
    const terms =
      'Cupom de uso único, pessoal e intransferível. Válido apenas na rede parceira indicada, ' +
      'dentro da validade e com valor mínimo de compra. Não é trocado por dinheiro nem devolve troco. ' +
      'Pontos usados em um cupom vencido não são devolvidos. Ambiente de testes: parceiro simulado.';
    for (const o of offers) {
      await queryRunner.query(
        `INSERT IGNORE INTO \`reward_offers\`
          (\`id\`, \`code\`, \`title\`, \`description\`, \`partnerName\`, \`category\`, \`pointsCost\`,
           \`faceValueCents\`, \`minPurchaseCents\`, \`providerSku\`, \`partnerFundedPercent\`,
           \`stockLimit\`, \`maxPerUserPer30Days\`, \`validityDays\`, \`sortOrder\`, \`terms\`)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...o, terms],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'sandbox_cp_webhook_deliveries',
      'sandbox_cp_vouchers',
      'sandbox_cp_orders',
      'sandbox_cp_products',
      'coupon_webhook_events',
      'coupon_provider_logs',
      'coupon_redemption_events',
      'coupon_redemptions',
      'reward_offers',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
  }
}
