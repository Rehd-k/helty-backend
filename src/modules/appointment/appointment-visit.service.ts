import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { EncounterStatus, EncounterType, PatientStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvoiceService } from '../invoice/invoice.service';
import {
  activePhysicianId,
  appointmentVisitInclude,
  clearedVisit,
  creditRequiredMessage,
  findQueuedCredit,
  loadActionableAppointment,
  staleQueueState,
  waitingAppointmentWhere,
  withVisitStage,
} from './appointment-visit.util';

@Injectable()
export class AppointmentVisitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoiceService: InvoiceService,
  ) {}

  async sendForVitals(id: string, actorId: string) {
    return this.prisma.$transaction(async (tx) => {
      const appointment = await loadActionableAppointment(tx, id);
      if (appointment.visitEncounterId) {
        throw new ConflictException(
          'An encounter has already been started for this appointment.',
        );
      }
      const waiting = await tx.appointment.findMany({
        where: { ...waitingAppointmentWhere, patientId: appointment.patientId },
        select: { id: true, queueInvoiceId: true },
      });
      for (const w of waiting) {
        const usable = await findQueuedCredit(
          tx,
          w.queueInvoiceId,
          appointment.patientId,
        );
        if (usable) {
          throw new ConflictException(
            w.id === id
              ? 'This patient has already been sent for vitals.'
              : 'This patient is already in the queue for another appointment.',
          );
        }
        // The credit expired or was refunded while waiting.
        await tx.appointment.update({
          where: { id: w.id },
          data: clearedVisit,
        });
      }

      const patient = await tx.patient.findUnique({
        where: { id: appointment.patientId },
        select: { status: true, patientId: true },
      });
      if (patient?.status !== PatientStatus.OUTPATIENT) {
        throw new BadRequestException(
          'Only outpatients can be sent to the vitals queue.',
        );
      }
      if (!patient.patientId) {
        throw new BadRequestException(
          'This patient needs a hospital number before joining the vitals queue.',
        );
      }

      const ongoing = await tx.encounter.findFirst({
        where: {
          patientId: appointment.patientId,
          encounterType: EncounterType.OUTPATIENT,
          status: EncounterStatus.ONGOING,
          admissionId: null,
        },
        select: { id: true },
      });
      if (ongoing) {
        throw new ConflictException(
          'A consultation is already in progress for this patient.',
        );
      }

      const credit = await this.invoiceService.findFirstConsumableConsultationItem(
        tx,
        appointment.patientId,
      );
      if (!credit) {
        throw new BadRequestException(
          creditRequiredMessage(
            await this.invoiceService.getConsultationCreditBlockReason(
              tx,
              appointment.patientId,
            ),
          ),
        );
      }

      const now = new Date();
      const reset = await staleQueueState(
        tx,
        credit.invoiceId,
        { keepFreshVitals: false },
        now,
      );
      const assignTo = appointment.staffId
        ? null
        : await activePhysicianId(tx, actorId);

      const claimed = await tx.appointment.updateMany({
        where: {
          id,
          visitEncounterId: null,
          OR: [{ queuedAt: null }, { queueInvoiceId: null }],
        },
        data: {
          queueInvoiceId: credit.invoiceId,
          queuedAt: now,
          updatedById: actorId,
          ...(assignTo ? { staffId: assignTo } : {}),
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException(
          'This patient has already been sent for vitals.',
        );
      }

      // Touching updatedAt puts the invoice in today's nurses' queue.
      await tx.invoice.update({
        where: { id: credit.invoiceId },
        data: { ...reset, updatedById: actorId, updatedAt: now },
      });

      const updated = await tx.appointment.findUniqueOrThrow({
        where: { id },
        include: {
          ...appointmentVisitInclude,
          staff: {
            select: { id: true, staffId: true, firstName: true, lastName: true },
          },
        },
      });
      return withVisitStage(updated);
    });
  }
}
