import { ConfigService } from '@nestjs/config';
import { SmsService } from '../sms/sms.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { deliveryMode, parseOtpDelivery } from './patient-otp-delivery';
import { PatientOtpDeliveryService } from './patient-otp-delivery.service';

describe('parseOtpDelivery', () => {
  it('defaults to the staff desk', () => {
    expect(parseOtpDelivery(undefined)).toEqual(new Set(['staff']));
    expect(parseOtpDelivery('')).toEqual(new Set(['staff']));
    expect(parseOtpDelivery('nope')).toEqual(new Set(['staff']));
  });

  it('reads a comma list', () => {
    expect(parseOtpDelivery('sms, whatsapp')).toEqual(
      new Set(['staff', 'sms', 'whatsapp']),
    );
    expect(deliveryMode(parseOtpDelivery('sms,whatsapp'))).toBe('both');
    expect(deliveryMode(parseOtpDelivery('staff,sms'))).toBe('both');
  });
});

describe('PatientOtpDeliveryService', () => {
  const sms = {
    sendSms: jest.fn().mockResolvedValue({ status: 'SENT' }),
    sendOtpSms: jest.fn().mockResolvedValue({ status: 'SENT' }),
    sendWhatsApp: jest.fn().mockResolvedValue({ status: 'SENT' }),
  } as unknown as SmsService;

  const whatsapp = {
    sendOtpVerification: jest.fn().mockResolvedValue({ status: 'SENT' }),
  } as unknown as WhatsappService;

  function serviceFor(raw: string | undefined) {
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'PATIENT_OTP_DELIVERY') return raw;
        if (key === 'HOSPITAL_NAME') return 'IBOM SPECIALIST HOSPITAL';
        return undefined;
      }),
    } as unknown as ConfigService;
    return new PatientOtpDeliveryService(config, sms, whatsapp);
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not call Termii when only staff can see the code', async () => {
    const mode = await serviceFor('staff').deliver('08030000000', '123456');
    expect(mode).toBe('staff');
    expect(sms.sendOtpSms).not.toHaveBeenCalled();
    expect(whatsapp.sendOtpVerification).not.toHaveBeenCalled();
  });

  it('sends the same code by SMS and WhatsApp when both are enabled', async () => {
    const mode = await serviceFor('sms,whatsapp').deliver(
      '08030000000',
      '123456',
    );
    expect(mode).toBe('both');
    expect(sms.sendOtpSms).toHaveBeenCalledWith(
      '08030000000',
      'Your IBOM SPECIALIST HOSPITAL verification code is 123456. Valid for 10 minutes. Do not share this code.',
    );
    expect(whatsapp.sendOtpVerification).toHaveBeenCalledWith(
      '08030000000',
      '123456',
      'IBOM SPECIALIST HOSPITAL',
    );
    expect(sms.sendWhatsApp).not.toHaveBeenCalled();
  });

  it('still sends WhatsApp when the OTP SMS provider fails', async () => {
    (sms.sendOtpSms as jest.Mock).mockRejectedValueOnce(
      new Error('SMS provider failed'),
    );

    await expect(
      serviceFor('sms,whatsapp').deliver('08030000000', '123456'),
    ).rejects.toThrow('SMS provider failed');

    expect(whatsapp.sendOtpVerification).toHaveBeenCalledWith(
      '08030000000',
      '123456',
      'IBOM SPECIALIST HOSPITAL',
    );
  });
});
