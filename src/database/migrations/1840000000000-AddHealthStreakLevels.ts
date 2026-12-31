import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Constância: health-record streak ladder (5/7 → 20/30 → 120/182 → 240/365
 * days, points doubling each cycle). Replaces "Semana consistente", which is
 * disabled (kept for the ledger history). Base = points per goal day.
 * Idempotent.
 */
export class AddHealthStreakLevels1840000000000 implements MigrationInterface {
  name = 'AddHealthStreakLevels1840000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const [campaign] = await queryRunner.query(
      "SELECT `id` FROM `reward_campaigns` WHERE `code` = 'hispora-beneficios'",
    );
    await queryRunner.query(
      `INSERT IGNORE INTO \`reward_rules\`
        (\`id\`, \`code\`, \`campaignId\`, \`name\`, \`description\`, \`kind\`, \`points\`, \`enabled\`,
         \`maxPerDay\`, \`maxPerWeek\`, \`maxPerCampaign\`)
       VALUES (UUID(), 'health_streak', ?, 'Constância',
        'Níveis de dias com registro de saúde: 5 em 7 dias, 20 em 30, 120 em 182 e 240 em 365. A cada ciclo completo os pontos dobram.',
        'one_time', 1, 1, NULL, NULL, NULL)`,
      [campaign?.id ?? null],
    );
    await queryRunner.query(
      "UPDATE `reward_rules` SET `enabled` = 0 WHERE `code` = 'weekly_consistency'",
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DELETE FROM `reward_rules` WHERE `code` = 'health_streak'");
    await queryRunner.query(
      "UPDATE `reward_rules` SET `enabled` = 1 WHERE `code` = 'weekly_consistency'",
    );
  }
}
