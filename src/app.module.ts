import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { PatientsModule } from './patients/patients.module';
import { DependentsModule } from './dependents/dependents.module';
import { DoctorsModule } from './doctors/doctors.module';
import { AppointmentsModule } from './appointments/appointments.module';
import { MedicationsModule } from './medications/medications.module';
import { ExamsModule } from './exams/exams.module';
import { AvailabilityModule } from './availability/availability.module';
import { UploadModule } from './upload/upload.module';
import { EmailModule } from './email/email.module';
import { SupportModule } from './support/support.module';
import { DocumentAiModule } from './document-ai/document-ai.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { BackofficeBoundaryGuard } from './auth/guards/backoffice-boundary.guard';
import { DoctorVerifiedGuard } from './auth/guards/doctor-verified.guard';
import { EmailVerifiedGuard } from './auth/guards/email-verified.guard';
import { Patient } from './entities/patient.entity';
import { Doctor } from './entities/doctor.entity';
import { Dependent } from './entities/dependent.entity';
import { Appointment } from './entities/appointment.entity';
import { Medication } from './entities/medication.entity';
import { Exam } from './entities/exam.entity';
import { Certificate } from './entities/certificate.entity';
import { Prescription } from './entities/prescription.entity';
import { Report } from './entities/report.entity';
import { ExamRequest } from './entities/exam-request.entity';
import { TussProcedure } from './entities/tuss-procedure.entity';
import { HealthEntry } from './entities/health-entry.entity';
import { RewardCampaign } from './entities/reward-campaign.entity';
import { RewardRule } from './entities/reward-rule.entity';
import { RewardWallet } from './entities/reward-wallet.entity';
import { RewardOffer } from './entities/reward-offer.entity';
import { CouponRedemption } from './entities/coupon-redemption.entity';
import { CouponRedemptionEvent } from './entities/coupon-redemption-event.entity';
import { CouponProviderLog } from './entities/coupon-provider-log.entity';
import { CouponWebhookEvent } from './entities/coupon-webhook-event.entity';
import { SandboxProduct } from './coupon-provider-sandbox/entities/sandbox-product.entity';
import { SandboxOrder } from './coupon-provider-sandbox/entities/sandbox-order.entity';
import { SandboxVoucher } from './coupon-provider-sandbox/entities/sandbox-voucher.entity';
import { SandboxWebhookDelivery } from './coupon-provider-sandbox/entities/sandbox-webhook-delivery.entity';
import { PointsTransaction } from './entities/points-transaction.entity';
import { FraudEvent } from './entities/fraud-event.entity';
import { FraudReview } from './entities/fraud-review.entity';
import { HealthGoals } from './entities/health-goals.entity';
import { HealthDailyMetric } from './entities/health-daily-metric.entity';
import { MedicationCatalog } from './entities/medication-catalog.entity';
import { DoctorAccessRequest } from './entities/doctor-access-request.entity';
import { DoctorPermission } from './entities/doctor-permission.entity';
import { DependentResponsibleInvite } from './entities/dependent-responsible-invite.entity';
import { AvailabilityRule } from './entities/availability-rule.entity';
import { AvailabilityException } from './entities/availability-exception.entity';
import { DeviceToken } from './entities/device-token.entity';
import { Notification } from './entities/notification.entity';
import { Clinic } from './entities/clinic.entity';
import { SubscriptionPayment } from './entities/subscription-payment.entity';
import { CnesEstablishment } from './entities/cnes-establishment.entity';
import { MedicalAttachment } from './entities/medical-attachment.entity';
import { ClinicMembership } from './entities/clinic-membership.entity';
import { ClinicAdminProfile } from './entities/clinic-admin-profile.entity';
import { SecretaryProfile } from './entities/secretary-profile.entity';
import { ExamCategory } from './entities/exam-category.entity';
import { ExamCatalog } from './entities/exam-catalog.entity';
import { ExamSchedule } from './entities/exam-schedule.entity';
import { ExamScheduleItem } from './entities/exam-schedule-item.entity';
import { DoctorDocument } from './entities/doctor-document.entity';
import { FinancialSettings } from './entities/financial-settings.entity';
import { FinancialCostCenter } from './entities/financial-cost-center.entity';
import { FinancialConvenio } from './entities/financial-convenio.entity';
import { FinancialConvenioProcedure } from './entities/financial-convenio-procedure.entity';
import { FinancialConvenioPlan } from './entities/financial-convenio-plan.entity';
import { FinancialRevenue } from './entities/financial-revenue.entity';
import { FinancialExpense } from './entities/financial-expense.entity';
import { FinancialDoctorTransfer } from './entities/financial-doctor-transfer.entity';
import { FinancialCashflowEntry } from './entities/financial-cashflow-entry.entity';
import { PatientAccessLog } from './entities/patient-access-log.entity';
import { PatientDisease } from './entities/patient-disease.entity';
import { PatientAllergy } from './entities/patient-allergy.entity';
import { PatientVaccine } from './entities/patient-vaccine.entity';
import { PatientSurgery } from './entities/patient-surgery.entity';
import { Secretary } from './entities/secretary.entity';
import { NotificationsModule } from './notifications/notifications.module';
import { ClinicAdminModule } from './clinic-admin/clinic-admin.module';
import { ExamCatalogModule } from './exam-catalog/exam-catalog.module';
import { MedicationCatalogModule } from './medication-catalog/medication-catalog.module';
import { ExamSchedulingModule } from './exam-scheduling/exam-scheduling.module';
import { DoctorDocumentsModule } from './doctor-documents/doctor-documents.module';
import { FinancialModule } from './financial/financial.module';
import { ClinicsModule } from './clinics/clinics.module';
import { PlansModule } from './plans/plans.module';
import { PaymentsModule } from './payments/payments.module';
import { CnesModule } from './cnes/cnes.module';
import { AuditModule } from './audit/audit.module';
import { SecretariesModule } from './secretaries/secretaries.module';
import { CepModule } from './cep/cep.module';
import { BackofficeModule } from './backoffice/backoffice.module';
import { BackofficeUser } from './entities/backoffice-user.entity';
import { AuditEvent } from './audit/entities/audit-event.entity';
import { ClinicDoctorInvite } from './clinic-doctor-association/entities/clinic-doctor-invite.entity';
import { ClinicDoctorAssociationModule } from './clinic-doctor-association/clinic-doctor-association.module';
import { CertificatesModule } from './certificates/certificates.module';
import { PrescriptionsModule } from './prescriptions/prescriptions.module';
import { ReportsModule } from './reports/reports.module';
import { ExamRequestsModule } from './exam-requests/exam-requests.module';
import { DailyHealthModule } from './daily-health/daily-health.module';
import { SandboxProviderModule } from './coupon-provider-sandbox/sandbox-provider.module';
import { RewardsModule } from './rewards/rewards.module';
import { ThrottlerModule } from '@nestjs/throttler';
import { throttlerConfig } from './common/throttler.config';
import { RequestContextMiddleware } from './audit/request-context.middleware';
import { AuditContextInterceptor } from './audit/audit-context.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'mysql',
        // Support both DB_* (manual) and MYSQL_* (Railway auto-injected) variable names
        host:
          configService.get<string>('DB_HOST') ||
          configService.get<string>('MYSQL_HOST') ||
          configService.get<string>('MYSQLHOST'),
        port:
          configService.get<number>('DB_PORT') ||
          configService.get<number>('MYSQL_PORT') ||
          configService.get<number>('MYSQLPORT') ||
          3306,
        username:
          configService.get<string>('DB_USERNAME') ||
          configService.get<string>('MYSQL_USER') ||
          configService.get<string>('MYSQLUSER'),
        password:
          configService.get<string>('DB_PASSWORD') ||
          configService.get<string>('MYSQL_PASSWORD') ||
          configService.get<string>('MYSQLPASSWORD'),
        database:
          configService.get<string>('DB_DATABASE') ||
          configService.get<string>('MYSQL_DATABASE') ||
          configService.get<string>('MYSQLDATABASE'),
        // Retry connection on startup (Railway DB may not be immediately available)
        retryAttempts: 10,
        retryDelay: 3000,
        connectTimeout: 20000,
        // Opt-in via DB_SSL — see the matching comment in database/data-source.ts
        // for why this isn't on by default (can't verify a TLS handshake
        // against the real Railway MySQL instance before deploying).
        ssl:
          configService.get<string>('DB_SSL') === 'true'
            ? {
                rejectUnauthorized:
                  configService.get<string>('DB_SSL_REJECT_UNAUTHORIZED') === 'true',
              }
            : undefined,
        entities: [
          Patient,
          Doctor,
          Dependent,
          Appointment,
          Medication,
          Exam,
          DoctorAccessRequest,
          DoctorPermission,
          DependentResponsibleInvite,
          AvailabilityRule,
          AvailabilityException,
          DeviceToken,
          Notification,
          Clinic,
          ClinicMembership,
          ClinicAdminProfile,
          SecretaryProfile,
          ExamCategory,
          ExamCatalog,
          ExamSchedule,
          ExamScheduleItem,
          DoctorDocument,
          FinancialSettings,
          FinancialCostCenter,
          FinancialConvenio,
          FinancialConvenioProcedure,
          FinancialConvenioPlan,
          FinancialRevenue,
          FinancialExpense,
          FinancialDoctorTransfer,
          FinancialCashflowEntry,
          PatientAccessLog,
          PatientDisease,
          PatientAllergy,
          PatientVaccine,
          PatientSurgery,
          Secretary,
          BackofficeUser,
          AuditEvent,
          ClinicDoctorInvite,
          Certificate,
          Prescription,
          Report,
          ExamRequest,
          MedicationCatalog,
          SubscriptionPayment,
          CnesEstablishment,
          MedicalAttachment,
          TussProcedure,
          HealthEntry,
          RewardCampaign,
          RewardRule,
          RewardWallet,
          RewardOffer,
          CouponRedemption,
          CouponRedemptionEvent,
          CouponProviderLog,
          CouponWebhookEvent,
          SandboxProduct,
          SandboxOrder,
          SandboxVoucher,
          SandboxWebhookDelivery,
          PointsTransaction,
          FraudEvent,
          FraudReview,
          HealthGoals,
          HealthDailyMetric,
        ],
        migrations: [__dirname + '/database/migrations/*{.ts,.js}'],
        synchronize: false,
        logging: false,
      }),
      inject: [ConfigService],
    }),
    AuthModule,
    PatientsModule,
    DependentsModule,
    DoctorsModule,
    AppointmentsModule,
    MedicationsModule,
    ExamsModule,
    AvailabilityModule,
    UploadModule,
    EmailModule,
    SupportModule,
    DocumentAiModule,
    NotificationsModule,
    ClinicAdminModule,
    ExamCatalogModule,
    MedicationCatalogModule,
    ExamSchedulingModule,
    DoctorDocumentsModule,
    FinancialModule,
    ClinicsModule,
    PlansModule,
    PaymentsModule,
    CnesModule,
    AuditModule,
    SecretariesModule,
    CepModule,
    BackofficeModule,
    ClinicDoctorAssociationModule,
    CertificatesModule,
    PrescriptionsModule,
    ReportsModule,
    ExamRequestsModule,
    DailyHealthModule,
    RewardsModule,
    SandboxProviderModule,
    // Registered module-wide but deliberately NOT as a global guard: routes
    // opt in with `@UseGuards(ThrottlerGuard)` + `@Throttle(...)`. See
    // `common/throttler.config.ts` for why.
    ThrottlerModule.forRoot(throttlerConfig),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      // Runs after JwtAuthGuard so `request.user` is populated: keeps back office
      // tokens out of clinical routes and clinical tokens out of /backoffice/*.
      provide: APP_GUARD,
      useClass: BackofficeBoundaryGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      // Runs after JwtAuthGuard so `request.user.verificationStatus` is
      // populated: blocks unapproved doctors from routes marked with
      // `@RequireDoctorVerified()` (real patient data).
      provide: APP_GUARD,
      useClass: DoctorVerifiedGuard,
    },
    {
      // Runs after JwtAuthGuard so `request.user.emailVerified` is populated:
      // blocks self-registered users who haven't confirmed their email from
      // every protected route except those marked `@AllowUnverified()`
      // (verify-email, resend code, logout, delete account).
      provide: APP_GUARD,
      useClass: EmailVerifiedGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditContextInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
