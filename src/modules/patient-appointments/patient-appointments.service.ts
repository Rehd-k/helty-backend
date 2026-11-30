import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AccountType, StaffRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CLINICAL_SPECIALTY_CATALOG } from '../clinical-specialty/clinical-specialty-catalog';
import { AppointmentNotificationService } from '../appointment/notification/appointment-notification.service';
import { PatientFamilyService } from '../patient-family/patient-family.service';
import { PatientJwtPayload } from '../patient-auth/patient-auth.service';
import {
  buildAvailabilitySlots,
  isSlotAvailable,
} from './patient-appointments.availability';
import {
  APPOINTMENT_INCLUDE,
  APPOINTMENT_LIST_FILTER,
  PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV,
  PORTAL_APPOINTMENT_STATUS,
  PORTAL_SYSTEM_STAFF_CODE,
  RAW_CANCELLED_STATUSES,
} from './patient-appointments.constants';
import {
  canCancelAppointment,
  canRescheduleAppointment,
} from './patient-appointments.policy';
import {
  buildAppointmentFilterWhere,
  sortOrderForFilter,
} from './patient-appointments.status';
import {
  toAppointmentDetailDto,
  toAppointmentSummaryDto,
  toBookingDoctorDto,
  toConsultationHistoryDto,
} from './patient-appointments.util';
import { ConsultationHistoryItemDto } from './dto/appointment-response.dto';
import { AvailabilityQueryDto, ListDoctorsQueryDto } from './dto/booking-query.dto';
import { CreatePatientAppointmentDto } from './dto/create-appointment.dto';
import {
  AppointmentsDashboardQueryDto,
  ListAppointmentsQueryDto,
} from './dto/list-appointments-query.dto';
import { RescheduleAppointmentDto } from './dto/reschedule-appointment.dto';

const ENCOUNTER_HISTORY_INCLUDE = {
  doctor: {
    select: {
      firstName: true,
      lastName: true,
      department: { select: { name: true } },
    },
  },
  diagnoses: {
    select: { primaryIcdDescription: true },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
  labRequests: { select: { status: true } },
  labReports: { select: { results: true } },
} as const;

@Injectable()
export class PatientAppointmentsService {
  private readonly logger = new Logger(PatientAppointmentsService.name);
  private cachedSystemStaffId: { key: string; id: string } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: AppointmentNotificationService,
    private readonly family: PatientFamilyService,
  ) {}

  async getDashboard(
    user: PatientJwtPayload,
    query: AppointmentsDashboardQueryDto,
  ) {
    const subjectPatientId = await this.family.resolveSubjectPatientId(
      user,
      query.forPatientId,
    );
    const filter = query.status ?? APPOINTMENT_LIST_FILTER.UPCOMING;
    const now = new Date();

    if (filter === APPOINTMENT_LIST_FILTER.UPCOMING) {
      const upcoming = await this.prisma.appointment.findMany({
        where: buildAppointmentFilterWhere(subjectPatientId, filter, now),
        orderBy: { date: 'asc' },
        include: APPOINTMENT_INCLUDE,
      });

      const summaries = upcoming.map((row) =>
        toAppointmentSummaryDto(row, now),
      );
      const [nextAppointment, ...rest] = summaries;

      return {
        nextAppointment: nextAppointment ?? null,
        upcomingAppointments: rest,
        consultationHistory: await this.loadConsultationHistory(subjectPatientId),
        subjectPatientId,
      };
    }

    const appointments = await this.prisma.appointment.findMany({
      where: buildAppointmentFilterWhere(subjectPatientId, filter, now),
      orderBy: sortOrderForFilter(filter),
      include: APPOINTMENT_INCLUDE,
    });

    return {
      nextAppointment: null,
      upcomingAppointments: appointments.map((row) =>
        toAppointmentSummaryDto(row, now),
      ),
      consultationHistory: [],
      subjectPatientId,
    };
  }

  async listAppointments(
    user: PatientJwtPayload,
    query: ListAppointmentsQueryDto,
  ) {
    const subjectPatientId = await this.family.resolveSubjectPatientId(
      user,
      query.forPatientId,
    );
    const filter = query.status ?? APPOINTMENT_LIST_FILTER.UPCOMING;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const now = new Date();
    const where = buildAppointmentFilterWhere(subjectPatientId, filter, now);

    const [appointments, total] = await Promise.all([
      this.prisma.appointment.findMany({
        where,
        skip,
        take: limit,
        orderBy: sortOrderForFilter(filter),
        include: APPOINTMENT_INCLUDE,
      }),
      this.prisma.appointment.count({ where }),
    ]);

    return {
      data: appointments.map((row) => toAppointmentSummaryDto(row, now)),
      total,
      page,
      limit,
      subjectPatientId,
    };
  }

  async getAppointment(
    user: PatientJwtPayload,
    id: string,
    forPatientId?: string,
  ) {
    const subjectPatientId = await this.family.resolveSubjectPatientId(
      user,
      forPatientId,
    );
    const appointment = await this.findOwnedAppointment(subjectPatientId, id);
    return toAppointmentDetailDto(appointment);
  }

  async listSpecialties() {
    return {
      data: CLINICAL_SPECIALTY_CATALOG.map((entry) => ({
        id: entry.code,
        name: entry.displayName,
        description: entry.description,
      })),
    };
  }

  async listDoctors(query: ListDoctorsQueryDto) {
    const doctors = await this.prisma.staff.findMany({
      where: {
        isActive: true,
        accountType: AccountType.PHYSICIAN,
        medicalSpecialty: query.specialtyId,
      },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
      select: {
        id: true,
        firstName: true,
        lastName: true,
        medicalSpecialty: true,
        department: { select: { name: true } },
      },
    });

    return {
      data: doctors.map((doctor) =>
        toBookingDoctorDto(doctor, query.specialtyId),
      ),
    };
  }

  async getAvailability(query: AvailabilityQueryDto) {
    await this.assertActivePhysician(query.doctorId);

    const slots = buildAvailabilitySlots({
      date: query.date,
      bookedAt: await this.getDoctorBookedSlots(
        query.doctorId,
        query.date,
      ),
    });

    return {
      doctorId: query.doctorId,
      date: query.date,
      slots,
    };
  }

  async createAppointment(
    user: PatientJwtPayload,
    dto: CreatePatientAppointmentDto,
  ) {
    const scheduledAt = this.parsePreferredDate(dto.date);
    const todayKey = this.toLocalDateKey(new Date());
    const requestedKey = this.toLocalDateKey(scheduledAt);
    if (requestedKey < todayKey) {
      throw new UnprocessableEntityException('date must be today or in the future.');
    }

    const createdById = await this.resolveSystemStaffId();

    const appointment = await this.prisma.appointment.create({
      data: {
        patientId: user.sub,
        staffId: null,
        date: scheduledAt,
        status: PORTAL_APPOINTMENT_STATUS.REQUESTED,
        specialty: dto.specialty,
        visitType: dto.visitType,
        reason: dto.reason,
        location: null,
        createdById,
      },
      include: APPOINTMENT_INCLUDE,
    });

    await this.safeNotify(() =>
      this.notificationService.notifyRequested(appointment.id),
    );

    return toAppointmentDetailDto(appointment);
  }

  async rescheduleAppointment(
    user: PatientJwtPayload,
    id: string,
    dto: RescheduleAppointmentDto,
  ) {
    if (!dto.scheduledAt && dto.reason === undefined) {
      throw new BadRequestException(
        'At least one of scheduledAt or reason is required.',
      );
    }

    const existing = await this.findOwnedAppointment(user.sub, id);

    if (!canRescheduleAppointment(existing.status, existing.date)) {
      throw new ConflictException('Appointment cannot be rescheduled.');
    }

    const previousDate = existing.date;
    let nextDate = existing.date;

    if (dto.scheduledAt) {
      nextDate = new Date(dto.scheduledAt);
      if (Number.isNaN(nextDate.getTime())) {
        throw new UnprocessableEntityException('Invalid scheduledAt.');
      }
      if (nextDate <= new Date()) {
        throw new UnprocessableEntityException(
          'scheduledAt must be in the future.',
        );
      }

      if (existing.staffId) {
        const dateKey = this.toLocalDateKey(nextDate);
        const booked = await this.getDoctorBookedSlots(
          existing.staffId,
          dateKey,
          existing.id,
        );
        if (!isSlotAvailable(nextDate, booked)) {
          throw new ConflictException('Selected slot is no longer available.');
        }
      }
    }

    const appointment = await this.prisma.appointment.update({
      where: { id },
      data: {
        ...(dto.scheduledAt ? { date: nextDate } : {}),
        ...(dto.reason !== undefined ? { reason: dto.reason } : {}),
        updatedById: await this.resolveSystemStaffId(),
      },
      include: APPOINTMENT_INCLUDE,
    });

    if (dto.scheduledAt) {
      await this.safeNotify(() =>
        this.notificationService.notifyRescheduled(
          appointment.id,
          previousDate,
        ),
      );
    }

    return toAppointmentDetailDto(appointment);
  }

  async cancelAppointment(user: PatientJwtPayload, id: string) {
    const existing = await this.findOwnedAppointment(user.sub, id);

    if (!canCancelAppointment(existing.status, existing.date)) {
      throw new ConflictException('Appointment cannot be cancelled.');
    }

    const appointment = await this.prisma.appointment.update({
      where: { id },
      data: {
        status: PORTAL_APPOINTMENT_STATUS.CANCELLED,
        updatedById: await this.resolveSystemStaffId(),
      },
    });

    await this.safeNotify(() =>
      this.notificationService.notifyCancelled(appointment.id),
    );

    return {
      id: appointment.id,
      status: 'CANCELLED' as const,
    };
  }

  private async findOwnedAppointment(patientId: string, id: string) {
    const appointment = await this.prisma.appointment.findFirst({
      where: { id, patientId },
      include: APPOINTMENT_INCLUDE,
    });

    if (!appointment) {
      throw new NotFoundException(`Appointment "${id}" not found.`);
    }

    return appointment;
  }

  private async assertActivePhysician(doctorId: string) {
    const doctor = await this.prisma.staff.findFirst({
      where: {
        id: doctorId,
        isActive: true,
        accountType: AccountType.PHYSICIAN,
      },
      select: { id: true },
    });

    if (!doctor) {
      throw new UnprocessableEntityException('Invalid doctorId.');
    }
  }

  private async loadConsultationHistory(patientId: string) {
    try {
      const rows = await this.prisma.encounter.findMany({
        where: { patientId, status: 'COMPLETED' },
        orderBy: { startTime: 'desc' },
        take: 2,
        include: ENCOUNTER_HISTORY_INCLUDE,
      });
      const items: ConsultationHistoryItemDto[] = [];
      for (const row of rows) {
        try {
          items.push(toConsultationHistoryDto(row));
        } catch (err) {
          this.logger.warn(
            `Skipping consultation history ${row.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return items;
    } catch (err) {
      this.logger.warn(
        `Consultation history unavailable for patient ${patientId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }
  }

  /**
   * Staff id stored as createdBy/updatedBy on portal writes.
   * Uses PATIENT_PORTAL_SYSTEM_STAFF_ID when that row exists, otherwise
   * finds or creates the inactive PATIENT-PORTAL staff and remembers its id.
   */
  private async resolveSystemStaffId(): Promise<string> {
    const configured = process.env[PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV]?.trim() ?? '';
    if (this.cachedSystemStaffId?.key === configured && this.cachedSystemStaffId.id) {
      return this.cachedSystemStaffId.id;
    }

    if (configured) {
      try {
        const existing = await this.prisma.staff.findUnique({
          where: { id: configured },
          select: { id: true },
        });
        if (existing) {
          this.cachedSystemStaffId = { key: configured, id: existing.id };
          return existing.id;
        }
        this.logger.warn(
          `${PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV} does not match a staff row. Using ${PORTAL_SYSTEM_STAFF_CODE}.`,
        );
      } catch (err) {
        this.logger.warn(
          `Could not read ${PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const byCode = await this.prisma.staff.findUnique({
      where: { staffId: PORTAL_SYSTEM_STAFF_CODE },
      select: { id: true },
    });
    const id = byCode?.id ?? (await this.createPortalSystemStaff());
    this.persistSystemStaffId(id);
    const remembered =
      process.env[PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV]?.trim() || id;
    this.cachedSystemStaffId = { key: remembered, id };
    return id;
  }

  private async createPortalSystemStaff(): Promise<string> {
    try {
      const created = await this.prisma.staff.create({
        data: {
          staffId: PORTAL_SYSTEM_STAFF_CODE,
          firstName: 'Patient',
          lastName: 'Portal',
          accountType: AccountType.ICT,
          staffRole: StaffRole.ICT_STAFF,
          isActive: false,
        },
        select: { id: true },
      });
      return created.id;
    } catch (err) {
      const existing = await this.prisma.staff.findUnique({
        where: { staffId: PORTAL_SYSTEM_STAFF_CODE },
        select: { id: true },
      });
      if (existing) return existing.id;
      throw err;
    }
  }

  private persistSystemStaffId(id: string): void {
    process.env[PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV] = id;
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
      return;
    }
    try {
      const envPath = join(process.cwd(), '.env');
      if (!existsSync(envPath)) return;
      const raw = readFileSync(envPath, 'utf8');
      const line = `${PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV}=${id}`;
      const pattern = /^PATIENT_PORTAL_SYSTEM_STAFF_ID=.*$/m;
      const next = pattern.test(raw)
        ? raw.replace(pattern, line)
        : `${raw.trimEnd()}\n${line}\n`;
      if (next !== raw) {
        writeFileSync(envPath, next);
      }
    } catch (err) {
      this.logger.warn(
        `Could not store ${PATIENT_PORTAL_SYSTEM_STAFF_ID_ENV}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async getDoctorBookedSlots(
    doctorId: string,
    date: string,
    excludeAppointmentId?: string,
  ): Promise<Date[]> {
    const offset = '+01:00';
    const from = new Date(`${date}T00:00:00.000${offset}`);
    const to = new Date(`${date}T23:59:59.999${offset}`);

    const appointments = await this.prisma.appointment.findMany({
      where: {
        staffId: doctorId,
        date: { gte: from, lte: to },
        status: { notIn: [...RAW_CANCELLED_STATUSES] },
        ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
      },
      select: { date: true },
    });

    return appointments.map((row) => row.date);
  }

  private parsePreferredDate(raw: string): Date {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const offset = '+01:00';
      const parsed = new Date(`${trimmed}T00:00:00.000${offset}`);
      if (Number.isNaN(parsed.getTime())) {
        throw new UnprocessableEntityException('Invalid date.');
      }
      return parsed;
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new UnprocessableEntityException('Invalid date.');
    }
    return parsed;
  }

  private toLocalDateKey(date: Date): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone:
        process.env.APPOINTMENT_REMINDER_TIMEZONE?.trim() || 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }

  private async safeNotify(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(
        `Appointment notification failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
