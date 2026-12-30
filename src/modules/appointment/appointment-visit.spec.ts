import { BadRequestException, ConflictException } from '@nestjs/common';

jest.mock('../../common/utils/human-readable-id.util', () => ({
  generateHumanReadableId: () => 'TESTIDAB',
}));

import { AppointmentService } from './appointment.service';
import { AppointmentVisitService } from './appointment-visit.service';
import {
  deriveVisitStage,
  hospitalDayKey,
  parseHospitalDateRange,
  staleQueueState,
} from './appointment-visit.util';
import { EncounterService } from '../encounter/encounter.service';

const DAY = 24 * 60 * 60 * 1000;

function makeTx() {
  return {
    appointment: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: 'a1',
        status: 'SCHEDULED',
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'a1' }),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    staff: { findFirst: jest.fn().mockResolvedValue({ id: 'doc-1' }) },
    patient: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ status: 'OUTPATIENT', patientId: 'H-1' }),
    },
    encounter: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'e1' }),
      update: jest.fn(),
    },
    invoice: {
      findFirst: jest.fn().mockResolvedValue({ id: 'inv-q' }),
      findUnique: jest.fn().mockResolvedValue({
        consultingRoomId: null,
        vitals: null,
        vitalsId: 'v1',
        invoiceItems: [{ consultationVisitsConsumed: 0 }],
      }),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    patientVitals: { updateMany: jest.fn() },
  };
}

const appt = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  patientId: 'p1',
  staffId: null,
  status: 'SCHEDULED',
  date: new Date(),
  queuedAt: null,
  queueInvoiceId: null,
  visitEncounterId: null,
  ...over,
});

function setup() {
  const tx = makeTx();
  const prisma: any = {
    ...tx,
    $transaction: jest.fn((cb) => cb(tx)),
  };
  const invoices: any = {
    findFirstConsumableConsultationItem: jest
      .fn()
      .mockResolvedValue({ invoiceId: 'inv-1', invoiceItemId: 'i1' }),
    getConsultationCreditBlockReason: jest
      .fn()
      .mockResolvedValue('No paid consultation invoice is on file for this patient.'),
    settleConsultationItemsForEncounter: jest.fn(),
  };
  return { tx, prisma, invoices };
}

describe('appointment dates and stages', () => {
  it('uses Lagos day boundaries', () => {
    const { from, to } = parseHospitalDateRange(
      '2026-12-29T23:00:00.000Z',
      '2026-12-30T22:59:59.999Z',
    );
    expect(from.toISOString()).toBe('2026-12-29T23:00:00.000Z');
    expect(to.toISOString()).toBe('2026-12-30T22:59:59.999Z');
    expect(hospitalDayKey(new Date('2026-12-29T23:30:00Z'))).toBe('2026-12-30');
  });

  it('derives visit stages', () => {
    const inv = {
      id: 'i',
      status: 'PAID',
      encounterId: null,
      consultingRoom: null,
      vitals: null,
    };
    const q = { status: 'SCHEDULED', queuedAt: new Date(), queueInvoice: inv };
    expect(deriveVisitStage({ status: 'CONFIRMED' })).toBe('SCHEDULED');
    expect(deriveVisitStage({ status: 'REQUESTED' })).toBe('PENDING');
    expect(deriveVisitStage({ status: 'no_show' })).toBe('NO_SHOW');
    expect(deriveVisitStage(q)).toBe('AWAITING_VITALS');
    expect(
      deriveVisitStage({
        ...q,
        queueInvoice: { ...inv, consultingRoom: { id: 'r', name: 'R1' } },
      }),
    ).toBe('IN_CONSULTING_ROOM');
    expect(deriveVisitStage({ ...q, queueInvoice: { ...inv, invoiceItems: [] } })).toBe(
      'SCHEDULED',
    );
    expect(
      deriveVisitStage({ ...q, visitEncounter: { id: 'e', status: 'ONGOING' } }),
    ).toBe('IN_CONSULTATION');
    expect(deriveVisitStage({ status: 'completed' })).toBe('COMPLETED');
  });

  it('clears stale vitals on a reused credit', async () => {
    const tx = makeTx();
    tx.invoice.findUnique.mockResolvedValue({
      consultingRoomId: 'r1',
      vitals: { createdAt: new Date(Date.now() - 3 * DAY), encounterId: null },
      invoiceItems: [{ consultationVisitsConsumed: 1 }],
    });
    expect(
      await staleQueueState(tx as any, 'i', { keepFreshVitals: true }),
    ).toEqual({ vitalsId: null, consultingRoomId: null });
  });
});

describe('AppointmentService doctor assignment and filters', () => {
  const notify: any = { notifyCreated: jest.fn() };

  it('applies the same doctor filter to list and calendar', async () => {
    const prisma: any = {
      appointment: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const svc = new AppointmentService(prisma, notify);
    const q = {
      fromDate: '2026-12-30T08:00:00Z',
      toDate: '2026-12-30T08:00:00Z',
      staffId: 'doc-1',
      includeUnassigned: true,
    };
    await svc.findAll({ ...q, excludeCancelled: true, order: 'asc' });
    prisma.appointment.findMany.mockResolvedValueOnce([
      { date: new Date('2026-12-29T23:30:00Z') },
      { date: new Date('2026-12-30T10:00:00Z') },
    ]);
    const counts = await svc.getCalendarCounts(q);
    const [list, cal] = prisma.appointment.findMany.mock.calls.map((c) => c[0]);
    expect(list.where).toEqual(cal.where);
    expect(list.where.AND[0]).toEqual({
      OR: [{ staffId: 'doc-1' }, { staffId: null }],
    });
    expect(list.orderBy).toEqual({ date: 'asc' });
    expect(counts.counts).toEqual([{ date: '2026-12-30', count: 2 }]);
  });

  it('defaults follow-ups to the encounter doctor', async () => {
    const { tx, prisma } = setup();
    tx.encounter.findUnique.mockResolvedValue({ patientId: 'p1', doctorId: 'doc-1' });
    await new AppointmentService(prisma, notify).create(
      { patientId: 'p1', date: '2027-01-05', status: 'SCHEDULED', encounterId: 'e0' },
      'doc-1',
    );
    expect(tx.appointment.create.mock.calls[0][0].data.staffId).toBe('doc-1');
  });

  it('ignores a non-physician assignee', async () => {
    const { tx, prisma } = setup();
    tx.staff.findFirst.mockResolvedValue(null);
    await new AppointmentService(prisma, notify).create(
      { patientId: 'p1', date: '2027-01-05', status: 'SCHEDULED', staffId: 'nurse' },
      'x',
    );
    expect(tx.appointment.create.mock.calls[0][0].data.staffId).toBeUndefined();
  });
});

describe('AppointmentVisitService.sendForVitals', () => {
  it('queues on a paid credit and assigns the sending doctor', async () => {
    const { tx, prisma, invoices } = setup();
    tx.appointment.findUnique.mockResolvedValue(appt());
    await new AppointmentVisitService(prisma, invoices).sendForVitals('a1', 'doc-1');
    expect(tx.appointment.updateMany.mock.calls[0][0].data).toMatchObject({
      queueInvoiceId: 'inv-1',
      staffId: 'doc-1',
    });
    expect(tx.invoice.update.mock.calls[0][0].data.consultingRoomId).toBeNull();
  });

  it('asks for payment without credit', async () => {
    const { tx, prisma, invoices } = setup();
    tx.appointment.findUnique.mockResolvedValue(appt());
    invoices.findFirstConsumableConsultationItem.mockResolvedValue(null);
    await expect(
      new AppointmentVisitService(prisma, invoices).sendForVitals('a1', 'doc-1'),
    ).rejects.toThrow(/billing/);
  });

  it('rejects duplicates, unconfirmed and future appointments', async () => {
    const { tx, prisma, invoices } = setup();
    const svc = new AppointmentVisitService(prisma, invoices);
    tx.appointment.findUnique.mockResolvedValue(appt());
    tx.appointment.findMany.mockResolvedValue([{ id: 'a1', queueInvoiceId: 'inv-q' }]);
    await expect(svc.sendForVitals('a1', 'doc-1')).rejects.toThrow(ConflictException);
    tx.appointment.findUnique.mockResolvedValue(appt({ status: 'REQUESTED' }));
    await expect(svc.sendForVitals('a1', 'doc-1')).rejects.toThrow(ConflictException);
    tx.appointment.findUnique.mockResolvedValue(
      appt({ date: new Date(Date.now() + 2 * DAY) }),
    );
    await expect(svc.sendForVitals('a1', 'doc-1')).rejects.toThrow(BadRequestException);
  });
});

describe('EncounterService appointment linking', () => {
  const req = { user: { sub: 'doc-1' } };
  const dto = { patientId: 'p1', doctorId: 'doc-1' };
  const build = () => {
    const ctx = setup();
    (ctx.tx.staff as any).findUnique = jest.fn().mockResolvedValue({ id: 'doc-1' });
    const policy: any = {
      assertCanEdit: jest.fn().mockResolvedValue({ status: 'ONGOING' }),
    };
    return { ...ctx, svc: new EncounterService(ctx.prisma, ctx.invoices, policy) };
  };

  it('uses the queued credit and links vitals when started from a queue', async () => {
    const { tx, svc, invoices } = build();
    tx.appointment.findFirst.mockResolvedValue(
      appt({ queuedAt: new Date(), queueInvoiceId: 'inv-q', staffId: 'doc-1' }),
    );
    await svc.startOutpatient(dto, req);
    expect(invoices.findFirstConsumableConsultationItem).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany.mock.calls[0][0].data).toMatchObject({
      visitEncounterId: 'e1',
      queueInvoiceId: 'inv-q',
    });
    expect(tx.patientVitals.updateMany).toHaveBeenCalledWith({
      where: { id: 'v1', encounterId: null },
      data: { encounterId: 'e1' },
    });
  });

  it('links a directly started appointment', async () => {
    const { tx, svc } = build();
    tx.appointment.findUnique.mockResolvedValue(appt());
    await svc.startOutpatient({ ...dto, appointmentId: 'a1' }, req);
    expect(tx.appointment.updateMany.mock.calls[0][0].data).toMatchObject({
      visitEncounterId: 'e1',
      queueInvoiceId: 'inv-1',
      staffId: 'doc-1',
    });
  });

  it('leaves walk-ins unlinked', async () => {
    const { tx, svc } = build();
    await svc.startOutpatient(dto, req);
    expect(tx.appointment.updateMany).not.toHaveBeenCalled();
  });

  it('completes and releases the linked appointment', async () => {
    const { tx, svc } = build();
    tx.encounter.update.mockResolvedValue({ id: 'e1', encounterType: 'OUTPATIENT' });
    await svc.complete('e1', 'doc-1');
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { visitEncounterId: 'e1' },
      data: { status: 'completed' },
    });

    tx.encounter.findUnique.mockResolvedValue({ id: 'e1', status: 'ONGOING' });
    tx.appointment.findMany.mockResolvedValue([{ id: 'a1', queueInvoiceId: 'inv-q' }]);
    await svc.update('e1', { status: 'CANCELLED' }, 'doc-1');
    expect(tx.appointment.update.mock.calls[0][0].data.visitEncounterId).toBeNull();
    expect(tx.invoice.updateMany.mock.calls[0][0].data.encounterId).toBeNull();
  });
});
