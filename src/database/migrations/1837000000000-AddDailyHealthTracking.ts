import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * "Saúde do dia a dia" (roadmap Fase 1) moves from device-only storage to the
 * backend, so the data survives a phone change/reinstall and can later feed
 * reports and doctor sharing (Fase 3).
 *
 * - health_entries:        what the patient logs by hand (water, weight,
 *                          sleep, workouts). `clientId` is the id the app
 *                          generated offline; unique per patient so retried
 *                          syncs are idempotent.
 * - health_goals:          the patient's own daily goals (one row per patient).
 * - health_daily_metrics:  one snapshot per patient/day of what the phone or
 *                          watch measured (Apple Saúde / Health Connect).
 *                          Manual entries are NOT folded in here, so the two
 *                          sources never double count.
 * - appointments / exam_schedules `.patientAttendedAt`: the patient confirms
 *   they showed up. Appointments booked with outside doctors never reach
 *   `completed`, and exam schedules had no attendance state at all — this is
 *   what lets the daily score count kept commitments.
 *
 * This is self-tracking data, not a medical record: it is erased on account
 * deletion (explicit DELETEs in AuthService.deleteAccount, because a retained
 * record keeps the `patients` row and the CASCADE would not fire).
 *
 * Idempotent throughout (existence checks), like the other migrations.
 */
export class AddDailyHealthTracking1837000000000 implements MigrationInterface {
  name = 'AddDailyHealthTracking1837000000000';

  private async tableExists(qr: QueryRunner, table: string): Promise<boolean> {
    const rows = await qr.query(
      `SELECT COUNT(*) AS c FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [table],
    );
    return Number(rows[0].c) > 0;
  }

  private async columnExists(qr: QueryRunner, table: string, column: string): Promise<boolean> {
    const rows = await qr.query(
      `SELECT COUNT(*) AS c FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column],
    );
    return Number(rows[0].c) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.tableExists(queryRunner, 'health_entries'))) {
      await queryRunner.query(`
        CREATE TABLE \`health_entries\` (
          \`id\` varchar(36) NOT NULL,
          \`patientId\` varchar(36) NOT NULL,
          \`clientId\` varchar(64) NOT NULL,
          \`metric\` varchar(32) NOT NULL,
          \`value\` decimal(10,2) NOT NULL,
          \`measuredAt\` datetime NOT NULL,
          \`activity\` varchar(32) NULL,
          \`intensity\` varchar(16) NULL,
          \`kcal\` int NULL,
          \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_health_entries_patient_client\` (\`patientId\`, \`clientId\`),
          KEY \`IDX_health_entries_patient_measured\` (\`patientId\`, \`measuredAt\`),
          CONSTRAINT \`FK_health_entries_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'health_goals'))) {
      await queryRunner.query(`
        CREATE TABLE \`health_goals\` (
          \`patientId\` varchar(36) NOT NULL,
          \`steps\` int NOT NULL,
          \`waterMl\` int NOT NULL,
          \`sleepMinutes\` int NOT NULL,
          \`exerciseMinutes\` int NOT NULL,
          \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`patientId\`),
          CONSTRAINT \`FK_health_goals_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    if (!(await this.tableExists(queryRunner, 'health_daily_metrics'))) {
      await queryRunner.query(`
        CREATE TABLE \`health_daily_metrics\` (
          \`id\` varchar(36) NOT NULL,
          \`patientId\` varchar(36) NOT NULL,
          \`date\` date NOT NULL,
          \`source\` varchar(32) NULL,
          \`steps\` int NULL,
          \`distanceKm\` decimal(8,2) NULL,
          \`activeKcal\` int NULL,
          \`sleepMinutes\` int NULL,
          \`heartRateAvg\` int NULL,
          \`heartRateMin\` int NULL,
          \`heartRateMax\` int NULL,
          \`restingHeartRate\` int NULL,
          \`exerciseMinutes\` int NULL,
          \`weightKg\` decimal(5,1) NULL,
          \`waterMl\` int NULL,
          \`updatedAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`UQ_health_daily_metrics_patient_date\` (\`patientId\`, \`date\`),
          CONSTRAINT \`FK_health_daily_metrics_patient\` FOREIGN KEY (\`patientId\`)
            REFERENCES \`patients\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB
      `);
    }

    for (const table of ['appointments', 'exam_schedules']) {
      if (!(await this.columnExists(queryRunner, table, 'patientAttendedAt'))) {
        await queryRunner.query(
          `ALTER TABLE \`${table}\` ADD COLUMN \`patientAttendedAt\` datetime NULL`,
        );
      }
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['appointments', 'exam_schedules']) {
      if (await this.columnExists(queryRunner, table, 'patientAttendedAt')) {
        await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`patientAttendedAt\``);
      }
    }
    await queryRunner.query('DROP TABLE IF EXISTS `health_daily_metrics`');
    await queryRunner.query('DROP TABLE IF EXISTS `health_goals`');
    await queryRunner.query('DROP TABLE IF EXISTS `health_entries`');
  }
}
