import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountType,
  EncounterStatus,
  InvoiceStatus,
  Prisma,
} from '@prisma/client';
import {
  CONSULTATION_BILLING_CATEGORY,
  CONSULTATION_CREDIT_MAX_VISITS,
} from '../invoice/invoice-link.constants';
import {
  RAW_CANCELLED_STATUSES,
  RAW_COMPLETED_STATUSES,
  RAW_CONFIRMED_STATUSES,
} from '../patient-appointments/patient-appointments.constants';

/** Africa/Lagos is UTC+1 all year. */
const HOSPITAL_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function hospitalDayStart(date: Date): Date {
  const shifted = date.getTime() + HOSPITAL_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - HOSPITAL_OFFSET_MS);
}

export function hospitalDayEnd(date: Date): Date {
  return new Date(hospitalDayStart(date).getTime() + DAY_MS - 1);
}

/** YYYY-MM-DD of the hospital day containing `date`. */
export function hospitalDayKey(date: Date): string {
  return new Date(date.getTime() + HOSPITAL_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}

function parseOr(input: string | null | undefined, fallback: Date): Date {
  const trimmed = input?.trim();
  if (!trimmed) return fallback;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

export function parseHospitalDateRange(
  fromDate?: string | null,
  toDate?: string | null,
  now: Date = new Date(),
): { from: Date; to: Date } {
  return {
    from: hospitalDayStart(parseOr(fromDate, now)),
    to: hospitalDayEnd(parseOr(toDate, now)),
  };
}

export function buildAppointmentWhere(
  range: { from: Date; to: Date },
  filter: {
    staffId?: string;
    includeUnassigned?: boolean;
    excludeCancelled?: boolean;
  },
): Prisma.AppointmentWhereInput {
  const and: Prisma.AppointmentWhereInput[] = [];
  if (filter.staffId) {
    and.push(
      filter.includeUnassigned
        ? { OR: [{ staffId: filter.staffId }, { staffId: null }] }
        : { staffId: filter.staffId },
    );
  }
  if (filter.excludeCancelled) {
    and.push({
      NOT: { status: { equals: 'cancelled', mode: 'insensitive' } },
    });
  }
  return {
    date: { gte: range.from, lte: range.to },
    ...(and.length ? { AND: and } : {}),
  };
}

const inGroup = (group: readonly string[], status: string) =>
  group.some((s) => s.toLowerCase() === status.trim().toLowerCase());

export const isConfirmedAppointment = (status: string) =>
  inGroup(RAW_CONFIRMED_STATUSES, status);

export type AppointmentVisitStage =
  | 'SCHEDULED'
  | 'AWAITING_VITALS'
  | 'IN_CONSULTING_ROOM'
  | 'IN_CONSULTATION'
  | 'COMPLETED'
  | 'NO_SHOW'
  | 'CANCELLED'
  | 'PENDING';

export function creditRequiredMessage(reason: string): string {
  if (/already in progress/i.test(reason)) return reason;
  return `${reason} Ask the patient to pay for a consultation at billing.`;
}

export const appointmentVisitInclude = {
  queueInvoice: {
    select: {
      id: true,
      status: true,
      encounterId: true,
      consultingRoom: { select: { id: true, name: true } },
      vitals: true,
      invoiceItems: {
        where: {
          settled: false,
          consultationVisitsConsumed: { lt: CONSULTATION_CREDIT_MAX_VISITS },
          consultationCreditExpiresAt: { not: null },
        },
        select: { consultationCreditExpiresAt: true },
      },
    },
  },
  visitEncounter: { select: { id: true, status: true } },
} satisfies Prisma.AppointmentInclude;

type VisitFields = {
  status: string;
  queuedAt?: Date | null;
  queueInvoice?: {
    id: string;
    status: string;
    encounterId: string | null;
    consultingRoom: { id: string; name: string } | null;
    vitals: unknown;
    invoiceItems?: { consultationCreditExpiresAt: Date | null }[];
  } | null;
  visitEncounter?: { id: string; status: string } | null;
};

export function deriveVisitStage(a: VisitFields): AppointmentVisitStage {
  if (inGroup(RAW_CANCELLED_STATUSES, a.status)) return 'CANCELLED';
  if (a.status.trim().toLowerCase() === 'no_show') return 'NO_SHOW';
  if (
    inGroup(RAW_COMPLETED_STATUSES, a.status) ||
    a.visitEncounter?.status === EncounterStatus.COMPLETED
  ) {
    return 'COMPLETED';
  }
  if (a.visitEncounter?.status === EncounterStatus.ONGOING) {
    return 'IN_CONSULTATION';
  }
  if (!isConfirmedAppointment(a.status)) return 'PENDING';
  const inv = a.queueInvoice;
  const now = Date.now();
  const creditLive =
    !!inv &&
    inv.status === InvoiceStatus.PAID &&
    !inv.encounterId &&
    (!inv.invoiceItems ||
      inv.invoiceItems.some(
        (i) => (i.consultationCreditExpiresAt?.getTime() ?? 0) > now,
      ));
  if (a.queuedAt && creditLive) {
    return inv.consultingRoom ? 'IN_CONSULTING_ROOM' : 'AWAITING_VITALS';
  }
  return 'SCHEDULED';
}

/** Flattens visit relations into the fields the client reads. */
export function withVisitStage<T extends VisitFields>(a: T) {
  const { queueInvoice, visitEncounter, ...rest } = a;
  const visitStage = deriveVisitStage(a);
  const queued =
    visitStage === 'AWAITING_VITALS' ||
    visitStage === 'IN_CONSULTING_ROOM' ||
    visitStage === 'IN_CONSULTATION';
  const hasEncounter =
    !!visitEncounter && visitEncounter.status !== EncounterStatus.CANCELLED;
  return {
    ...rest,
    visitStage,
    consultingRoom: queued ? (queueInvoice?.consultingRoom ?? null) : null,
    vitals: queued ? (queueInvoice?.vitals ?? null) : null,
    visitEncounterId: hasEncounter ? visitEncounter.id : null,
  };
}

export function assertAppointmentActionable(
  a: { status: string; date: Date },
  now: Date = new Date(),
) {
  if (!isConfirmedAppointment(a.status)) {
    throw new ConflictException(
      'Only confirmed appointments can be sent for vitals or an encounter.',
    );
  }
  if (a.date.getTime() > hospitalDayEnd(now).getTime()) {
    throw new BadRequestException(
      'This appointment is scheduled for a future date.',
    );
  }
}

export function consultationCreditItemWhere(
  now: Date = new Date(),
): Prisma.InvoiceItemWhereInput {
  return {
    settled: false,
    consultationVisitsConsumed: { lt: CONSULTATION_CREDIT_MAX_VISITS },
    consultationCreditExpiresAt: { gt: now },
    service: {
      category: {
        name: { equals: CONSULTATION_BILLING_CATEGORY, mode: 'insensitive' },
      },
    },
  };
}

/** Appointments currently waiting in the queue on a consultation invoice. */
export const waitingAppointmentWhere: Prisma.AppointmentWhereInput = {
  queuedAt: { not: null },
  queueInvoiceId: { not: null },
  visitEncounterId: null,
  status: { in: [...RAW_CONFIRMED_STATUSES] },
};

export const clearedVisit = {
  queueInvoiceId: null,
  queuedAt: null,
  visitEncounterId: null,
};

export async function activePhysicianId(
  db: Pick<Prisma.TransactionClient, 'staff'>,
  staffId?: string | null,
): Promise<string | null> {
  if (!staffId) return null;
  const doctor = await db.staff.findFirst({
    where: { id: staffId, isActive: true, accountType: AccountType.PHYSICIAN },
    select: { id: true },
  });
  return doctor?.id ?? null;
}

export async function loadActionableAppointment(
  db: Pick<Prisma.TransactionClient, 'appointment'>,
  id: string,
  patientId?: string,
) {
  const appointment = await db.appointment.findUnique({ where: { id } });
  if (!appointment) {
    throw new NotFoundException(`Appointment "${id}" not found.`);
  }
  if (patientId && appointment.patientId !== patientId) {
    throw new BadRequestException(
      'Appointment does not belong to this patient.',
    );
  }
  assertAppointmentActionable(appointment);
  return appointment;
}

/** The invoice this appointment is queued on, if its credit is still usable. */
export async function findQueuedCredit(
  tx: Prisma.TransactionClient,
  invoiceId: string | null | undefined,
  patientId: string,
) {
  if (!invoiceId) return null;
  return tx.invoice.findFirst({
    where: {
      id: invoiceId,
      patientId,
      status: InvoiceStatus.PAID,
      encounterId: null,
      invoiceItems: { some: consultationCreditItemWhere() },
    },
    select: { id: true },
  });
}

/**
 * Clears room and vitals left over from an earlier visit on a reused credit.
 * Fresh vitals taken today are kept when `keepFreshVitals` is set.
 */
export async function staleQueueState(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  opts: { keepFreshVitals: boolean },
  now: Date = new Date(),
): Promise<{ consultingRoomId?: null; vitalsId?: null }> {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      consultingRoomId: true,
      vitals: { select: { createdAt: true, encounterId: true } },
      invoiceItems: {
        where: consultationCreditItemWhere(now),
        select: { consultationVisitsConsumed: true },
      },
    },
  });
  if (!inv) return {};
  const reused = inv.invoiceItems.some((i) => i.consultationVisitsConsumed > 0);
  const vitals = inv.vitals;
  const staleVitals =
    !!vitals &&
    (!!vitals.encounterId ||
      vitals.createdAt.getTime() < hospitalDayStart(now).getTime());

  if (!opts.keepFreshVitals) {
    return {
      consultingRoomId: null,
      ...(staleVitals ? { vitalsId: null } : {}),
    };
  }
  if (!reused) return {};
  return {
    ...(staleVitals ? { vitalsId: null } : {}),
    ...(staleVitals || (!vitals && inv.consultingRoomId)
      ? { consultingRoomId: null }
      : {}),
  };
}

export async function linkAppointmentToEncounter(
  tx: Prisma.TransactionClient,
  params: {
    appointment: { id: string; staffId: string | null; queuedAt: Date | null };
    encounterId: string;
    invoiceId: string;
    doctorId: string;
    actorId: string;
  },
) {
  const { appointment, encounterId, invoiceId, doctorId, actorId } = params;
  const assignTo = appointment.staffId
    ? null
    : await activePhysicianId(tx, doctorId);
  const claimed = await tx.appointment.updateMany({
    where: { id: appointment.id, visitEncounterId: null },
    data: {
      visitEncounterId: encounterId,
      queueInvoiceId: invoiceId,
      queuedAt: appointment.queuedAt ?? new Date(),
      updatedById: actorId,
      ...(assignTo ? { staffId: assignTo } : {}),
    },
  });
  if (claimed.count === 0) {
    throw new ConflictException(
      'An encounter has already been started for this appointment.',
    );
  }
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { vitalsId: true },
  });
  if (inv?.vitalsId) {
    await tx.patientVitals.updateMany({
      where: { id: inv.vitalsId, encounterId: null },
      data: { encounterId },
    });
  }
}

export function completeAppointmentForEncounter(
  tx: Prisma.TransactionClient,
  encounterId: string,
) {
  return tx.appointment.updateMany({
    where: { visitEncounterId: encounterId },
    data: { status: 'completed' },
  });
}

export async function releaseAppointmentForEncounter(
  tx: Prisma.TransactionClient,
  encounterId: string,
) {
  const linked = await tx.appointment.findMany({
    where: { visitEncounterId: encounterId },
    select: { id: true, queueInvoiceId: true },
  });
  for (const a of linked) {
    await tx.appointment.update({ where: { id: a.id }, data: clearedVisit });
    if (a.queueInvoiceId) {
      // Free the credit held by the cancelled encounter.
      await tx.invoice.updateMany({
        where: { id: a.queueInvoiceId, encounterId },
        data: { encounterId: null, consultingRoomId: null, vitalsId: null },
      });
    }
  }
}
