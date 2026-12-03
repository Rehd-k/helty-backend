import {
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PatientStatus, Prisma } from '@prisma/client';

jest.mock('../../common/utils/human-readable-id.util', () => ({
  generateHumanReadableId: () => 'TESTIDAB',
}));

import { PatientService } from './patient.service';

describe('PatientService.create similarity', () => {
  const staffId = 'staff-1';
  const req = { user: { sub: staffId } };

  const prisma = {
    staff: { findUnique: jest.fn() },
    patient: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
    },
    ward: { findUnique: jest.fn(), findMany: jest.fn() },
    hmo: { findUnique: jest.fn() },
  };

  let service: PatientService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PatientService(prisma as any);
    prisma.staff.findUnique.mockResolvedValue({ id: staffId });
    prisma.patient.findUnique.mockResolvedValue(null);
    prisma.ward.findMany.mockResolvedValue([{ id: 'opd', name: 'OPD' }]);
    prisma.ward.findUnique.mockResolvedValue({ id: 'opd', name: 'OPD' });
    prisma.patient.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'new-p', ...data }),
    );
  });

  it('returns 409 PATIENT_SIMILAR_MATCHES when candidates exist and forceCreate is absent', async () => {
    const candidates = [
      {
        id: 'dup-1',
        patientId: 'P1',
        firstName: 'Ada',
        surname: 'Okafor',
        otherName: null,
        dob: new Date('1990-05-12'),
        phoneNumber: null,
      },
    ];
    prisma.patient.findMany.mockResolvedValue(candidates);

    await expect(
      service.create(
        {
          firstName: 'Ada',
          surname: 'Okafor',
          dob: '1990-05-12',
        } as any,
        req,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'PATIENT_SIMILAR_MATCHES',
        candidates,
      }),
    });
    expect(prisma.patient.create).not.toHaveBeenCalled();
  });

  it('creates when forceCreate=true despite similar matches', async () => {
    prisma.patient.findMany.mockResolvedValue([
      { id: 'dup-1', firstName: 'Ada', surname: 'Okafor' },
    ]);

    await service.create(
      {
        firstName: 'Ada',
        surname: 'Okafor',
        dob: '1990-05-12',
        forceCreate: true,
      } as any,
      req,
    );

    expect(prisma.patient.create).toHaveBeenCalled();
  });

  it('hard-blocks duplicate phone even with forceCreate', async () => {
    prisma.patient.findUnique.mockResolvedValue({ id: 'other' });

    await expect(
      service.create(
        {
          firstName: 'Ada',
          surname: 'Okafor',
          dob: '1990-05-12',
          phoneNumber: '+2348012345678',
          forceCreate: true,
        } as any,
        req,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.patient.create).not.toHaveBeenCalled();
  });

  it('stores reported age and the selected HMO name', async () => {
    prisma.hmo.findUnique.mockResolvedValue({ id: 'hmo-1', name: 'Hygeia' });

    await service.create(
      {
        firstName: 'Ada',
        surname: 'Okafor',
        ageYears: 32,
        hmoId: 'hmo-1',
        forceCreate: true,
      } as any,
      req,
    );

    expect(prisma.patient.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ageYears: 32,
        hmoId: 'hmo-1',
        hmo: 'Hygeia',
      }),
    });
  });
});

describe('PatientService.mergePatients', () => {
  const survivorId = 'surv-1';
  const duplicateId = 'dup-1';
  const actorId = 'admin-1';

  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const tx = {
    patientDevice: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    patientWallet: {
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      delete: jest.fn(),
    },
    walletTransaction: { updateMany: jest.fn() },
    patientFamilyLink: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
      delete: jest.fn(),
      update: jest.fn(),
    },
    baby: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    appointment: { updateMany },
    appointmentNotification: { updateMany },
    admission: { updateMany },
    payment: { updateMany },
    medicalHistory: { updateMany },
    doctorReport: { updateMany },
    labReport: { updateMany },
    radiologyReport: { updateMany },
    prescription: { updateMany },
    patientMedicationDoseLog: { updateMany },
    prescriptionRefillRequest: { updateMany },
    consumableUsageEvent: { updateMany },
    invoice: { updateMany },
    encounter: { updateMany },
    labRequest: { updateMany },
    patientVitals: { updateMany },
    waitingPatient: { updateMany },
    patientAllergy: { updateMany },
    medicationOrder: { updateMany },
    medicationRequest: { updateMany },
    referral: { updateMany },
    patientComplaint: { updateMany },
    patientFeedback: { updateMany },
    emergencyRequest: { updateMany },
    safetyIncident: { updateMany },
    infectionCase: { updateMany },
    labOrder: { updateMany },
    dialysisSession: { updateMany },
    pregnancy: { updateMany },
    postnatalVisit: { updateMany },
    gynaeProcedure: { updateMany },
    surgeryRequest: { updateMany },
    radiologyOrder: { updateMany },
    patientArchivedEncounter: { updateMany },
    patient: {
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    },
  };

  const prisma = {
    patient: {
      findUnique: jest.fn(),
    },
    staff: { findUnique: jest.fn() },
    $transaction: jest.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
  };

  let service: PatientService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PatientService(prisma as any);
    prisma.staff.findUnique.mockResolvedValue({ id: actorId });
    prisma.patient.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === survivorId) return Promise.resolve({ id: survivorId });
      if (where.id === duplicateId) return Promise.resolve({ id: duplicateId });
      return Promise.resolve(null);
    });
    prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
  });

  it('rejects merging a patient into itself', async () => {
    await expect(
      service.mergePatients(survivorId, survivorId, actorId),
    ).rejects.toThrow(/different/);
  });

  it('reassigns FKs, clears duplicate uniques, and deletes duplicate', async () => {
    await service.mergePatients(survivorId, duplicateId, actorId);

    expect(tx.patientDevice.deleteMany).toHaveBeenCalledWith({
      where: { patientId: duplicateId },
    });
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { patientId: duplicateId },
      data: { patientId: survivorId },
    });
    expect(tx.patient.update).toHaveBeenCalledWith({
      where: { id: duplicateId },
      data: { phoneNumber: null, patientId: null },
    });
    expect(tx.patient.delete).toHaveBeenCalledWith({
      where: { id: duplicateId },
    });
  });

  it('allows Front Desk to merge one-time patient into registered survivor', async () => {
    prisma.patient.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === survivorId) {
        return Promise.resolve({ id: survivorId, patientId: 'HOSP001' });
      }
      if (where.id === duplicateId) {
        return Promise.resolve({ id: duplicateId, patientId: null });
      }
      return Promise.resolve(null);
    });

    await expect(
      service.mergePatients(survivorId, duplicateId, actorId, 'FRONT_DESK'),
    ).resolves.toMatchObject({ id: survivorId });
  });

  it('rejects Front Desk merge when survivor has no hospital ID', async () => {
    prisma.patient.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === survivorId) {
        return Promise.resolve({ id: survivorId, patientId: null });
      }
      if (where.id === duplicateId) {
        return Promise.resolve({ id: duplicateId, patientId: null });
      }
      return Promise.resolve(null);
    });

    await expect(
      service.mergePatients(survivorId, duplicateId, actorId, 'FRONT_DESK'),
    ).rejects.toThrow(/registered patient with a hospital ID/);
  });

  it('rejects Front Desk merge when duplicate already has hospital ID', async () => {
    prisma.patient.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === survivorId) {
        return Promise.resolve({ id: survivorId, patientId: 'HOSP001' });
      }
      if (where.id === duplicateId) {
        return Promise.resolve({ id: duplicateId, patientId: 'HOSP002' });
      }
      return Promise.resolve(null);
    });

    await expect(
      service.mergePatients(
        survivorId,
        duplicateId,
        actorId,
        'MEDICAL_RECORDS',
      ),
    ).rejects.toThrow(/one-time patients/);
  });

  it('allows Super Admin full merge of two registered patients', async () => {
    prisma.patient.findUnique.mockImplementation(({ where }: any) => {
      if (where.id === survivorId) {
        return Promise.resolve({ id: survivorId, patientId: 'HOSP001' });
      }
      if (where.id === duplicateId) {
        return Promise.resolve({ id: duplicateId, patientId: 'HOSP002' });
      }
      return Promise.resolve(null);
    });

    await expect(
      service.mergePatients(survivorId, duplicateId, actorId, 'SUPER_ADMIN'),
    ).resolves.toMatchObject({ id: survivorId });
  });
});

describe('PatientService.update', () => {
  const staffId = 'staff-1';
  const patientId = 'patient-uuid-1';
  const req = { user: { sub: staffId } };

  const prisma = {
    staff: { findUnique: jest.fn() },
    patient: { findUnique: jest.fn(), update: jest.fn() },
    hmo: { findUnique: jest.fn() },
    ward: { findUnique: jest.fn() },
  };

  let service: PatientService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PatientService(prisma as any);
    prisma.staff.findUnique.mockResolvedValue({ id: staffId });
    prisma.patient.findUnique.mockResolvedValue({
      id: patientId,
      patientId: 'O89UVJ9X',
    });
    prisma.patient.update.mockImplementation(({ data }) =>
      Promise.resolve({ id: patientId, ...data }),
    );
  });

  it('persists demographic fields including title, cardNo, and gender', async () => {
    await service.update(
      patientId,
      {
        title: 'Master',
        cardNo: '1234524',
        gender: 'Male',
        nationality: 'Nigeria',
        stateOfOrigin: 'Delta',
      },
      req,
    );

    expect(prisma.patient.update).toHaveBeenCalledWith({
      where: { id: patientId },
      data: expect.objectContaining({
        title: 'Master',
        cardNo: '1234524',
        gender: 'Male',
        nationality: 'Nigeria',
        stateOfOrigin: 'Delta',
        updatedBy: { connect: { id: staffId } },
      }),
    });
  });

  it('converts dob string to Date in the Prisma payload', async () => {
    await service.update(
      patientId,
      { dob: '2017-03-14T00:00:00.000Z' },
      req,
    );

    const call = prisma.patient.update.mock.calls[0][0];
    expect(call.data.dob).toBeInstanceOf(Date);
    expect(call.data.dob.toISOString()).toBe('2017-03-14T00:00:00.000Z');
  });

  it('connects hmoId and syncs legacy hmo text from provider name', async () => {
    const hmoUuid = 'hmo-uuid-1';
    prisma.hmo.findUnique.mockResolvedValue({
      id: hmoUuid,
      name: 'Test HMO',
    });

    await service.update(patientId, { hmoId: hmoUuid }, req);

    expect(prisma.patient.update).toHaveBeenCalledWith({
      where: { id: patientId },
      data: expect.objectContaining({
        hmoProvider: { connect: { id: hmoUuid } },
        hmo: 'Test HMO',
      }),
    });
  });

  it('connects wardId and sets OUTPATIENT status for OPD ward', async () => {
    const wardUuid = 'ward-opd-1';
    prisma.ward.findUnique.mockResolvedValue({ id: wardUuid, name: 'OPD' });

    await service.update(patientId, { wardId: wardUuid }, req);

    expect(prisma.patient.update).toHaveBeenCalledWith({
      where: { id: patientId },
      data: expect.objectContaining({
        ward: { connect: { id: wardUuid } },
        status: PatientStatus.OUTPATIENT,
      }),
    });
  });

  it('does not pass read-only keys like createdAt into Prisma data', async () => {
    await service.update(
      patientId,
      {
        surname: 'Updated',
        createdAt: '2026-03-14T07:58:11.162Z',
        createdBy: 'some staff',
      } as any,
      req,
    );

    const call = prisma.patient.update.mock.calls[0][0];
    expect(call.data).not.toHaveProperty('createdAt');
    expect(call.data).not.toHaveProperty('createdBy');
    expect(call.data.surname).toBe('Updated');
  });

  it('throws NotFoundException when patient does not exist', async () => {
    prisma.patient.findUnique.mockResolvedValue(null);

    await expect(
      service.update(patientId, { surname: 'Test' }, req),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PatientService.remove', () => {
  const prisma = {
    patient: {
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
  };

  let service: PatientService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PatientService(prisma as any);
  });

  it('throws NotFoundException when patient does not exist', async () => {
    prisma.patient.findUnique.mockResolvedValue(null);

    await expect(service.remove('missing-id')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('deletes patient when no linked records block removal', async () => {
    prisma.patient.findUnique.mockResolvedValue({ id: 'p-1' });
    prisma.patient.delete.mockResolvedValue({ id: 'p-1' });

    await service.remove('p-1');

    expect(prisma.patient.delete).toHaveBeenCalledWith({ where: { id: 'p-1' } });
  });

  it('throws ConflictException when foreign key constraints block delete', async () => {
    prisma.patient.findUnique.mockResolvedValue({ id: 'p-1' });
    prisma.patient.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('FK', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(service.remove('p-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
