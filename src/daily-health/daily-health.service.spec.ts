import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DailyHealthService } from './daily-health.service';
import { AppointmentStatus } from '../entities/appointment.entity';

/**
 * DailyHealthService with mocked repositories: idempotent entry sync,
 * per-metric validation, goals defaults, commitments/attendance rules.
 */
describe('DailyHealthService', () => {
  const PATIENT = 'patient-1';
  let entries: any;
  let goals: any;
  let days: any;
  let appointments: any;
  let exams: any;
  let service: DailyHealthService;
  let inserted: any[];

  beforeEach(() => {
    inserted = [];
    const qb = {
      insert: () => qb,
      into: () => qb,
      values: (v: any[]) => {
        inserted = v;
        return qb;
      },
      orIgnore: () => qb,
      execute: jest.fn(),
    };
    const repo = () => ({
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((x) => x),
      save: jest.fn((x) => Promise.resolve(x)),
      delete: jest.fn(),
      update: jest.fn(),
      createQueryBuilder: jest.fn(() => qb),
    });
    entries = repo();
    goals = repo();
    days = repo();
    appointments = repo();
    exams = repo();
    service = new DailyHealthService(entries, goals, days, appointments, exams);
  });

  const entry = (over: Record<string, any> = {}) => ({
    clientId: 'c1',
    metric: 'waterMl' as const,
    value: 250,
    measuredAt: new Date().toISOString(),
    ...over,
  });

  it('skips entries already synced and duplicates within the batch', async () => {
    entries.find.mockResolvedValue([{ clientId: 'c1' }]);
    const res = await service.syncEntries(PATIENT, {
      entries: [entry(), entry({ clientId: 'c2' }), entry({ clientId: 'c2' })],
    });
    expect(res).toEqual({ saved: 1 });
    expect(inserted.map((e) => e.clientId)).toEqual(['c2']);
    expect(inserted[0].patientId).toBe(PATIENT);
  });

  it('keeps workout details only on exercise entries', async () => {
    await service.syncEntries(PATIENT, {
      entries: [
        entry({
          metric: 'exerciseMinutes',
          value: 30,
          activity: 'running',
          intensity: 'moderate',
          kcal: 300,
        }),
        entry({ clientId: 'c2', activity: 'running' }),
      ],
    });
    expect(inserted[0]).toMatchObject({ activity: 'running', intensity: 'moderate', kcal: 300 });
    expect(inserted[1]).toMatchObject({ activity: null, kcal: null });
  });

  it('rejects values outside the metric range', async () => {
    await expect(
      service.syncEntries(PATIENT, { entries: [entry({ metric: 'weightKg', value: 900 })] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns default goals until the patient sets their own', async () => {
    expect(await service.getGoals(PATIENT)).toMatchObject({ steps: 6000, isDefault: true });
  });

  it('rejects entry ranges longer than the limit', async () => {
    await expect(
      service.listEntries(PATIENT, '2020-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('counts a completed appointment as attended', async () => {
    appointments.find.mockResolvedValue([
      {
        id: 'a1',
        doctorSpecialty: 'Cardiologia',
        dateTime: new Date('2026-12-30T13:00:00Z'),
        isCompleted: false,
        status: AppointmentStatus.COMPLETED,
        patientAttendedAt: null,
      },
    ]);
    const list = await service.listCommitments(
      PATIENT,
      '2026-12-30T03:00:00Z',
      '2026-12-31T03:00:00Z',
    );
    expect(list).toEqual([
      expect.objectContaining({
        type: 'appointment',
        title: 'Consulta · Cardiologia',
        attended: true,
      }),
    ]);
  });

  it('does not let a patient confirm someone else’s appointment', async () => {
    appointments.findOne.mockResolvedValue({
      id: 'a1',
      patientId: 'other',
      dependentId: null,
      dateTime: new Date(Date.now() - 3600_000),
    });
    await expect(service.setAttendance(PATIENT, 'appointment', 'a1', true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('does not allow confirming attendance long before the time', async () => {
    appointments.findOne.mockResolvedValue({
      id: 'a1',
      patientId: PATIENT,
      dependentId: null,
      dateTime: new Date(Date.now() + 5 * 3600_000),
    });
    await expect(service.setAttendance(PATIENT, 'appointment', 'a1', true)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('confirms attendance of an exam that already happened', async () => {
    exams.findOne.mockResolvedValue({
      id: 'e1',
      patientId: PATIENT,
      dependentId: null,
      scheduledDateTime: new Date(Date.now() - 3600_000),
      items: [{ examCatalog: { name: 'Hemograma' } }],
      patientAttendedAt: null,
    });
    const res = await service.setAttendance(PATIENT, 'exam', 'e1', true);
    expect(res).toMatchObject({ attended: true, title: 'Exame · Hemograma' });
    expect(exams.update).toHaveBeenCalledWith('e1', { patientAttendedAt: expect.any(Date) });
  });
});
