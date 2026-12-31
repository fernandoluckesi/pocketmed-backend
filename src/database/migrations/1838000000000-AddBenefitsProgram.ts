import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hispora Benefícios (points program) — phases 1–3.
 * Docs: archives/docs/features/benefits-program/benefits-program-tecnico.md
 *
 * - reward_campaigns:     period + global caps (seeded: `hispora-beneficios`).
 * - reward_rules:         points/limits per action, editable from the
 *                         backoffice (seeded with the initial rules).
 * - reward_wallets:       balance cache per patient.
 * - points_transactions:  immutable ledger; unique idempotencyKey is what
 *                         makes a grant happen at most once.
 * - fraud_events / fraud_reviews: risk-engine flags and human decisions.
 *
 * Economy (pilot): ~100 pts welcome bonus, recurring ≤ 50/week, weekly
 * challenge 50, first-week challenge 150, second-week challenge 150 →
 * first coupon (400 pts) in ~1–2 weeks.
 * Coupons/partners live in 1839000000000-AddCouponsAndProviderSandbox.
 * Idempotent throughout, like the other migrations.
 */
export class AddBenefitsProgram1838000000000 implements MigrationInterface {
  name = 'AddBenefitsProgram1838000000000';

  private async tableExists(qr: QueryRunner, table: string): Promise<boolean> {
    const rows = await qr.query(
      `SELECT COUNT(*) AS c FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [table],
    );
    return Number(rows[0].c) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.tableExists(queryRunner, 'reward_campaigns'))) {
      await queryRunner.query(`
        CREATE TABLE \`reward_campaigns\` (
          \`id\` varchar(36) NOT NULL,
          \`code\` varchar(60) NOT NULL,
          \`name\` varchar(120) NOT NULL,
          \`description\` text NULL,
          \`status\` enum('draft','active','ended') NOT NULL DEFAULT 'draft',
          \`startsAt\` datetime NOT NULL,
          \`endsAt\` datetime NULL,
          \`dailyRecurringCap\` int NOT NULL DEFAULT 10,
          \`weeklyRecurringCap\` int NOT NULL DEFAULT 100,
          \`maxParticipants\` int NULL,
          \`terms\` text NULL,
          \`version\` int NOT NULL DEFAULT 1,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_reward_campaigns_code\` (\`code\`)
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'reward_rules'))) {
      await queryRunner.query(`
        CREATE TABLE \`reward_rules\` (
          \`id\` varchar(36) NOT NULL,
          \`code\` varchar(60) NOT NULL,
          \`campaignId\` varchar(36) NULL,
          \`name\` varchar(120) NOT NULL,
          \`description\` varchar(255) NULL,
          \`kind\` enum('one_time','daily','weekly') NOT NULL,
          \`points\` int NOT NULL,
          \`enabled\` tinyint NOT NULL DEFAULT 1,
          \`maxPerDay\` int NULL,
          \`maxPerWeek\` int NULL,
          \`maxPerCampaign\` int NULL,
          \`cooldownSeconds\` int NULL,
          \`requiresReview\` tinyint NOT NULL DEFAULT 0,
          \`validFrom\` datetime NULL,
          \`validUntil\` datetime NULL,
          \`version\` int NOT NULL DEFAULT 1,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_reward_rules_code\` (\`code\`),
          CONSTRAINT \`FK_reward_rules_campaign\` FOREIGN KEY (\`campaignId\`)
            REFERENCES \`reward_campaigns\`(\`id\`) ON DELETE SET NULL ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'reward_wallets'))) {
      await queryRunner.query(`
        CREATE TABLE \`reward_wallets\` (
          \`id\` varchar(36) NOT NULL,
          \`patientId\` varchar(36) NOT NULL,
          \`availablePoints\` int NOT NULL DEFAULT 0,
          \`pendingPoints\` int NOT NULL DEFAULT 0,
          \`lifetimeEarnedPoints\` int NOT NULL DEFAULT 0,
          \`lifetimeRedeemedPoints\` int NOT NULL DEFAULT 0,
          \`status\` enum('active','suspended') NOT NULL DEFAULT 'active',
          \`suspendedReason\` varchar(255) NULL,
          \`lastEvaluatedAt\` datetime NULL,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_reward_wallets_patient\` (\`patientId\`),
          CONSTRAINT \`FK_reward_wallets_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'points_transactions'))) {
      await queryRunner.query(`
        CREATE TABLE \`points_transactions\` (
          \`id\` varchar(36) NOT NULL,
          \`patientId\` varchar(36) NOT NULL,
          \`walletId\` varchar(36) NOT NULL,
          \`type\` enum('credit','debit','expiration','reversal','adjustment') NOT NULL,
          \`status\` enum('pending','approved','rejected','reversed') NOT NULL,
          \`points\` int NOT NULL,
          \`eventType\` varchar(60) NOT NULL,
          \`sourceEntityType\` varchar(40) NULL,
          \`sourceEntityId\` varchar(64) NULL,
          \`campaignId\` varchar(36) NULL,
          \`idempotencyKey\` varchar(191) NOT NULL,
          \`ruleVersion\` int NULL,
          \`ruleKind\` varchar(12) NULL,
          \`periodDay\` char(10) NULL,
          \`periodWeek\` char(8) NULL,
          \`riskScore\` int NOT NULL DEFAULT 0,
          \`riskStatus\` varchar(20) NOT NULL DEFAULT 'clear',
          \`description\` varchar(255) NOT NULL,
          \`metadata\` json NULL,
          \`reversalOfTransactionId\` varchar(36) NULL,
          \`actorId\` varchar(36) NULL,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`approvedAt\` datetime NULL,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_points_tx_idempotency\` (\`idempotencyKey\`),
          KEY \`IDX_points_tx_patient_created\` (\`patientId\`, \`createdAt\`),
          KEY \`IDX_points_tx_patient_day\` (\`patientId\`, \`periodDay\`),
          KEY \`IDX_points_tx_patient_week\` (\`patientId\`, \`periodWeek\`),
          KEY \`IDX_points_tx_event\` (\`eventType\`),
          KEY \`IDX_points_tx_campaign\` (\`campaignId\`),
          CONSTRAINT \`FK_points_tx_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION,
          CONSTRAINT \`FK_points_tx_wallet\` FOREIGN KEY (\`walletId\`)
            REFERENCES \`reward_wallets\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'fraud_events'))) {
      await queryRunner.query(`
        CREATE TABLE \`fraud_events\` (
          \`id\` varchar(36) NOT NULL,
          \`patientId\` varchar(36) NOT NULL,
          \`eventType\` varchar(60) NOT NULL,
          \`riskScore\` int NOT NULL,
          \`severity\` enum('low','medium','high','critical') NOT NULL,
          \`status\` enum('open','approved','rejected') NOT NULL DEFAULT 'open',
          \`ruleCode\` varchar(255) NOT NULL,
          \`description\` varchar(255) NOT NULL,
          \`relatedTransactionId\` varchar(36) NULL,
          \`metadataMinimized\` json NULL,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`resolvedAt\` datetime NULL,
          PRIMARY KEY (\`id\`),
          KEY \`IDX_fraud_events_status_created\` (\`status\`, \`createdAt\`),
          KEY \`IDX_fraud_events_patient\` (\`patientId\`),
          CONSTRAINT \`FK_fraud_events_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'fraud_reviews'))) {
      await queryRunner.query(`
        CREATE TABLE \`fraud_reviews\` (
          \`id\` varchar(36) NOT NULL,
          \`fraudEventId\` varchar(36) NOT NULL,
          \`reviewerUserId\` varchar(36) NOT NULL,
          \`decision\` enum('approve','reject','keep_pending') NOT NULL,
          \`reason\` text NOT NULL,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          KEY \`IDX_fraud_reviews_event\` (\`fraudEventId\`),
          CONSTRAINT \`FK_fraud_reviews_event\` FOREIGN KEY (\`fraudEventId\`)
            REFERENCES \`fraud_events\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    // ── Seed: default campaign ────────────────────────────────────────────────
    await queryRunner.query(`
      INSERT IGNORE INTO \`reward_campaigns\`
        (\`id\`, \`code\`, \`name\`, \`description\`, \`status\`, \`startsAt\`, \`dailyRecurringCap\`, \`weeklyRecurringCap\`)
      VALUES
        (UUID(), 'hispora-beneficios', 'Hispora Benefícios',
         'Programa contínuo de pontos por uso legítimo do Hispora.', 'active', DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY), 10, 100)
    `);
    const [campaign] = await queryRunner.query(
      "SELECT `id` FROM `reward_campaigns` WHERE `code` = 'hispora-beneficios'",
    );

    // ── Seed: initial rules (product defaults; editable in the backoffice) ───
    // [code, name, description, kind, points, enabled, maxPerDay, maxPerWeek, maxPerCampaign]
    const rules: [
      string,
      string,
      string,
      string,
      number,
      number,
      number | null,
      number | null,
      number | null,
    ][] = [
      [
        'email_verified',
        'Validar e-mail',
        'Confirme seu e-mail.',
        'one_time',
        20,
        1,
        null,
        null,
        1,
      ],
      [
        'phone_verified',
        'Validar telefone',
        'Confirme seu telefone.',
        'one_time',
        20,
        0,
        null,
        null,
        1,
      ],
      [
        'profile_completed',
        'Completar perfil',
        'Preencha nome, data de nascimento, gênero, telefone e CPF.',
        'one_time',
        60,
        1,
        null,
        null,
        1,
      ],
      [
        'first_dependent',
        'Adicionar um dependente',
        'Cadastre a primeira pessoa que você cuida.',
        'one_time',
        20,
        1,
        null,
        null,
        1,
      ],
      [
        'first_health_record',
        'Primeiro registro de cada tipo',
        'Faça o primeiro registro de água, sono, exercício e peso.',
        'one_time',
        10,
        1,
        null,
        null,
        4,
      ],
      [
        'health_reminder_configured',
        'Configurar lembrete de saúde',
        'Ative um lembrete de saúde.',
        'one_time',
        10,
        0,
        null,
        null,
        1,
      ],
      [
        'hydration_day',
        'Registrar água no dia',
        'Registre água em dias diferentes.',
        'daily',
        5,
        1,
        1,
        5,
        null,
      ],
      [
        'activity_day',
        'Registrar atividade física',
        'Registre pelo menos 10 minutos de atividade no dia.',
        'daily',
        5,
        1,
        1,
        5,
        null,
      ],
      [
        'weekly_consistency',
        'Semana consistente',
        'Registre sua saúde em 5 dias da semana.',
        'weekly',
        50,
        1,
        null,
        1,
        null,
      ],
      [
        'organization_challenge',
        'Desafio da primeira semana',
        'Complete o perfil, defina suas metas, faça seu primeiro registro e registre em 3 dias.',
        'one_time',
        150,
        1,
        null,
        null,
        1,
      ],
      [
        'continuity_challenge',
        'Desafio da segunda semana',
        'Conclua o desafio da primeira semana, registre em 7 dias diferentes e use 3 tipos de dado.',
        'one_time',
        150,
        1,
        null,
        null,
        1,
      ],
    ];
    for (const [
      code,
      name,
      description,
      kind,
      points,
      enabled,
      maxPerDay,
      maxPerWeek,
      maxPerCampaign,
    ] of rules) {
      await queryRunner.query(
        `INSERT IGNORE INTO \`reward_rules\`
          (\`id\`, \`code\`, \`campaignId\`, \`name\`, \`description\`, \`kind\`, \`points\`, \`enabled\`,
           \`maxPerDay\`, \`maxPerWeek\`, \`maxPerCampaign\`)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          code,
          campaign?.id ?? null,
          name,
          description,
          kind,
          points,
          enabled,
          maxPerDay,
          maxPerWeek,
          maxPerCampaign,
        ],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [
      'fraud_reviews',
      'fraud_events',
      'points_transactions',
      'reward_wallets',
      'reward_rules',
      'reward_campaigns',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
  }
}
