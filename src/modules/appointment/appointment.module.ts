import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppointmentService } from './appointment.service';
import { AppointmentController } from './appointment.controller';
import { AppointmentVisitService } from './appointment-visit.service';
import { InvoiceModule } from '../invoice/invoice.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { MailModule } from '../mail/mail.module';
import { SmsModule } from '../sms/sms.module';
import { FcmModule } from '../fcm/fcm.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { AppointmentNotificationService } from './notification/appointment-notification.service';
import { AppointmentReminderScheduler } from './notification/appointment-reminder.scheduler';

@Module({
  imports: [
    PrismaModule,
    InvoiceModule,
    ConfigModule,
    MailModule,
    SmsModule,
    FcmModule,
    WhatsappModule,
  ],
  controllers: [AppointmentController],
  providers: [
    AppointmentService,
    AppointmentVisitService,
    AppointmentNotificationService,
    AppointmentReminderScheduler,
  ],
  exports: [AppointmentService, AppointmentNotificationService],
})
export class AppointmentModule {}
