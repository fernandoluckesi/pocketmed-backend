import {
  Injectable,
  Logger,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'crypto';
import * as bcrypt from 'bcrypt';
import { Patient } from '../entities/patient.entity';
import { Doctor } from '../entities/doctor.entity';
import { RegisterPatientDto } from './dto/register-patient.dto';
import { RegisterDoctorDto } from './dto/register-doctor.dto';
import { RegisterPatientShadowDto } from './dto/register-patient-shadow.dto';
import { LoginDto } from './dto/login.dto';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../audit/audit.service';
import { MedicalRecordRetentionService } from './medical-record-retention.service';
import { CURRENT_TERMS_VERSION } from '../common/legal-terms';
import { AuditAction, AuditResourceType } from '../audit/audit.constants';
import { Clinic } from '../entities/clinic.entity';
import { ClinicMembership } from '../entities/clinic-membership.entity';
import { ClinicAdminProfile } from '../entities/clinic-admin-profile.entity';
import { Secretary } from '../entities/secretary.entity';
import { DoctorPermission } from '../entities/doctor-permission.entity';
import { DoctorDocument } from '../entities/doctor-document.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ProfessionalRole } from './professional-role.enum';
import { normalizeCpf, isValidCpf } from '../common/validators/cpf.util';
import { resolveCrmInput } from '../common/crm.util';
import { DeletionRequestType, RequestDataDeletionDto } from './dto/request-data-deletion.dto';

type AuthUser = Patient | Doctor;

type DoctorAuthContext = {
  role: ProfessionalRole;
  activeClinicId: string | null;
};

type LoginUser = AuthUser | ClinicAdminProfile | Secretary;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(Patient)
    private patientRepository: Repository<Patient>,
    @InjectRepository(Doctor)
    private doctorRepository: Repository<Doctor>,
    @InjectRepository(Clinic)
    private clinicRepository: Repository<Clinic>,
    @InjectRepository(ClinicMembership)
    private clinicMembershipRepository: Repository<ClinicMembership>,
    @InjectRepository(ClinicAdminProfile)
    private clinicAdminProfileRepository: Repository<ClinicAdminProfile>,
    @InjectRepository(Secretary)
    private secretaryRepository: Repository<Secretary>,
    @InjectRepository(DoctorPermission)
    private doctorPermissionRepository: Repository<DoctorPermission>,
    @InjectRepository(DoctorDocument)
    private doctorDocumentRepository: Repository<DoctorDocument>,
    private jwtService: JwtService,
    private uploadService: UploadService,
    private emailService: EmailService,
    private auditService: AuditService,
    private retentionService: MedicalRecordRetentionService,
    private notificationsService: NotificationsService,
    private dataSource: DataSource,
    private configService: ConfigService,
  ) {}

  async registerPatient(dto: RegisterPatientDto, file?: Express.Multer.File) {
    // Only check for active (non-shadow) accounts with same email in PATIENTS table
    const existingActive = await this.patientRepository.findOne({
      where: { email: dto.email, isShadow: false },
    });
    if (existingActive) {
      throw new ConflictException('Email already registered');
    }

    // CPF is optional at signup; when provided, normalize and ensure it's free.
    const patientCpf = dto.cpf ? normalizeCpf(dto.cpf) : null;
    if (patientCpf) {
      await this.assertCpfAvailable(patientCpf);
    }

    await this.assertUsernameAvailable(dto.username);

    let profileImageUrl = null;
    if (file) {
      try {
        const uploadedUrl = await this.uploadService.uploadFile(file, 'profiles');
        profileImageUrl = uploadedUrl || null;
      } catch (uploadError) {
        console.warn('Profile image upload failed, continuing without image:', uploadError.message);
        profileImageUrl = null;
      }
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const patient = queryRunner.manager.create(Patient, {
        name: dto.name,
        username: dto.username,
        email: dto.email,
        password: hashedPassword,
        gender: dto.gender,
        phone: dto.phone,
        cpf: patientCpf,
        birthDate: new Date(dto.birthDate),
        profileImage: profileImageUrl,
        type: 'patient',
        isShadow: false,
        emailVerified: false,
        // Só grava quando o cliente confirmou o aceite. Sem isso, NULL —
        // que significa "aceitou antes de passarmos a registrar", em vez de
        // uma data inventada.
        termsAcceptedAt: dto.acceptedTerms ? new Date() : null,
        termsAcceptedVersion: dto.acceptedTerms ? CURRENT_TERMS_VERSION : null,
      });

      // Persist the verification code as part of the registration transaction
      // (so it's always stored), but DON'T send the email here: email delivery
      // is an external call that can fail (Resend down, unverified sender
      // domain, timeout) and must NEVER roll back a successfully created
      // account. The send happens after commit, best-effort — the user can
      // always trigger "resend code" on the verification screen.
      const verificationCode = this.generateVerificationCode();
      patient.verificationCode = verificationCode;
      patient.verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

      const savedPatient = await queryRunner.manager.save(patient);

      await queryRunner.commitTransaction();

      // Best-effort verification email — a mail failure must not break signup.
      await this.emailService
        .sendEmailVerificationCode(dto.email, verificationCode, dto.name)
        .catch((err) =>
          this.logger.warn(
            `Falha ao enviar código de verificação para ${dto.email} (conta já criada): ${err?.message || err}`,
          ),
        );

      // Merge any existing shadow accounts with the same email so the freshly
      // registered (auto-logged-in) patient immediately owns all prior data,
      // including dependents. This runs after commit so the new patient exists.
      await this.mergeShadowAccounts(savedPatient.id, savedPatient.email);

      const token = await this.generateToken(savedPatient);

      return {
        user: this.sanitizeUser(savedPatient),
        token,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      // Defense in depth: if two concurrent signups passed the pre-check and
      // collided on the DB-level unique CPF index, surface the same friendly
      // conflict instead of a 500.
      if (this.isDuplicateCpfError(error)) {
        throw new ConflictException('CPF já cadastrado');
      }
      if (this.isDuplicateUsernameError(error)) {
        throw new ConflictException('Nome de usuário já está em uso');
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Detects a MySQL duplicate-key error coming from the patient CPF unique
   * index (IDX_patients_cpf_unique / the cpfUnique generated column).
   */
  private isDuplicateCpfError(error: unknown): boolean {
    const err = error as { code?: string; message?: string } | null;
    if (!err) return false;
    const isDup =
      err.code === 'ER_DUP_ENTRY' ||
      String(err.message || '').includes('ER_DUP_ENTRY') ||
      String(err.message || '')
        .toLowerCase()
        .includes('duplicate entry');
    if (!isDup) return false;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('cpfunique') || msg.includes('idx_patients_cpf_unique');
  }

  /**
   * Same defense-in-depth as `isDuplicateCpfError`, for the patient username
   * unique index (IDX_patients_username_unique — see migration 1834).
   */
  private isDuplicateUsernameError(error: unknown): boolean {
    const err = error as { code?: string; message?: string } | null;
    if (!err) return false;
    const isDup =
      err.code === 'ER_DUP_ENTRY' ||
      String(err.message || '').includes('ER_DUP_ENTRY') ||
      String(err.message || '')
        .toLowerCase()
        .includes('duplicate entry');
    if (!isDup) return false;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('idx_patients_username_unique');
  }

  async registerPatientShadow(
    dto: RegisterPatientShadowDto,
    file?: Express.Multer.File,
    requester?: {
      userId: string;
      type: string;
      role?: string | null;
      activeClinicId?: string | null;
    },
  ) {
    const doctor = await this.doctorRepository.findOne({
      where: { id: dto.doctorCreatorId },
    });

    if (!doctor) {
      throw new NotFoundException('Doctor not found');
    }

    if (!requester || requester.type !== 'doctor') {
      throw new UnauthorizedException('Only professional accounts can create shadow patients');
    }

    if (requester.role === ProfessionalRole.DOCTOR && requester.userId !== dto.doctorCreatorId) {
      throw new UnauthorizedException('Doctors can only create shadow patients for themselves');
    }

    if (
      requester.role === ProfessionalRole.ADMIN ||
      requester.role === ProfessionalRole.SECRETARY
    ) {
      if (!requester.activeClinicId) {
        throw new UnauthorizedException('Active clinic context is required for this operation');
      }

      // Admins are also physicians, so a shadow patient can be tied to an
      // admin member just like a plain "doctor" member.
      const clinicDoctorMembership = await this.clinicMembershipRepository.findOne({
        where: {
          clinicId: requester.activeClinicId,
          professionalId: dto.doctorCreatorId,
          role: In([ProfessionalRole.DOCTOR, ProfessionalRole.ADMIN]),
          isActive: true,
        },
      });

      if (!clinicDoctorMembership) {
        throw new UnauthorizedException('Selected doctor is not an active member of your clinic');
      }
    }

    // Only block if there's an active (non-shadow) account with this email
    const existingActive = await this.patientRepository.findOne({
      where: { email: dto.email, isShadow: false },
    });
    if (existingActive) {
      throw new ConflictException('Email already registered to an active account');
    }
    const existingDoctor = await this.doctorRepository.findOne({
      where: { email: dto.email, isShadow: false },
    });
    if (existingDoctor) {
      throw new ConflictException('Email already registered to a doctor account');
    }
    // Shadows with same email are allowed (will be merged on activation)

    // CPF cannot belong to an existing REAL account (active patient or doctor).
    // Shadows may still share a CPF among themselves (merge model), so this
    // only blocks when the CPF is already owned by a non-shadow account.
    if (dto.cpf) {
      const shadowCpf = normalizeCpf(dto.cpf);
      if (shadowCpf) {
        await this.assertCpfAvailable(shadowCpf);
      }
    }

    // Same rule for the phone: it cannot belong to an existing REAL account.
    // Shadows may still share a phone among themselves (merge model).
    if (dto.phone) {
      await this.assertPhoneAvailable(dto.phone);
    }

    let profileImageUrl = null;
    if (file) {
      try {
        const uploadedUrl = await this.uploadService.uploadFile(file, 'profiles');
        profileImageUrl = uploadedUrl || null;
      } catch (uploadError) {
        console.warn('Profile image upload failed, continuing without image:', uploadError.message);
        profileImageUrl = null;
      }
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let savedPatient: Patient;

    try {
      const patient = queryRunner.manager.create(Patient, {
        name: dto.name,
        email: dto.email,
        gender: dto.gender,
        phone: dto.phone,
        // CPF optional for shadow accounts; stored normalized. Uniqueness is
        // NOT enforced for shadows (they may duplicate and be merged later).
        cpf: dto.cpf ? normalizeCpf(dto.cpf) : null,
        birthDate: new Date(dto.birthDate),
        profileImage: profileImageUrl,
        type: 'patient',
        isShadow: true,
        doctorCreatorId: dto.doctorCreatorId,
      });

      savedPatient = await queryRunner.manager.save(patient);

      // When created by clinic staff (admin/secretary), make the shadow patient
      // available to the WHOLE clinic automatically by granting an active
      // DoctorPermission to every active doctor of the clinic. Without this,
      // only the doctorCreatorId would have access (see getAccessiblePatientIdsForDoctor).
      if (
        (requester.role === ProfessionalRole.ADMIN ||
          requester.role === ProfessionalRole.SECRETARY) &&
        requester.activeClinicId
      ) {
        const clinicDoctors = await queryRunner.manager.find(ClinicMembership, {
          where: {
            clinicId: requester.activeClinicId,
            role: In([ProfessionalRole.DOCTOR, ProfessionalRole.ADMIN]),
            isActive: true,
          },
          select: ['professionalId'],
        });

        const doctorIds = Array.from(new Set(clinicDoctors.map((m) => m.professionalId)));

        for (const clinicDoctorId of doctorIds) {
          const permission = queryRunner.manager.create(DoctorPermission, {
            doctorId: clinicDoctorId,
            patientId: savedPatient.id,
            isActive: true,
          });
          await queryRunner.manager.save(permission);
        }
      }

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    // The invite email is sent AFTER the patient record is committed, and on
    // its own try/catch, so a Resend outage/misconfiguration or a bad
    // recipient domain never discards an otherwise-valid patient registration.
    // The outcome is recorded on the patient so staff can see it failed and
    // retry via POST /patients/:id/resend-invite.
    // Resolve the clinic name for the invite email: the requester's active
    // clinic when created by clinic staff, otherwise the creator doctor's first
    // active clinic (if any). Best-effort — the email still sends without it.
    let clinicName: string | null = null;
    try {
      let clinicId = requester.activeClinicId ?? null;
      if (!clinicId) {
        const membership = await this.clinicMembershipRepository.findOne({
          where: { professionalId: dto.doctorCreatorId, isActive: true },
          order: { createdAt: 'ASC' },
        });
        clinicId = membership?.clinicId ?? null;
      }
      if (clinicId) {
        const clinic = await this.clinicRepository.findOne({
          where: { id: clinicId },
          select: ['id', 'name'],
        });
        clinicName = clinic?.name ?? null;
      }
    } catch {
      // Non-blocking: fall back to a clinic-less invite.
    }

    let inviteEmailStatus: 'sent' | 'failed' = 'sent';
    try {
      await this.emailService.sendInviteEmail(dto.email, dto.name, doctor.name, clinicName);
    } catch (emailError) {
      inviteEmailStatus = 'failed';
      this.logger.error(
        `Failed to send invite email for shadow patient ${savedPatient.id}: ${emailError.message}`,
      );
    }

    await this.patientRepository.update(savedPatient.id, {
      inviteEmailStatus,
      inviteEmailSentAt: new Date(),
    });
    savedPatient.inviteEmailStatus = inviteEmailStatus;

    return {
      message:
        inviteEmailStatus === 'sent'
          ? 'Shadow patient created successfully. Invitation email sent.'
          : 'Shadow patient created successfully, but the invitation email failed to send.',
      inviteEmailStatus,
      user: this.sanitizeUser(savedPatient),
    };
  }

  async registerDoctor(dto: RegisterDoctorDto, file?: Express.Multer.File) {
    // Check all conflicts at once
    const conflicts: string[] = [];

    // Only check email conflict with other doctors (not patients)
    const existingDoctorEmail = await this.doctorRepository.findOne({
      where: { email: dto.email.trim().toLowerCase() },
    });
    if (existingDoctorEmail) {
      conflicts.push('email');
    }

    const existingPhone = await this.doctorRepository.findOne({
      where: { phone: dto.phone },
    });
    if (existingPhone) {
      conflicts.push('phone');
    }

    // Accepts either the new separate fields or the legacy combined string,
    // and resolves both into the canonical triple before any comparison.
    const resolvedCrm = resolveCrmInput(dto);
    if (!resolvedCrm.crmNumber) {
      throw new BadRequestException(
        'Informe o CRM: crmNumber + crmUf (ou o campo crm no formato "123456/SP").',
      );
    }
    if (!resolvedCrm.crmUf) {
      throw new BadRequestException('Informe a UF do CRM (crmUf), ex: SP.');
    }

    // Matched on the structured pair, not on the raw string. Previously
    // "123456/SP" and "SP-123456" compared as different values, so the same
    // doctor could register twice under two formats.
    const existingCrm = await this.doctorRepository.findOne({
      where: { crmNumber: resolvedCrm.crmNumber, crmUf: resolvedCrm.crmUf },
    });
    if (existingCrm) {
      conflicts.push('crm');
    }

    // Normalize CPF to 11 digits and check for duplicates across doctors and
    // active patients. Reported as a field conflict (like email/phone/crm) so
    // the client can highlight it, without echoing the CPF value.
    const doctorCpf = normalizeCpf(dto.cpf);
    const existingDoctorCpf = await this.doctorRepository.findOne({
      where: { cpf: doctorCpf },
    });
    const existingPatientCpf = await this.patientRepository.findOne({
      where: { cpf: doctorCpf, isShadow: false },
    });
    if (existingDoctorCpf || existingPatientCpf) {
      conflicts.push('cpf');
    }

    if (conflicts.length > 0) {
      throw new ConflictException({
        message: 'Dados já cadastrados',
        conflicts,
      });
    }

    let profileImageUrl = null;
    if (file) {
      try {
        const uploadedUrl = await this.uploadService.uploadFile(file, 'profiles');
        profileImageUrl = uploadedUrl || null;
      } catch (uploadError) {
        console.warn('Profile image upload failed, continuing without image:', uploadError.message);
        profileImageUrl = null;
      }
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const doctor = queryRunner.manager.create(Doctor, {
        name: dto.name,
        email: dto.email,
        password: hashedPassword,
        gender: dto.gender,
        specialty: dto.specialty,
        cpf: doctorCpf,
        phone: dto.phone,
        birthDate: new Date(dto.birthDate),
        crm: resolvedCrm.crm,
        crmNumber: resolvedCrm.crmNumber,
        crmUf: resolvedCrm.crmUf,
        rqe: dto.rqe || null,
        profileImage: profileImageUrl,
        type: 'doctor',
        isShadow: false,
        emailVerified: false,
        // Mesma regra do cadastro de paciente — ver comentário lá.
        termsAcceptedAt: dto.acceptedTerms ? new Date() : null,
        termsAcceptedVersion: dto.acceptedTerms ? CURRENT_TERMS_VERSION : null,
      });

      // Persist the code inside the transaction, but send the email only AFTER
      // commit and best-effort: an email delivery failure must never roll back
      // a created account (the user can resend the code later). See
      // registerPatient for the full rationale.
      const verificationCode = this.generateVerificationCode();
      doctor.verificationCode = verificationCode;
      doctor.verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

      const savedDoctor = await queryRunner.manager.save(doctor);

      await queryRunner.commitTransaction();

      await this.emailService
        .sendEmailVerificationCode(dto.email, verificationCode, dto.name)
        .catch((err) =>
          this.logger.warn(
            `Falha ao enviar código de verificação para ${dto.email} (conta já criada): ${err?.message || err}`,
          ),
        );

      const token = await this.generateToken(savedDoctor);
      const doctorContext = await this.getDoctorAuthContext(savedDoctor.id);

      return {
        user: this.sanitizeUser(savedDoctor, doctorContext),
        token,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async login(dto: LoginDto) {
    const loginUser = await this.findLoginUserByEmail(dto.email, dto.loginAs);

    if (!loginUser) {
      // REQ-AUD-027 — LOGIN_FAILURE
      await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
        resourceType: AuditResourceType.USER,
        success: false,
        reason: 'AUTHENTICATION_FAILED',
        metadata: { email: dto.email },
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    if (this.isRoleProfile(loginUser)) {
      if (!loginUser.password) {
        await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
          resourceType: AuditResourceType.USER,
          resourceId: loginUser.id,
          success: false,
          reason: 'AUTHENTICATION_FAILED',
        });
        throw new UnauthorizedException('Invalid credentials');
      }

      const isPasswordValid = await bcrypt.compare(dto.password, loginUser.password);

      if (!isPasswordValid) {
        await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
          resourceType: AuditResourceType.USER,
          resourceId: loginUser.id,
          success: false,
          reason: 'AUTHENTICATION_FAILED',
        });
        throw new UnauthorizedException('Invalid credentials');
      }

      // Check if this is a Secretary from the new table (has clinicId, no professionalId)
      if ('clinicId' in loginUser && !('professionalId' in loginUser)) {
        const secretary = loginUser as Secretary;
        if (secretary.isShadow) {
          throw new UnauthorizedException('Account needs to be activated first');
        }

        const token = this.jwtService.sign({
          email: secretary.email,
          sub: secretary.id,
          type: 'doctor',
          role: 'secretary',
          activeClinicId: secretary.clinicId,
        });

        await this.auditService.recordSecurityEvent(AuditAction.LOGIN, {
          resourceType: AuditResourceType.USER,
          resourceId: secretary.id,
          metadata: { loginAs: 'secretary', clinicId: secretary.clinicId },
        });

        return {
          user: {
            id: secretary.id,
            name: secretary.name,
            email: secretary.email,
            type: 'doctor',
            role: 'secretary',
            activeClinicId: secretary.clinicId,
          },
          token,
        };
      }

      // ClinicAdminProfile flow (legacy)
      if (!loginUser.professionalId) {
        throw new UnauthorizedException('Role profile is not linked to a professional account');
      }

      const professional = await this.doctorRepository.findOne({
        where: { id: loginUser.professionalId },
      });

      if (!professional) {
        throw new UnauthorizedException('Invalid credentials');
      }

      if (professional.isShadow) {
        throw new UnauthorizedException('Shadow account needs to be activated first');
      }

      const token = await this.generateToken(professional);
      const doctorContext = await this.getDoctorAuthContext(professional.id);

      // REQ-AUD-027 — LOGIN success
      await this.auditService.recordSecurityEvent(AuditAction.LOGIN, {
        resourceType: AuditResourceType.USER,
        resourceId: professional.id,
        metadata: { loginAs: 'role_profile', role: doctorContext.role },
      });

      return {
        user: this.sanitizeUser(professional, doctorContext),
        token,
      };
    }

    const user = loginUser;

    if (user.isShadow) {
      throw new UnauthorizedException('Shadow account needs to be activated first');
    }

    if (!user.password) {
      await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
        resourceType: AuditResourceType.USER,
        resourceId: user.id,
        success: false,
        reason: 'AUTHENTICATION_FAILED',
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.password);

    if (!isPasswordValid) {
      await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
        resourceType: AuditResourceType.USER,
        success: false,
        resourceId: user.id,
        reason: 'AUTHENTICATION_FAILED',
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    // Email-verification gate: a self-registered patient/doctor who hasn't
    // confirmed their email still gets a (valid) token here so the client can
    // call the authenticated verify/resend endpoints — but that token is
    // useless for real work, because `EmailVerifiedGuard` blocks every
    // protected business endpoint until `emailVerified` is true (the actual
    // gate). On a blocked login we also resend a fresh code so the user has
    // one waiting on the verification screen. Role profiles and shadow
    // accounts never go through email verification, so this only affects the
    // regular patient/doctor path.
    if (user.emailVerified === false) {
      const verificationCode = this.emailVerificationCodeFor(user);
      await this.saveUser(user);
      // Best-effort resend — a mail hiccup must not break issuing the token.
      await this.emailService
        .sendEmailVerificationCode(user.email, verificationCode, user.name)
        .catch(() => undefined);

      await this.auditService.recordSecurityEvent(AuditAction.LOGIN_FAILURE, {
        resourceType: AuditResourceType.USER,
        resourceId: user.id,
        success: false,
        reason: 'EMAIL_NOT_VERIFIED',
      });
    }

    const token = await this.generateToken(user);

    const doctorContext =
      user.type === 'doctor' ? await this.getDoctorAuthContext(user.id) : undefined;

    // REQ-AUD-027 — LOGIN success
    await this.auditService.recordSecurityEvent(AuditAction.LOGIN, {
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
      metadata: { type: user.type },
    });

    return {
      user: this.sanitizeUser(user, doctorContext),
      token,
    };
  }

  async checkShadowAccount(email: string) {
    const shadow = await this.findAnyShadowByEmail(email);

    if (shadow) {
      // Send verification code automatically
      const verificationCode = this.generateVerificationCode();
      const verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

      shadow.verificationCode = verificationCode;
      shadow.verificationCodeExpiry = verificationCodeExpiry;

      await this.patientRepository.save(shadow);
      await this.emailService.sendShadowActivationCode(shadow.email, verificationCode, shadow.name);

      return {
        isShadow: true,
        exists: true,
        email: shadow.email,
        name: shadow.name,
        message: 'Verification code sent to email',
      };
    }

    // Check if an active PATIENT account exists (doctors don't block — dual profile allowed)
    const activePatient = await this.patientRepository.findOne({
      where: { email: email.trim().toLowerCase(), isShadow: false },
    });
    if (activePatient) {
      return { isShadow: false, exists: true };
    }

    // Check secretaries table for shadow accounts
    const secretaryShadow = await this.secretaryRepository.findOne({
      where: { email: email.trim().toLowerCase(), isShadow: true },
    });
    if (secretaryShadow) {
      const verificationCode = this.generateVerificationCode();
      const verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

      secretaryShadow.verificationCode = verificationCode;
      secretaryShadow.verificationCodeExpiry = verificationCodeExpiry;

      await this.secretaryRepository.save(secretaryShadow);
      await this.emailService.sendVerificationCode(
        secretaryShadow.email,
        verificationCode,
        secretaryShadow.name,
      );

      return {
        isShadow: true,
        exists: true,
        email: secretaryShadow.email,
        name: secretaryShadow.name,
        message: 'Verification code sent to email',
      };
    }

    return { isShadow: false, exists: false };
  }

  async sendVerificationCode(email: string) {
    const shadow = await this.findAnyShadowByEmail(email);

    if (!shadow) {
      throw new NotFoundException('Shadow account not found');
    }

    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    shadow.verificationCode = verificationCode;
    shadow.verificationCodeExpiry = verificationCodeExpiry;

    await this.patientRepository.save(shadow);
    await this.emailService.sendShadowActivationCode(email, verificationCode, shadow.name);

    return {
      message: 'Verification code sent to email',
    };
  }

  async validateCode(email: string, verificationCode: string) {
    const normalizedEmail = email.trim().toLowerCase();

    // Check patients (shadow)
    const patient = await this.findAnyShadowByEmail(normalizedEmail);
    if (patient) {
      if (patient.verificationCode !== verificationCode) {
        throw new BadRequestException('Invalid verification code');
      }
      if (!patient.verificationCodeExpiry || new Date() > patient.verificationCodeExpiry) {
        throw new BadRequestException('Verification code expired');
      }
      return { valid: true };
    }

    // Check secretaries
    const secretary = await this.secretaryRepository.findOne({
      where: { email: normalizedEmail, isShadow: true },
    });
    if (secretary) {
      if (secretary.verificationCode !== verificationCode) {
        throw new BadRequestException('Invalid verification code');
      }
      if (!secretary.verificationCodeExpiry || new Date() > secretary.verificationCodeExpiry) {
        throw new BadRequestException('Verification code expired');
      }
      return { valid: true };
    }

    throw new NotFoundException('Account not found');
  }

  async activateShadowAccount(email: string, verificationCode: string, password: string) {
    const user = await this.findAnyShadowByEmail(email);

    // Also check secretaries table
    if (!user) {
      const secretary = await this.secretaryRepository.findOne({
        where: { email: email.trim().toLowerCase(), isShadow: true },
      });

      if (!secretary) {
        throw new NotFoundException('Shadow account not found');
      }

      if (secretary.verificationCode !== verificationCode) {
        throw new BadRequestException('Invalid verification code');
      }

      if (!secretary.verificationCodeExpiry || new Date() > secretary.verificationCodeExpiry) {
        throw new BadRequestException('Verification code expired');
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      secretary.password = hashedPassword;
      secretary.isShadow = false;
      secretary.verificationCode = null;
      secretary.verificationCodeExpiry = null;
      secretary.emailVerified = true;

      await this.secretaryRepository.save(secretary);

      return {
        message: 'Account activated successfully',
        user: { id: secretary.id, name: secretary.name, email: secretary.email, type: 'secretary' },
      };
    }

    if (user.verificationCode !== verificationCode) {
      throw new BadRequestException('Invalid verification code');
    }

    if (!user.verificationCodeExpiry || new Date() > user.verificationCodeExpiry) {
      throw new BadRequestException('Verification code expired');
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    user.password = hashedPassword;
    user.isShadow = false;
    user.verificationCode = null;
    user.verificationCodeExpiry = null;
    user.emailVerified = true;

    await this.saveUser(user);

    // Merge any other shadow accounts with the same email
    await this.mergeShadowAccounts(user.id, user.email);

    const token = await this.generateToken(user);

    const doctorContext =
      user.type === 'doctor' ? await this.getDoctorAuthContext(user.id) : undefined;

    return {
      message: 'Account activated successfully',
      user: this.sanitizeUser(user, doctorContext),
      token,
    };
  }

  async sendEmailVerification(userId: string, userType: string) {
    const user = await this.findUserById(userId, userType);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.emailVerified) {
      throw new BadRequestException('Email already verified');
    }

    const verificationCode = this.emailVerificationCodeFor(user);

    await this.saveUser(user);
    await this.emailService.sendEmailVerificationCode(user.email, verificationCode, user.name);

    return {
      message: 'Verification code sent to email',
    };
  }

  async verifyEmail(userId: string, userType: string, code: string) {
    const user = await this.findUserById(userId, userType);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.emailVerified) {
      throw new BadRequestException('Email already verified');
    }

    if (user.verificationCode !== code) {
      throw new BadRequestException('Invalid verification code');
    }

    if (!user.verificationCodeExpiry || new Date() > user.verificationCodeExpiry) {
      throw new BadRequestException('Verification code expired');
    }

    user.emailVerified = true;
    user.verificationCode = null;
    user.verificationCodeExpiry = null;

    await this.saveUser(user);

    // Merge any shadow accounts with the same email into this account
    if (user.type === 'patient') {
      await this.mergeShadowAccounts(user.id, user.email);
    }

    return {
      message: 'Email verified successfully',
    };
  }

  async forgotPassword(email: string) {
    const user = await this.findUserByEmail(email);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const resetCode = this.generateVerificationCode();
    const resetCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    user.passwordResetCode = resetCode;
    user.passwordResetCodeExpiry = resetCodeExpiry;

    await this.saveUser(user);
    await this.emailService.sendPasswordResetCode(email, resetCode, user.name);

    return {
      message: 'Password reset code sent to email',
    };
  }

  async forgotPasswordDoctor(email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const doctor = await this.doctorRepository.findOne({ where: { email: normalizedEmail } });

    if (!doctor) {
      throw new NotFoundException('User not found');
    }

    const resetCode = this.generateVerificationCode();
    const resetCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    doctor.passwordResetCode = resetCode;
    doctor.passwordResetCodeExpiry = resetCodeExpiry;

    await this.doctorRepository.save(doctor);
    await this.syncProfessionalDataToRoleProfiles(doctor);
    await this.emailService.sendPasswordResetCode(email, resetCode, doctor.name);

    return { message: 'Password reset code sent to email' };
  }

  async forgotPasswordPatient(email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const patient = await this.patientRepository.findOne({
      where: { email: normalizedEmail, isShadow: false },
    });

    if (!patient) {
      throw new NotFoundException('User not found');
    }

    const resetCode = this.generateVerificationCode();
    const resetCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    patient.passwordResetCode = resetCode;
    patient.passwordResetCodeExpiry = resetCodeExpiry;

    await this.patientRepository.save(patient);
    await this.emailService.sendPasswordResetCode(email, resetCode, patient.name);

    return { message: 'Password reset code sent to email' };
  }

  async resetPassword(email: string, resetCode: string, newPassword: string) {
    const user = await this.findUserByEmail(email);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (user.passwordResetCode !== resetCode) {
      throw new BadRequestException('Invalid reset code');
    }

    if (new Date() > user.passwordResetCodeExpiry) {
      throw new BadRequestException('Reset code expired');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    user.password = hashedPassword;
    user.passwordResetCode = null;
    user.passwordResetCodeExpiry = null;

    await this.saveUser(user);

    // REQ-AUD-027 — PASSWORD_RESET
    await this.auditService.recordSecurityEvent(AuditAction.PASSWORD_RESET, {
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
    });

    await this.emailService
      .sendPasswordChangedNotice(user.email, user.name, 'reset')
      .catch(() => undefined);

    return {
      message: 'Password reset successfully',
    };
  }

  async resetPasswordDoctor(email: string, resetCode: string, newPassword: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const doctor = await this.doctorRepository.findOne({ where: { email: normalizedEmail } });

    if (!doctor) {
      throw new NotFoundException('User not found');
    }

    if (doctor.passwordResetCode !== resetCode) {
      throw new BadRequestException('Invalid reset code');
    }

    if (new Date() > doctor.passwordResetCodeExpiry) {
      throw new BadRequestException('Reset code expired');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    doctor.password = hashedPassword;
    doctor.passwordResetCode = null;
    doctor.passwordResetCodeExpiry = null;

    await this.doctorRepository.save(doctor);
    await this.syncProfessionalDataToRoleProfiles(doctor);

    await this.auditService.recordSecurityEvent(AuditAction.PASSWORD_RESET, {
      resourceType: AuditResourceType.USER,
      resourceId: doctor.id,
    });

    await this.emailService
      .sendPasswordChangedNotice(doctor.email, doctor.name, 'reset')
      .catch(() => undefined);

    return { message: 'Password reset successfully' };
  }

  async resetPasswordPatient(email: string, resetCode: string, newPassword: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const patient = await this.patientRepository.findOne({
      where: { email: normalizedEmail, isShadow: false },
    });

    if (!patient) {
      throw new NotFoundException('User not found');
    }

    if (patient.passwordResetCode !== resetCode) {
      throw new BadRequestException('Invalid reset code');
    }

    if (new Date() > patient.passwordResetCodeExpiry) {
      throw new BadRequestException('Reset code expired');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    patient.password = hashedPassword;
    patient.passwordResetCode = null;
    patient.passwordResetCodeExpiry = null;

    await this.patientRepository.save(patient);

    await this.auditService.recordSecurityEvent(AuditAction.PASSWORD_RESET, {
      resourceType: AuditResourceType.USER,
      resourceId: patient.id,
    });

    await this.emailService
      .sendPasswordChangedNotice(patient.email, patient.name, 'reset')
      .catch(() => undefined);

    return { message: 'Password reset successfully' };
  }

  async changePassword(userId: string, userType: string, oldPassword: string, newPassword: string) {
    const user = await this.findUserById(userId, userType);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isPasswordValid = await bcrypt.compare(oldPassword, user.password);

    if (!isPasswordValid) {
      throw new BadRequestException('Invalid old password');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    user.password = hashedPassword;

    await this.saveUser(user);

    // REQ-AUD-027 — PASSWORD_CHANGED
    await this.auditService.recordSecurityEvent(AuditAction.PASSWORD_CHANGED, {
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
    });

    // Best-effort security notice — a mail failure must not break the change.
    await this.emailService
      .sendPasswordChangedNotice(user.email, user.name, 'change')
      .catch(() => undefined);

    return {
      message: 'Password changed successfully',
    };
  }

  /**
   * Step 1 of the secure email change: verifies the account password (server-side
   * proof that the requester is the account owner, not just a stolen token),
   * ensures the new email is free, stores a pending email + code, and sends the
   * code to the NEW email so the user must prove control of it.
   */
  async requestEmailChange(userId: string, userType: string, newEmail: string, password: string) {
    const user = await this.findUserById(userId, userType);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!password) {
      throw new BadRequestException('A senha é obrigatória para alterar o email');
    }

    // Server-side authorization: require the current password. A forged request
    // outside the app (even with a valid/stolen token) cannot proceed without it.
    const isPasswordValid = await bcrypt.compare(password, user.password || '');
    if (!isPasswordValid) {
      throw new BadRequestException('Senha incorreta');
    }

    const normalizedNew = newEmail.trim().toLowerCase();
    if (!normalizedNew) {
      throw new BadRequestException('Informe o novo email');
    }
    if (normalizedNew === (user.email || '').trim().toLowerCase()) {
      throw new BadRequestException('O novo email é igual ao atual');
    }

    // The new email must not already belong to any account (patient or doctor).
    const emailTaken = await this.isEmailInUse(normalizedNew, userId);
    if (emailTaken) {
      throw new BadRequestException('Este email já está em uso por outra conta');
    }

    const code = this.generateVerificationCode();
    user.pendingEmail = normalizedNew;
    user.emailChangeCode = code;
    user.emailChangeCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);
    await this.saveUser(user);

    await this.emailService.sendEmailChangeCode(normalizedNew, code, user.name);

    return { message: 'Código de confirmação enviado para o novo email' };
  }

  /**
   * Step 2: confirms the code sent to the new email and commits the change.
   * Also re-checks that the pending email is still free (avoids a race where
   * someone else registered it in the meantime) and notifies the OLD email.
   */
  async confirmEmailChange(userId: string, userType: string, code: string) {
    const user = await this.findUserById(userId, userType);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.pendingEmail || !user.emailChangeCode) {
      throw new BadRequestException('Nenhuma alteração de email pendente');
    }

    if (user.emailChangeCode !== code) {
      throw new BadRequestException('Código inválido');
    }

    if (!user.emailChangeCodeExpiry || new Date() > user.emailChangeCodeExpiry) {
      throw new BadRequestException('Código expirado');
    }

    const newEmail = user.pendingEmail.trim().toLowerCase();

    // Re-check availability at confirmation time.
    const emailTaken = await this.isEmailInUse(newEmail, userId);
    if (emailTaken) {
      // Clear the stale pending change so the user can restart cleanly.
      user.pendingEmail = null;
      user.emailChangeCode = null;
      user.emailChangeCodeExpiry = null;
      await this.saveUser(user);
      throw new BadRequestException('Este email já está em uso por outra conta');
    }

    const oldEmail = user.email;

    user.email = newEmail;
    user.emailVerified = true; // proven via the code sent to the new address
    user.pendingEmail = null;
    user.emailChangeCode = null;
    user.emailChangeCodeExpiry = null;
    await this.saveUser(user);

    // Audit trail (REQ-AUD): record the email change on the user resource.
    await this.auditService.recordSecurityEvent(AuditAction.UPDATE, {
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
      metadata: { field: 'email', changed: true },
    });

    // Notify the previous email so the owner can react to an unwanted change.
    await this.emailService.sendEmailChangedNotice(oldEmail, newEmail, user.name);

    const doctorContext =
      user.type === 'doctor' ? await this.getDoctorAuthContext(user.id) : undefined;

    return {
      message: 'Email alterado com sucesso',
      user: this.sanitizeUser(user, doctorContext),
    };
  }

  /** True if the email already belongs to any account other than excludeUserId. */
  private async isEmailInUse(email: string, excludeUserId: string): Promise<boolean> {
    const normalized = email.trim().toLowerCase();

    const doctor = await this.doctorRepository.findOne({ where: { email: normalized } });
    if (doctor && doctor.id !== excludeUserId) {
      return true;
    }

    const patient = await this.patientRepository.findOne({
      where: { email: normalized, isShadow: false },
    });
    if (patient && patient.id !== excludeUserId) {
      return true;
    }

    return false;
  }

  /**
   * Ensures the given CPF (11 digits) isn't already used by another active
   * account (patient or doctor). Shadow patients are ignored so the shadow /
   * merge model keeps working. Throws a ConflictException WITHOUT echoing the
   * CPF value, to avoid leaking it in error messages.
   */
  private async assertCpfAvailable(cpf: string, excludeUserId?: string): Promise<void> {
    if (!cpf) return;

    const doctor = await this.doctorRepository.findOne({ where: { cpf } });
    if (doctor && doctor.id !== excludeUserId) {
      throw new ConflictException('CPF já cadastrado');
    }

    const patient = await this.patientRepository.findOne({
      where: { cpf, isShadow: false },
    });
    if (patient && patient.id !== excludeUserId) {
      throw new ConflictException('CPF já cadastrado');
    }
  }

  /**
   * Ensures the given username isn't already used by another patient.
   * Unlike CPF/phone, there's no "shadow accounts may share a value"
   * carve-out — shadow patients never have a username at all (always
   * null), so this simply checks the whole table.
   */
  private async assertUsernameAvailable(username: string, excludeUserId?: string): Promise<void> {
    const patient = await this.patientRepository.findOne({ where: { username } });
    if (patient && patient.id !== excludeUserId) {
      throw new ConflictException('Nome de usuário já está em uso');
    }
  }

  /**
   * Ensures the given phone isn't already used by another active account
   * (patient or doctor). Shadow patients are ignored, like the CPF check.
   * Compared on normalized digits so masked/unmasked values match. Throws a
   * ConflictException WITHOUT echoing the phone value.
   */
  private async assertPhoneAvailable(phone: string, excludeUserId?: string): Promise<void> {
    const normalized = (phone || '').replace(/\D/g, '');
    if (!normalized) return;

    // Direct indexed lookup on the DB-maintained `phoneNormalized` column
    // (see migration 1829) instead of scanning every row.
    const doctorClash = await this.doctorRepository
      .createQueryBuilder('doctor')
      .where('doctor.phoneNormalized = :normalized', { normalized })
      .andWhere(excludeUserId ? 'doctor.id != :excludeUserId' : '1=1', { excludeUserId })
      .getExists();
    if (doctorClash) {
      throw new ConflictException('Celular já cadastrado');
    }

    const patientClash = await this.patientRepository
      .createQueryBuilder('patient')
      .where('patient.phoneNormalized = :normalized', { normalized })
      .andWhere('patient.isShadow = :isShadow', { isShadow: false })
      .andWhere(excludeUserId ? 'patient.id != :excludeUserId' : '1=1', { excludeUserId })
      .getExists();
    if (patientClash) {
      throw new ConflictException('Celular já cadastrado');
    }
  }

  /**
   * Pre-flight availability check used by the profile edit screen BEFORE the
   * email verification code is sent, so a taken CPF/phone is reported inline on
   * the right field instead of only after the user types the token.
   *
   * Returns the list of conflicting field names (subset of 'cpf' | 'phone').
   * Invalid CPF format is reported as a 'cpf' conflict too (the client shows a
   * field error either way). Never throws for conflicts — it reports them.
   */
  async checkProfileAvailability(
    userId: string,
    data: { cpf?: string; phone?: string },
  ): Promise<{ conflicts: string[] }> {
    const conflicts: string[] = [];

    if (data.cpf !== undefined && data.cpf !== null && data.cpf !== '') {
      if (!isValidCpf(data.cpf)) {
        conflicts.push('cpf');
      } else {
        try {
          await this.assertCpfAvailable(normalizeCpf(data.cpf), userId);
        } catch {
          conflicts.push('cpf');
        }
      }
    }

    if (data.phone !== undefined && data.phone !== null && data.phone !== '') {
      try {
        await this.assertPhoneAvailable(data.phone, userId);
      } catch {
        conflicts.push('phone');
      }
    }

    return { conflicts };
  }

  private async generateToken(user: AuthUser) {
    const payload: Record<string, string | null> = {
      email: user.email,
      sub: user.id,
      type: user.type,
    };

    if (user.type === 'doctor') {
      const doctorContext = await this.getDoctorAuthContext(user.id);
      payload.role = doctorContext.role;
      payload.activeClinicId = doctorContext.activeClinicId;
    }

    return this.jwtService.sign(payload);
  }

  private async getDoctorAuthContext(doctorId: string): Promise<DoctorAuthContext> {
    const membership = await this.clinicMembershipRepository.findOne({
      where: { professionalId: doctorId, isActive: true },
      order: { createdAt: 'ASC' },
    });

    return {
      role: membership?.role || ProfessionalRole.DOCTOR,
      activeClinicId: membership?.clinicId || null,
    };
  }

  private isRoleProfile(user: LoginUser): user is ClinicAdminProfile | Secretary {
    return !('type' in user);
  }

  private async findLoginUserByEmail(email: string, loginAs?: string): Promise<LoginUser | null> {
    const normalizedEmail = email.trim().toLowerCase();

    // If explicitly requesting patient login (mobile)
    if (loginAs === 'patient') {
      const patient = await this.patientRepository.findOne({
        where: { email: normalizedEmail, isShadow: false },
      });
      if (patient) return patient;
      // Fallback: try shadow accounts for activation flow
      return null;
    }

    // Default order: clinicAdmin → secretary → doctor → patient
    const clinicAdmin = await this.clinicAdminProfileRepository.findOne({
      where: { email: normalizedEmail },
    });
    if (clinicAdmin) return clinicAdmin;

    const secretary = await this.secretaryRepository.findOne({
      where: { email: normalizedEmail, isActive: true },
    });
    if (secretary) return secretary;

    const doctor = await this.doctorRepository.findOne({ where: { email: normalizedEmail } });
    if (doctor) return doctor;

    const patient = await this.patientRepository.findOne({
      where: { email: normalizedEmail, isShadow: false },
    });
    if (patient) return patient;

    return null;
  }

  private async findUserByEmail(email: string): Promise<AuthUser | null> {
    const normalizedEmail = email.trim().toLowerCase();

    // Order must match findLoginUserByEmail: doctor first, then patient.
    // This ensures forgot-password/reset-password targets the same entity that login will use.
    const doctor = await this.doctorRepository.findOne({ where: { email: normalizedEmail } });
    if (doctor) {
      return doctor;
    }

    // Only find active (non-shadow) patient accounts
    const patient = await this.patientRepository.findOne({
      where: { email: normalizedEmail, isShadow: false },
    });
    if (patient) {
      return patient;
    }

    return null;
  }

  private async findAnyShadowByEmail(email: string): Promise<Patient | null> {
    const normalizedEmail = email.trim().toLowerCase();
    return this.patientRepository.findOne({
      where: { email: normalizedEmail, isShadow: true },
    });
  }

  private async findUserById(userId: string, userType?: string): Promise<AuthUser | null> {
    if (userType === 'patient') {
      return this.patientRepository.findOne({ where: { id: userId } });
    }

    if (userType === 'doctor') {
      return this.doctorRepository.findOne({ where: { id: userId } });
    }

    const patient = await this.patientRepository.findOne({ where: { id: userId } });
    if (patient) {
      return patient;
    }

    return this.doctorRepository.findOne({ where: { id: userId } });
  }

  /**
   * Returns the current user in the SAME shape as `login`, so the client can
   * refresh fields that go stale on the device — most importantly the
   * `profileImage`, which the global presign interceptor re-signs on every
   * response (stored presigned URLs expire ~15 min, so the copy saved at login
   * breaks after a reload). No token is issued here: the caller already has one.
   */
  async getCurrentUser(userId: string, userType?: string) {
    const user = await this.findUserById(userId, userType);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const doctorContext =
      user.type === 'doctor' ? await this.getDoctorAuthContext(user.id) : undefined;

    return this.sanitizeUser(user, doctorContext);
  }

  private async syncProfessionalDataToRoleProfiles(doctor: Doctor): Promise<void> {
    const updatedFields = {
      name: doctor.name,
      email: doctor.email,
      password: doctor.password || null,
      phone: doctor.phone,
      profileImage: doctor.profileImage || null,
      gender: doctor.gender || null,
      birthDate: doctor.birthDate || null,
      cpf: doctor.cpf || null,
    };

    await this.clinicAdminProfileRepository.update({ professionalId: doctor.id }, updatedFields);
  }

  async mergeShadowAccounts(primaryPatientId: string, email: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();

    // Find all shadow patients with the same email, excluding the primary
    const shadows = await this.patientRepository.find({
      where: { email: normalizedEmail, isShadow: true },
    });

    const shadowsToMerge = shadows.filter((s) => s.id !== primaryPatientId);

    if (shadowsToMerge.length === 0) return;

    const queryRunner = this.patientRepository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      for (const shadow of shadowsToMerge) {
        const shadowId = shadow.id;

        // Migrate all related data to the primary patient
        await queryRunner.query('UPDATE `appointments` SET `patientId` = ? WHERE `patientId` = ?', [
          primaryPatientId,
          shadowId,
        ]);
        await queryRunner.query('UPDATE `medications` SET `patientId` = ? WHERE `patientId` = ?', [
          primaryPatientId,
          shadowId,
        ]);
        await queryRunner.query('UPDATE `exams` SET `patientId` = ? WHERE `patientId` = ?', [
          primaryPatientId,
          shadowId,
        ]);
        await queryRunner.query(
          'UPDATE `patient_diseases` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `patient_allergies` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `patient_vaccines` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `doctor_access_requests` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `patient_access_logs` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );

        // Issued clinical documents. These were MISSING from the merge until
        // 22/10/2026: a shadow patient's prescriptions, reports, certificates,
        // exam requests, surgeries and attachments stayed behind on the old
        // row, so they silently disappeared from the patient's view once the
        // account was activated. Same reparenting as everything above.
        await queryRunner.query(
          'UPDATE `prescriptions` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query('UPDATE `reports` SET `patientId` = ? WHERE `patientId` = ?', [
          primaryPatientId,
          shadowId,
        ]);
        await queryRunner.query('UPDATE `certificates` SET `patientId` = ? WHERE `patientId` = ?', [
          primaryPatientId,
          shadowId,
        ]);
        await queryRunner.query(
          'UPDATE `exam_requests` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `patient_surgeries` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        await queryRunner.query(
          'UPDATE `medical_attachments` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );

        // Migrate dependents: transfer admin responsibility to the primary patient
        await queryRunner.query(
          'UPDATE `dependents` SET `adminResponsibleId` = ? WHERE `adminResponsibleId` = ?',
          [primaryPatientId, shadowId],
        );

        // Migrate the responsibles join table, avoiding duplicate (dependentId, patientId) rows
        await queryRunner.query(
          'UPDATE IGNORE `dependent_responsibles` SET `patientId` = ? WHERE `patientId` = ?',
          [primaryPatientId, shadowId],
        );
        // Remove any leftover rows that couldn't be updated due to an existing duplicate
        await queryRunner.query('DELETE FROM `dependent_responsibles` WHERE `patientId` = ?', [
          shadowId,
        ]);

        // Create doctor permission for the doctor who created this shadow
        if (shadow.doctorCreatorId) {
          const existingPermission = await queryRunner.query(
            'SELECT id FROM `doctor_permissions` WHERE `doctorId` = ? AND `patientId` = ? AND `revokedAt` IS NULL LIMIT 1',
            [shadow.doctorCreatorId, primaryPatientId],
          );
          if (existingPermission.length === 0) {
            await queryRunner.query(
              'INSERT INTO `doctor_permissions` (`id`, `doctorId`, `patientId`, `createdAt`, `updatedAt`) VALUES (UUID(), ?, ?, NOW(), NOW())',
              [shadow.doctorCreatorId, primaryPatientId],
            );
          }
        }

        // Delete the merged shadow
        await queryRunner.query('DELETE FROM `patients` WHERE `id` = ?', [shadowId]);
      }

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      console.error('Shadow merge failed:', error);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private async saveUser(user: AuthUser): Promise<AuthUser> {
    if (user.type === 'doctor') {
      const savedDoctor = await this.doctorRepository.save(user as Doctor);
      await this.syncProfessionalDataToRoleProfiles(savedDoctor);
      return savedDoctor;
    }

    return this.patientRepository.save(user as Patient);
  }

  /**
   * E-mail verification code for login/resend of an unverified account.
   * While the current code is still valid it is kept (only its expiry is
   * renewed), so every e-mail the user received in that window carries the
   * same code. Before, each login/resend minted a new code and the code in
   * an earlier e-mail failed with "Código inválido" — e.g. the same account
   * signed in on two phones, or the user logging in again before typing it.
   */
  emailVerificationCodeFor(
    user: { verificationCode?: string | null; verificationCodeExpiry?: Date | null },
    now = new Date(),
  ): string {
    const valid =
      !!user.verificationCode &&
      !!user.verificationCodeExpiry &&
      new Date(user.verificationCodeExpiry).getTime() > now.getTime();
    const code = valid ? (user.verificationCode as string) : this.generateVerificationCode();
    user.verificationCode = code;
    user.verificationCodeExpiry = new Date(now.getTime() + 15 * 60 * 1000);
    return code;
  }

  private generateVerificationCode(): string {
    return Math.floor(100000 + Math.random() * 900000).toString();
  }

  private sanitizeUser(user: any, doctorContext?: DoctorAuthContext) {
    const { password, verificationCode, passwordResetCode, ...result } = user;

    if (user?.type === 'doctor') {
      result.role = doctorContext?.role || ProfessionalRole.DOCTOR;
      result.activeClinicId = doctorContext?.activeClinicId || null;
    }

    // Ensure emailVerified is always present
    if (result.emailVerified === undefined) {
      result.emailVerified = true;
    }

    return result;
  }

  async requestAccountDeletion(userId: string, userType: string) {
    const user = await this.findUserById(userId, userType);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    user.verificationCode = verificationCode;
    user.verificationCodeExpiry = verificationCodeExpiry;

    await this.saveUser(user);
    await this.emailService.sendAccountDeletionCode(user.email, verificationCode, user.name);

    return {
      message: 'Verification code sent to email',
    };
  }

  /**
   * Public (unauthenticated) deletion request, submitted from the web form
   * linked in Google Play's Data Safety section. Google requires that URL to
   * be reachable without installing or signing into the app.
   *
   * This records and acknowledges the request; it does NOT delete anything.
   * The actual deletion still runs through the authenticated,
   * email-code-confirmed flow (`requestAccountDeletion` → `deleteAccount`),
   * because a public endpoint cannot prove who the requester is.
   *
   * Always returns the same response whether or not an account exists for the
   * email. Confirming existence here would turn the form into an account
   * enumeration oracle for a health app — i.e. it would leak who is a patient.
   */
  async requestDataDeletion(dto: RequestDataDeletionDto) {
    const email = dto.email.trim().toLowerCase();
    const protocol = this.generateDeletionProtocol();

    const requestTypeLabel =
      dto.requestType === DeletionRequestType.DATA_ONLY
        ? 'exclusão de dados (mantendo a conta)'
        : 'exclusão de conta e dados';

    // Looked up only to tag the audit trail — never reflected in the response.
    const [patient, doctor] = await Promise.all([
      this.patientRepository.findOne({ where: { email }, select: ['id'] }),
      this.doctorRepository.findOne({ where: { email }, select: ['id'] }),
    ]);
    const matchedUserId = patient?.id || doctor?.id || null;

    await this.auditService.recordSecurityEvent(AuditAction.CONSENT_REVOKED, {
      resourceType: AuditResourceType.USER,
      resourceId: matchedUserId || undefined,
      success: true,
      reason: 'PUBLIC_DELETION_REQUEST',
      metadata: {
        protocol,
        requestType: dto.requestType,
        // The email is the subject of the request, so it belongs in the trail.
        // Name/phone/reason are kept as submitted for the operator to act on.
        email,
        fullName: dto.fullName.trim(),
        phone: dto.phone?.trim() || null,
        reason: dto.reason?.trim() || null,
        accountFound: !!matchedUserId,
      },
    });

    await this.emailService.sendDeletionRequestReceipt({
      email,
      fullName: dto.fullName.trim(),
      protocol,
      requestTypeLabel,
      privacyInbox: this.configService.get<string>('PRIVACY_INBOX_EMAIL'),
    });

    return {
      protocol,
      message:
        'Solicitação registrada. Enviamos uma confirmação para o email informado e responderemos em até 15 dias, conforme a LGPD.',
    };
  }

  /** Human-quotable protocol, e.g. "HIS-20260404-7X3K9A". */
  private generateDeletionProtocol(): string {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += alphabet[randomInt(alphabet.length)];
    }
    return `HIS-${date}-${suffix}`;
  }

  async deleteAccount(userId: string, userType: string, verificationCode?: string) {
    const user = await this.findUserById(userId, userType);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!verificationCode) {
      throw new BadRequestException('Verification code is required');
    }

    if (user.verificationCode !== verificationCode) {
      throw new BadRequestException('Invalid verification code');
    }

    if (!user.verificationCodeExpiry || new Date() > user.verificationCodeExpiry) {
      throw new BadRequestException('Verification code expired');
    }

    // Files stored outside the DB (MinIO/S3). Collected during the transaction
    // and deleted AFTER a successful commit (file deletion is not
    // transactional, so we never remove files for a rolled-back delete).
    const filesToDelete: string[] = [];

    // Set when the account had a medical record and was therefore anonymised
    // and retained instead of erased. Changes both the audit reason and the
    // message returned to the user — they are entitled to know their clinical
    // record was kept, and why.
    let retainedRecord = false;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      if (userType === 'patient') {
        // 1) Dependents where this user is an admin (via the join flag — there
        //    can be multiple admins now). A dependent is only DELETED when this
        //    user is its ONLY admin; when another admin remains, we simply
        //    unlink this user (and hand over the legacy root pointer).
        const adminRows: { dependentId: string }[] = await queryRunner.query(
          'SELECT `dependentId` FROM `dependent_responsibles` WHERE `patientId` = ? AND `isAdmin` = 1',
          [userId],
        );
        const adminDependentIds = adminRows.map((d) => d.dependentId);

        for (const depId of adminDependentIds) {
          const admins: { patientId: string }[] = await queryRunner.query(
            'SELECT `patientId` FROM `dependent_responsibles` WHERE `dependentId` = ? AND `isAdmin` = 1',
            [depId],
          );
          const otherAdmins = admins.map((a) => a.patientId).filter((pid) => pid !== userId);

          if (otherAdmins.length > 0) {
            // Another admin keeps the dependent: just remove this user's link.
            await queryRunner.query(
              'DELETE FROM `dependent_responsibles` WHERE `dependentId` = ? AND `patientId` = ?',
              [depId, userId],
            );
            // Keep the legacy root pointer valid if it was this user.
            await queryRunner.query(
              'UPDATE `dependents` SET `adminResponsibleId` = ? WHERE `id` = ? AND `adminResponsibleId` = ?',
              [otherAdmins[0], depId, userId],
            );
            continue;
          }

          // Sole admin. The dependent cannot be erased if it has a medical
          // record of its own: the CFM retention duty applies to the minor's
          // record too, and once this account is gone there would be nobody
          // left to exercise the minor's rights over it.
          //
          // Blocking is the honest outcome here. Silently keeping an orphan
          // dependent would leave a minor's health data with no responsible
          // party, and deleting it would breach the retention duty — so the
          // user is asked to hand over responsibility first. The platform
          // already supports multiple responsibles, so the path exists.
          const dependentHasRecord = await this.retentionService.hasMedicalRecord(
            queryRunner,
            depId,
            { isDependent: true },
          );
          if (dependentHasRecord) {
            const depRow: { name: string }[] = await queryRunner.query(
              'SELECT `name` FROM `dependents` WHERE `id` = ?',
              [depId],
            );
            const depName = depRow[0]?.name || 'dependente';
            throw new BadRequestException(
              `Não é possível excluir sua conta: o dependente "${depName}" possui ` +
                `prontuário médico, que deve ser preservado por 20 anos conforme a ` +
                `Resolução CFM 1.821/2007. Adicione outro responsável para esse ` +
                `dependente antes de excluir sua conta.`,
            );
          }

          // No record → safe to erase the dependent and its data.
          await this.collectAndDeletePatientScopedData(queryRunner, depId, filesToDelete, {
            isDependent: true,
          });
          await queryRunner.query(
            'DELETE FROM `dependent_responsible_invites` WHERE `dependentId` = ?',
            [depId],
          );
          await queryRunner.query('DELETE FROM `dependent_responsibles` WHERE `dependentId` = ?', [
            depId,
          ]);
          await queryRunner.query('DELETE FROM `dependents` WHERE `id` = ?', [depId]);
        }

        // 2) The user's own data (patient-scoped). Scheduling/tracking data
        //    is always erased; issued clinical documents are not touched here
        //    — step 6 decides whether they must be retained.
        await this.collectAndDeletePatientScopedData(queryRunner, userId, filesToDelete, {
          isDependent: false,
        });

        // 3) The user's links/invites as a responsible of OTHER people's
        //    dependents (they are not admin of these, otherwise handled above).
        await queryRunner.query('DELETE FROM `dependent_responsibles` WHERE `patientId` = ?', [
          userId,
        ]);
        await queryRunner.query(
          'DELETE FROM `dependent_responsible_invites` WHERE `inviterPatientId` = ? OR `inviteePatientId` = ?',
          [userId, userId],
        );

        // 4) Notifications and push tokens (no FK; must be removed explicitly).
        await queryRunner.query(
          "DELETE FROM `notifications` WHERE `user_id` = ? AND `user_type` = 'patient'",
          [userId],
        );
        await queryRunner.query(
          "DELETE FROM `device_tokens` WHERE `userId` = ? AND `userType` = 'patient'",
          [userId],
        );

        // 4b) "Saúde do dia a dia" — self-tracking data, not a medical record,
        //     so it is always erased. Explicit because a retained record
        //     (step 6) keeps the `patients` row and the FK CASCADE won't fire.
        for (const table of ['health_entries', 'health_daily_metrics', 'health_goals']) {
          await queryRunner.query(`DELETE FROM \`${table}\` WHERE \`patientId\` = ?`, [userId]);
        }

        // 4c) Hispora Benefícios — points, ledger and fraud flags. Not a medical
        //     record and no legal retention duty, so always erased (fraud_reviews
        //     go with their fraud_events via FK CASCADE).
        //     Coupons too: their provider logs/webhooks (keyed by redemption),
        //     then the redemptions (timeline events go via FK CASCADE). The
        //     provider only ever had a pseudonymous customer reference.
        for (const table of ['coupon_provider_logs', 'coupon_webhook_events']) {
          await queryRunner.query(
            `DELETE FROM \`${table}\` WHERE \`redemptionId\` IN
               (SELECT \`id\` FROM \`coupon_redemptions\` WHERE \`patientId\` = ?)`,
            [userId],
          );
        }
        for (const table of [
          'coupon_redemptions',
          'fraud_events',
          'points_transactions',
          'reward_wallets',
        ]) {
          await queryRunner.query(`DELETE FROM \`${table}\` WHERE \`patientId\` = ?`, [userId]);
        }

        // 5) The user's own profile image (erased either way).
        const patientRow: { profileImage: string | null }[] = await queryRunner.query(
          'SELECT `profileImage` FROM `patients` WHERE `id` = ?',
          [userId],
        );
        if (patientRow[0]?.profileImage) {
          filesToDelete.push(patientRow[0].profileImage);
        }

        // 6) Hard delete vs. retention.
        //
        // CFM Res. 1.821/2007 requires keeping the medical record for 20
        // years from the last entry, and LGPD art. 16 allows retaining data
        // to meet a legal obligation — so an account that produced clinical
        // documents cannot simply be erased. What CAN (and must) be erased is
        // the person's identity as a platform user, which is what
        // `anonymisePatientForRetention` does.
        //
        // No clinical documents → nothing to retain → genuine hard delete,
        // exactly as before.
        const patientHasRecord = await this.retentionService.hasMedicalRecord(queryRunner, userId, {
          isDependent: false,
        });

        if (patientHasRecord) {
          const retentionUntil = await this.retentionService.computeRetentionUntil(
            queryRunner,
            userId,
          );
          await this.retentionService.anonymisePatientForRetention(
            queryRunner,
            userId,
            retentionUntil,
          );
          retainedRecord = true;
        } else {
          await queryRunner.query('DELETE FROM `patients` WHERE `id` = ?', [userId]);
        }
      } else if (userType === 'doctor') {
        await queryRunner.query('DELETE FROM `doctor_access_requests` WHERE `doctorId` = ?', [
          userId,
        ]);
        await queryRunner.query('DELETE FROM `doctor_permissions` WHERE `doctorId` = ?', [userId]);
        await queryRunner.query('DELETE FROM `clinic_memberships` WHERE `professionalId` = ?', [
          userId,
        ]);
        await queryRunner.query('DELETE FROM `doctor_documents` WHERE `doctorId` = ?', [userId]);
        await queryRunner.query('DELETE FROM `clinic_admin_profiles` WHERE `professionalId` = ?', [
          userId,
        ]);
        await queryRunner.query('DELETE FROM `secretary_profiles` WHERE `professionalId` = ?', [
          userId,
        ]);
        await queryRunner.query(
          "DELETE FROM `notifications` WHERE `user_id` = ? AND `user_type` = 'doctor'",
          [userId],
        );
        await queryRunner.query(
          "DELETE FROM `device_tokens` WHERE `userId` = ? AND `userType` = 'doctor'",
          [userId],
        );

        // Same rule as for patients, for the same reason: the professional's
        // name and CRM are what authenticate every document they signed, so
        // a doctor who issued any document is retained and anonymised rather
        // than deleted.
        const doctorHasRecord = await this.retentionService.doctorHasIssuedDocuments(
          queryRunner,
          userId,
        );

        if (doctorHasRecord) {
          const retentionUntil = await this.retentionService.computeRetentionUntil(
            queryRunner,
            userId,
            { isDoctor: true },
          );
          await this.retentionService.anonymiseDoctorForRetention(
            queryRunner,
            userId,
            retentionUntil,
          );
          retainedRecord = true;
        } else {
          await queryRunner.query('DELETE FROM `doctors` WHERE `id` = ?', [userId]);
        }
      }

      // REQ-AUD-003/004 — Audit inside the same transaction. The reason
      // distinguishes a true erasure from a retention, so the audit trail
      // shows which legal basis applied.
      await this.auditService.recordDelete(AuditResourceType.USER, userId, {
        patientId: userType === 'patient' ? userId : undefined,
        reason: retainedRecord
          ? 'ACCOUNT_DELETION_REQUESTED_RECORD_RETAINED'
          : 'ACCOUNT_DELETION_REQUESTED',
        queryRunner,
      });

      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    // Best-effort cleanup of stored files. Runs only after a successful commit;
    // a failure here must not fail the account deletion (DB is already clean).
    await this.deleteStoredFiles(filesToDelete);

    // Transparency: the user asked for erasure, so if part of their data had
    // to be kept they are told so, with the reason — rather than receiving a
    // blanket "deleted successfully" that isn't the whole truth.
    return {
      message: retainedRecord
        ? 'Conta excluída. Seus dados de acesso e contato foram removidos. ' +
          'O conteúdo clínico já registrado é mantido pelo prazo legal de 20 anos ' +
          '(Resolução CFM 1.821/2007) e, após esse prazo, será eliminado.'
        : 'Account deleted successfully',
      recordRetained: retainedRecord,
    };
  }

  /**
   * Deletes every record scoped to a given patient/dependent id inside the
   * provided transaction and pushes any stored file URLs (exam results) into
   * `filesToDelete` for post-commit cleanup.
   *
   * Appointments/medications/exams for a dependent are keyed by `dependentId`;
   * for a patient they are keyed by `patientId`. All other sub-resources
   * (diseases/allergies/vaccines/surgeries/exam_schedules/access logs) are keyed
   * by `patientId`, which — for a dependent — holds the dependent's own id.
   */
  private async collectAndDeletePatientScopedData(
    queryRunner: import('typeorm').QueryRunner,
    id: string,
    filesToDelete: string[],
    opts: { isDependent: boolean },
  ) {
    const ownerColumn = opts.isDependent ? 'dependentId' : 'patientId';

    // Collect exam result files before deleting the exam rows.
    const examRows: { resultFile: string | null; resultFiles: string | string[] | null }[] =
      await queryRunner.query(
        `SELECT \`resultFile\`, \`resultFiles\` FROM \`exams\` WHERE \`${ownerColumn}\` = ?`,
        [id],
      );
    for (const exam of examRows) {
      if (exam.resultFile) filesToDelete.push(exam.resultFile);
      if (exam.resultFiles) {
        const arr = Array.isArray(exam.resultFiles)
          ? exam.resultFiles
          : this.safeParseJsonArray(exam.resultFiles);
        for (const url of arr) if (url) filesToDelete.push(url);
      }
    }

    // Appointments / medications / exams (dependent- or patient-keyed).
    await queryRunner.query(`DELETE FROM \`appointments\` WHERE \`${ownerColumn}\` = ?`, [id]);
    await queryRunner.query(`DELETE FROM \`medications\` WHERE \`${ownerColumn}\` = ?`, [id]);
    await queryRunner.query(`DELETE FROM \`exams\` WHERE \`${ownerColumn}\` = ?`, [id]);

    // Exam schedules (+ items via cascade) are keyed by patientId, which holds
    // the dependent id for dependents.
    await queryRunner.query(
      'DELETE FROM `exam_schedule_items` WHERE `examScheduleId` IN (SELECT `id` FROM `exam_schedules` WHERE `patientId` = ?)',
      [id],
    );
    await queryRunner.query('DELETE FROM `exam_schedules` WHERE `patientId` = ?', [id]);

    // Patient sub-resources (all keyed by patientId = this id).
    await queryRunner.query('DELETE FROM `patient_surgeries` WHERE `patientId` = ?', [id]);
    await queryRunner.query('DELETE FROM `patient_diseases` WHERE `patientId` = ?', [id]);
    await queryRunner.query('DELETE FROM `patient_allergies` WHERE `patientId` = ?', [id]);
    await queryRunner.query('DELETE FROM `patient_vaccines` WHERE `patientId` = ?', [id]);
    await queryRunner.query('DELETE FROM `patient_access_logs` WHERE `patientId` = ?', [id]);

    // Doctor access requests / permissions reference either patients or
    // dependents depending on context; clear both keys.
    await queryRunner.query(`DELETE FROM \`doctor_access_requests\` WHERE \`${ownerColumn}\` = ?`, [
      id,
    ]);
    await queryRunner.query(`DELETE FROM \`doctor_permissions\` WHERE \`${ownerColumn}\` = ?`, [
      id,
    ]);

    if (opts.isDependent) {
      // A dependent may also have its profile image stored.
      const depRow: { profileImage: string | null }[] = await queryRunner.query(
        'SELECT `profileImage` FROM `dependents` WHERE `id` = ?',
        [id],
      );
      if (depRow[0]?.profileImage) filesToDelete.push(depRow[0].profileImage);
    }
  }

  private safeParseJsonArray(value: string): string[] {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private async deleteStoredFiles(urls: string[]) {
    const unique = Array.from(new Set(urls.filter(Boolean)));
    for (const url of unique) {
      await this.uploadService.deleteFile(url).catch(() => {
        // Non-fatal: the account is already deleted; a stale file is acceptable.
      });
    }
  }

  async sendProfileUpdateVerification(userId: string, userType: string) {
    const user = await this.findUserById(userId, userType);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const verificationCode = this.generateVerificationCode();
    const verificationCodeExpiry = new Date(Date.now() + 15 * 60 * 1000);

    user.verificationCode = verificationCode;
    user.verificationCodeExpiry = verificationCodeExpiry;

    await this.saveUser(user);
    await this.emailService.sendEmailVerificationCode(
      user.email,
      verificationCode,
      user.name,
      'profile-update',
    );

    return { message: 'Verification code sent to your email' };
  }

  async updateProfile(
    userId: string,
    userType: string,
    data: {
      name?: string;
      phone?: string;
      gender?: string;
      birthDate?: string;
      specialty?: string;
      crm?: string;
      crmNumber?: string;
      crmUf?: string;
      rqe?: string;
      cpf?: string;
      verificationCode?: string;
    },
    file?: Express.Multer.File,
  ) {
    // Only phone and CPF require the emailed verification code. Name, profile
    // photo, gender and birthDate are low-risk and save directly. Doctor
    // credential fields (specialty/crm/rqe) still require the code because
    // changing them invalidates the professional verification.
    const hasSensitiveChanges =
      data.phone ||
      data.specialty ||
      data.crm ||
      data.crmNumber ||
      data.crmUf ||
      data.cpf !== undefined ||
      data.rqe !== undefined;

    // Validate and normalize CPF once (applies to both doctor and patient).
    // Enforced on the backend so an invalid CPF can never be persisted, even if
    // the frontend validation is bypassed.
    let normalizedCpf: string | null | undefined;
    if (data.cpf !== undefined && data.cpf !== null && data.cpf !== '') {
      if (!isValidCpf(data.cpf)) {
        throw new BadRequestException('CPF inválido');
      }
      normalizedCpf = normalizeCpf(data.cpf);
      await this.assertCpfAvailable(normalizedCpf, userId);
    }

    // Phone uniqueness (defense in depth — the client pre-checks before sending
    // the code, but enforce here too so a taken phone can never be persisted).
    if (data.phone !== undefined && data.phone !== null && data.phone !== '') {
      await this.assertPhoneAvailable(data.phone, userId);
    }
    // Require verification code only for sensitive data changes (name/photo are
    // exempt).
    if (hasSensitiveChanges) {
      if (!data.verificationCode) {
        throw new BadRequestException('Verification code is required to update profile data');
      }

      const user = await this.findUserById(userId, userType);
      if (!user) {
        throw new NotFoundException('User not found');
      }

      if (user.verificationCode !== data.verificationCode) {
        throw new BadRequestException('Invalid verification code');
      }

      if (!user.verificationCodeExpiry || new Date() > user.verificationCodeExpiry) {
        throw new BadRequestException('Verification code expired');
      }

      // Clear the code after successful validation
      user.verificationCode = null;
      user.verificationCodeExpiry = null;
      await this.saveUser(user);
    }

    let profileImageUrl: string | null = null;
    if (file) {
      try {
        profileImageUrl = await this.uploadService.uploadFile(file, 'profiles');
      } catch (uploadError) {
        console.warn('Profile image upload failed:', uploadError.message);
      }
    }

    if (userType === 'doctor') {
      const doctor = await this.doctorRepository.findOne({ where: { id: userId } });
      if (!doctor) throw new NotFoundException('Doctor not found');

      /**
       * Credential fields were validated against the approved documents, so
       * changing them invalidates the verification: the doctor goes back to
       * review instead of silently keeping an "approved" badge for data nobody
       * checked. Only applied when the value actually changes.
       */
      // Resolve the incoming CRM (separate fields or legacy string) before
      // comparing, so re-sending the same registration in a different shape
      // isn't mistaken for a credential change — that would needlessly send
      // an approved doctor back to manual review.
      const crmProvided = !!(data.crmNumber || data.crmUf || data.crm);
      const nextCrm = crmProvided
        ? resolveCrmInput({
            crm: data.crm,
            // Fall back to the stored values so a partial update (only the UF,
            // say) doesn't wipe the other half.
            crmNumber: data.crmNumber ?? doctor.crmNumber,
            crmUf: data.crmUf ?? doctor.crmUf,
          })
        : null;

      if (nextCrm && crmProvided) {
        if (!nextCrm.crmNumber) {
          throw new BadRequestException('CRM inválido: informe crmNumber + crmUf.');
        }
        if (!nextCrm.crmUf) {
          throw new BadRequestException('Informe a UF do CRM (crmUf), ex: SP.');
        }
      }

      const credentialChanges: Record<string, { before?: unknown; after?: unknown }> = {};
      if (nextCrm && (nextCrm.crmNumber !== doctor.crmNumber || nextCrm.crmUf !== doctor.crmUf)) {
        credentialChanges.crm = { before: doctor.crm, after: nextCrm.crm };
      }
      if (data.rqe !== undefined && (data.rqe || null) !== (doctor.rqe || null)) {
        credentialChanges.rqe = { before: doctor.rqe, after: data.rqe || null };
      }
      if (data.specialty && data.specialty !== doctor.specialty) {
        credentialChanges.specialty = { before: doctor.specialty, after: data.specialty };
      }
      const credentialsChanged = Object.keys(credentialChanges).length > 0;

      if (data.name) doctor.name = data.name;
      if (data.phone) doctor.phone = data.phone;
      if (data.gender) doctor.gender = data.gender;
      if (data.birthDate) doctor.birthDate = new Date(data.birthDate);
      if (data.specialty) doctor.specialty = data.specialty;
      if (nextCrm) {
        doctor.crm = nextCrm.crm;
        doctor.crmNumber = nextCrm.crmNumber;
        doctor.crmUf = nextCrm.crmUf;
      }
      if (data.rqe !== undefined) doctor.rqe = data.rqe || null;
      if (normalizedCpf) doctor.cpf = normalizedCpf;
      if (profileImageUrl) doctor.profileImage = profileImageUrl;

      // Only an already-resolved verification needs to be reopened; a doctor
      // still PENDING/SUBMITTED is under review anyway.
      const wasResolved =
        doctor.verificationStatus === 'APPROVED' || doctor.verificationStatus === 'REJECTED';
      const reopenVerification = credentialsChanged && wasResolved;

      if (reopenVerification) {
        doctor.verificationStatus = 'SUBMITTED';
      }

      await this.doctorRepository.save(doctor);

      if (reopenVerification) {
        await this.reopenDoctorVerification(doctor, credentialChanges);
      }

      return {
        message: 'Profile updated',
        profileImage: doctor.profileImage,
        verificationStatus: doctor.verificationStatus,
        verificationReopened: reopenVerification,
      };
    }

    if (userType === 'patient') {
      const patient = await this.patientRepository.findOne({ where: { id: userId } });
      if (!patient) throw new NotFoundException('Patient not found');

      if (data.name) patient.name = data.name;
      if (data.phone) patient.phone = data.phone;
      if (data.gender) patient.gender = data.gender;
      if (data.birthDate) patient.birthDate = new Date(data.birthDate);
      if (normalizedCpf) patient.cpf = normalizedCpf;
      if (profileImageUrl) patient.profileImage = profileImageUrl;

      await this.patientRepository.save(patient);
      return { message: 'Profile updated', profileImage: patient.profileImage };
    }

    throw new ForbiddenException('Invalid user type');
  }

  /**
   * Sends the doctor's credential documents back to the review queue after a
   * CRM/RQE/specialty change, and records/notifies the reason.
   *
   * Documents already under review are left untouched; the others are reset to
   * PENDING so the back office re-checks them against the new credentials.
   */
  private async reopenDoctorVerification(
    doctor: Doctor,
    changedFields: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    const documents = await this.doctorDocumentRepository.find({
      where: { doctorId: doctor.id },
    });

    const toReset = documents.filter((doc) => doc.status !== 'PENDING');
    if (toReset.length > 0) {
      await this.doctorDocumentRepository.save(
        toReset.map((doc) => ({
          ...doc,
          status: 'PENDING',
          rejectionReason: null,
          reviewedAt: null,
          reviewedBy: null,
        })),
      );
    }

    await this.auditService.recordUpdate(
      AuditResourceType.PROFESSIONAL,
      doctor.id,
      {
        ...changedFields,
        verificationStatus: { before: 'APPROVED/REJECTED', after: 'SUBMITTED' },
      },
      { metadata: { reason: 'CREDENTIALS_CHANGED', documentsReset: toReset.length } },
    );

    const fields = Object.keys(changedFields)
      .map((f) => ({ crm: 'CRM', rqe: 'RQE', specialty: 'especialidade' })[f] || f)
      .join(', ');

    try {
      await this.notificationsService.createNotification(
        doctor.id,
        'doctor',
        'Verificação em reanálise',
        `Você alterou ${fields}. Seus documentos voltaram para análise da nossa equipe.`,
        'DOCTOR_VERIFICATION_REOPENED',
        { changedFields: Object.keys(changedFields) },
        doctor.id,
      );
    } catch {
      // Non-critical: the status change is already persisted and audited.
    }
  }
}
