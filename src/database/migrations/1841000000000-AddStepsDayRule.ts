import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Steps: a day with ≥ 6,000 steps (Apple Saúde / Health Connect) earns the
 * same fixed points as the other daily activities (5), once a day, up to 5
 * days a week; more steps earn nothing extra. The day also counts for
 * Constância. Daily recurring cap goes 10 → 15 so water + activity + steps
 * fit. Idempotent.
 */
export class AddStepsDayRule1841000000000 implements MigrationInterface {
  name = 'AddStepsDayRule1841000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const [campaign] = await queryRunner.query(
      "SELECT `id` FROM `reward_campaigns` WHERE `code` = 'hispora-beneficios'",
    );
    await queryRunner.query(
      `INSERT IGNORE INTO \`reward_rules\`
        (\`id\`, \`code\`, \`campaignId\`, \`name\`, \`description\`, \`kind\`, \`points\`, \`enabled\`,
         \`maxPerDay\`, \`maxPerWeek\`, \`maxPerCampaign\`)
       VALUES (UUID(), 'steps_day', ?, 'Caminhar 6.000 passos',
        'Atinja pelo menos 6.000 passos no dia (Apple Saúde ou Health Connect).',
        'daily', 5, 1, 1, 5, NULL)`,
      [campaign?.id ?? null],
    );
    await queryRunner.query(
      "UPDATE `reward_campaigns` SET `dailyRecurringCap` = GREATEST(`dailyRecurringCap`, 15) WHERE `code` = 'hispora-beneficios'",
    );
    await queryRunner.query(
      'ALTER TABLE `reward_campaigns` ALTER COLUMN `dailyRecurringCap` SET DEFAULT 15',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DELETE FROM `reward_rules` WHERE `code` = 'steps_day'");
    await queryRunner.query(
      "UPDATE `reward_campaigns` SET `dailyRecurringCap` = 10 WHERE `code` = 'hispora-beneficios'",
    );
    await queryRunner.query(
      'ALTER TABLE `reward_campaigns` ALTER COLUMN `dailyRecurringCap` SET DEFAULT 10',
    );
  }
}
