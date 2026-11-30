import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AppointmentNotificationChannel,
  AppointmentNotificationKind,
  AppointmentNotificationStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { patientNameFieldsSelect } from '../../../common/utils/patient-display-name.util';
import { MailService } from '../../mail/mail.service';
import { SmsService } from '../../sms/sms.service';
import { FcmService } from '../../fcm/fcm.service';
import { WhatsappService } from '../../whatsapp/whatsapp.service';
import {
  AppointmentNotificationContext,
  APPOINTMENT_REMINDER_TIMEZONE,
  PersistedNotificationAttempt,
} from './appointment-notification.types';
import { ChannelSendResult } from '../../../common/types/channel-send-result';
import {
  AppointmentNoticePhase,
  buildAppointmentMessages,
  buildIdempotencyKey,
  formatPatientName,
  getLagosDateBucket,
  getLagosDayBounds,
  getLagosDayBoundsOffset,
  isReminderEligibleStatus,
} from './appointment-message.util';

@Injectable()
export class AppointmentNotificationService {
  private readonly logger = new Logger(AppointmentNotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mailService: MailService,
    private readonly smsService: SmsService,
    private readonly fcmService: FcmService,
    private readonly whatsappService: WhatsappService,
    private readonly config: ConfigService,
  ) {}

  private hospitalName(): string {
    return (
      this.config.get<string>('HOSPITAL_NAME')?.trim() || 'Helty Hospital'
    );
  }

  private hospitalContactPhone(): string {
    return (
      this.config.get<string>('HOSPITAL_CONTACT_PHONE')?.trim() ||
      this.config.get<string>('HOSPITAL_PHONE')?.trim() ||
      ''
    );
  }

  private formatAppointmentDate(date: Date): string {
    return new Intl.DateTimeFormat('en-NG', {
      timeZone: APPOINTMENT_REMINDER_TIMEZONE,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(date);
  }

  private formatAppointmentTime(date: Date): string {
    return new Intl.DateTimeFormat('en-NG', {
      timeZone: APPOINTMENT_REMINDER_TIMEZONE,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  }

  async notifyCreated(appointmentId: string): Promise<void> {
    await this.dispatchForAppointment(appointmentId, 'CREATED', {
      eventMarker: 'created',
      phase: 'confirmed',
    });
  }

  /** Patient submitted a request. Does not say the visit is confirmed. */
  async notifyRequested(appointmentId: string): Promise<void> {
    await this.dispatchForAppointment(appointmentId, 'CREATED', {
      eventMarker: 'requested',
      phase: 'requested',
    });
  }

  /** Medical records assigned a doctor. Separate idempotency key from the request notice. */
  async notifyConfirmed(appointmentId: string): Promise<void> {
    await this.dispatchForAppointment(appointmentId, 'CREATED', {
      eventMarker: 'confirmed',
      phase: 'confirmed',
    });
  }

  async notifyRescheduled(
    appointmentId: string,
    previousDate: Date,
  ): Promise<void> {
    await this.dispatchForAppointment(appointmentId, 'RESCHEDULED', {
      eventMarker: `rescheduled:${previousDate.toISOString()}`,
      previousDate,
    });
  }

  async notifyCancelled(appointmentId: string): Promise<void> {
    await this.dispatchForAppointment(appointmentId, 'CANCELLED', {
      eventMarker: 'cancelled',
    });
  }

  async sendDayOfReminders(referenceDate: Date = new Date()): Promise<number> {
    const { from, to } = getLagosDayBounds(referenceDate);
    const dateBucket = getLagosDateBucket(referenceDate);
    return this.sendRemindersForWindow(
      from,
      to,
      dateBucket,
      'REMINDER_DAY_OF',
      'Day-of',
    );
  }

  async sendDayBeforeReminders(
    referenceDate: Date = new Date(),
  ): Promise<number> {
    const { from, to, dateBucket } = getLagosDayBoundsOffset(referenceDate, 1);
    return this.sendRemindersForWindow(
      from,
      to,
      dateBucket,
      'REMINDER_DAY_BEFORE',
      'Day-before',
    );
  }

  private async sendRemindersForWindow(
    from: Date,
    to: Date,
    dateBucket: string,
    kind: 'REMINDER_DAY_OF' | 'REMINDER_DAY_BEFORE',
    label: string,
  ): Promise<number> {
    const appointments = await this.prisma.appointment.findMany({
      where: {
        date: { gte: from, lte: to },
      },
      include: {
        patient: {
          select: {
            ...patientNameFieldsSelect,
            email: true,
            phoneNumber: true,
          },
        },
      },
    });

    const eligible = appointments.filter((a) =>
      isReminderEligibleStatus(a.status),
    );

    let sentCount = 0;
    for (const appointment of eligible) {
      const attempts = await this.dispatchForContext(
        {
          appointmentId: appointment.id,
          patientId: appointment.patientId,
          patientName: formatPatientName(appointment.patient),
          appointmentDate: appointment.date,
          email: appointment.patient.email,
          phoneNumber: appointment.patient.phoneNumber,
        },
        kind,
        { dateBucket },
      );
      sentCount += attempts.filter((a) => a.status === 'SENT').length;
    }

    this.logger.log(
      `${label} reminders processed dateBucket=${dateBucket} eligible=${eligible.length} sent=${sentCount}`,
    );
    return sentCount;
  }

  private async dispatchForAppointment(
    appointmentId: string,
    kind: AppointmentNotificationKind,
    options: {
      eventMarker?: string;
      previousDate?: Date;
      dateBucket?: string;
      phase?: AppointmentNoticePhase;
    },
  ): Promise<void> {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        patient: {
          select: {
            ...patientNameFieldsSelect,
            email: true,
            phoneNumber: true,
          },
        },
        staff: {
          select: {
            phone: true,
            medicalSpecialty: true,
            department: { select: { name: true } },
          },
        },
      },
    });

    if (!appointment) {
      this.logger.warn(`Appointment ${appointmentId} not found for ${kind}`);
      return;
    }

    await this.dispatchForContext(
      {
        appointmentId: appointment.id,
        patientId: appointment.patientId,
        patientName: formatPatientName(appointment.patient),
        appointmentDate: appointment.date,
        previousDate: options.previousDate,
        email: appointment.patient.email,
        phoneNumber: appointment.patient.phoneNumber,
        contactDept:
          appointment.specialty?.trim() ||
          appointment.staff?.department?.name?.trim() ||
          appointment.staff?.medicalSpecialty?.trim() ||
          'Appointments',
        contactPhone:
          this.hospitalContactPhone() || appointment.staff?.phone?.trim() || '',
      },
      kind,
      options,
    );
  }

  private async dispatchForContext(
    ctx: AppointmentNotificationContext,
    kind: AppointmentNotificationKind,
    options: {
      eventMarker?: string;
      previousDate?: Date;
      dateBucket?: string;
      phase?: AppointmentNoticePhase;
    },
  ): Promise<PersistedNotificationAttempt[]> {
    const messages = buildAppointmentMessages({
      kind,
      patientName: ctx.patientName,
      appointmentDate: ctx.appointmentDate,
      previousDate: options.previousDate ?? ctx.previousDate,
      hospitalName: this.hospitalName(),
      phase: options.phase,
    });

    const channels: Array<{
      channel: AppointmentNotificationChannel;
      send: () => Promise<ChannelSendResult>;
    }> = [
      {
        channel: 'EMAIL',
        send: () =>
          this.mailService.sendAppointmentNotification({
            to: ctx.email ?? '',
            subject: messages.subject,
            text: messages.text,
          }),
      },
      {
        channel: 'SMS',
        send: () =>
          this.smsService.sendAppointmentSms(
            ctx.phoneNumber ?? '',
            messages.sms,
          ),
      },
      {
        channel: 'PUSH',
        send: () =>
          this.fcmService.sendToPatient(ctx.patientId, {
            title: messages.pushTitle,
            body: messages.pushBody,
            data: {
              type: 'APPOINTMENT',
              kind,
              appointmentId: ctx.appointmentId,
              patientId: ctx.patientId,
            },
          }),
      },
    ];

    const results: PersistedNotificationAttempt[] = [];

    for (const { channel, send } of channels) {
      try {
        const attempt = await this.sendAndPersist({
          ctx,
          kind,
          channel,
          idempotencyKey: buildIdempotencyKey({
            appointmentId: ctx.appointmentId,
            kind,
            channel,
            dateBucket: options.dateBucket,
            eventMarker: options.eventMarker,
          }),
          payloadSnapshot: {
            subject: messages.subject,
            text: messages.text,
            sms: messages.sms,
            pushTitle: messages.pushTitle,
            pushBody: messages.pushBody,
          },
          send,
        });
        results.push(attempt);
      } catch (err) {
        this.logger.error(
          `Notification dispatch failed appointment=${ctx.appointmentId} kind=${kind} channel=${channel}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (kind === 'CREATED' && options.phase !== 'requested') {
      try {
        await this.whatsappService.sendAppointmentScheduled(
          ctx.phoneNumber ?? '',
          ctx.patientName,
          this.hospitalName(),
          this.formatAppointmentDate(ctx.appointmentDate),
          this.formatAppointmentTime(ctx.appointmentDate),
          ctx.contactDept?.trim() || 'Appointments',
          ctx.contactPhone?.trim() || this.hospitalContactPhone() || 'N/A',
        );
      } catch (err) {
        this.logger.error(
          `WhatsApp appointment scheduled failed appointment=${ctx.appointmentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    await this.notifyLinkedParents(ctx, kind, messages);

    return results;
  }

  /**
   * Fan-out PUSH notifications to approved parent devices when a child
   * has an appointment event.
   */
  private async notifyLinkedParents(
    ctx: AppointmentNotificationContext,
    kind: AppointmentNotificationKind,
    messages: { pushTitle: string; pushBody: string },
  ): Promise<void> {
    const parents = await this.prisma.patientFamilyLink.findMany({
      where: { childPatientId: ctx.patientId },
      select: { parentPatientId: true },
    });
    if (parents.length === 0) return;

    for (const { parentPatientId } of parents) {
      try {
        await this.fcmService.sendToPatient(parentPatientId, {
          title: messages.pushTitle,
          body: messages.pushBody,
          data: {
            type: 'APPOINTMENT',
            kind,
            appointmentId: ctx.appointmentId,
            patientId: ctx.patientId,
            forPatientId: ctx.patientId,
            subjectName: ctx.patientName,
            isFamily: 'true',
          },
        });
      } catch (err) {
        this.logger.warn(
          `Family push failed parent=${parentPatientId} appointment=${ctx.appointmentId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private async sendAndPersist(params: {
    ctx: AppointmentNotificationContext;
    kind: AppointmentNotificationKind;
    channel: AppointmentNotificationChannel;
    idempotencyKey: string;
    payloadSnapshot: Prisma.InputJsonValue;
    send: () => Promise<ChannelSendResult>;
  }): Promise<PersistedNotificationAttempt> {
    const existing = await this.prisma.appointmentNotification.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      this.logger.debug(
        `Skipping duplicate notification key=${params.idempotencyKey}`,
      );
      return {
        id: existing.id,
        channel: existing.channel,
        kind: existing.kind,
        status: existing.status,
      };
    }

    const sendResult = await params.send();
    const status = this.mapSendResultToStatus(sendResult);
    const now = new Date();

    const record = await this.prisma.appointmentNotification.create({
      data: {
        appointmentId: params.ctx.appointmentId,
        patientId: params.ctx.patientId,
        channel: params.channel,
        kind: params.kind,
        idempotencyKey: params.idempotencyKey,
        scheduledFor:
          params.kind === 'REMINDER_DAY_OF' ||
          params.kind === 'REMINDER_DAY_BEFORE'
            ? params.ctx.appointmentDate
            : null,
        sentAt: status === 'SENT' ? now : null,
        status,
        provider:
          sendResult.status === 'SENT' ? (sendResult.provider ?? null) : null,
        providerMessageId:
          sendResult.status === 'SENT'
            ? (sendResult.providerMessageId ?? null)
            : null,
        errorMessage:
          sendResult.status === 'FAILED' ? sendResult.errorMessage : null,
        payloadSnapshot: params.payloadSnapshot,
      },
    });

    this.logger.log(
      `Notification recorded appointment=${params.ctx.appointmentId} kind=${params.kind} channel=${params.channel} status=${status}`,
    );

    return {
      id: record.id,
      channel: record.channel,
      kind: record.kind,
      status: record.status,
    };
  }

  private mapSendResultToStatus(
    result: ChannelSendResult,
  ): AppointmentNotificationStatus {
    switch (result.status) {
      case 'SENT':
        return 'SENT';
      case 'SKIPPED_CONFIG':
        return 'SKIPPED_CONFIG';
      case 'SKIPPED_NO_CONTACT':
        return 'SKIPPED_NO_CONTACT';
      case 'FAILED':
        return 'FAILED';
      default:
        return 'FAILED';
    }
  }
}
