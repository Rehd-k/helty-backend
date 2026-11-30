import {
  APPOINTMENT_LIST_FILTER,
  RAW_CONFIRMED_STATUSES,
  RAW_REQUESTED_STATUSES,
} from './patient-appointments.constants';
import {
  buildAppointmentFilterWhere,
  startOfHospitalDay,
} from './patient-appointments.status';

describe('buildAppointmentFilterWhere', () => {
  const now = new Date('2026-06-15T15:00:00+01:00');

  it('keeps confirmed visits from the start of the hospital day on Upcoming', () => {
    const where = buildAppointmentFilterWhere('patient-1', APPOINTMENT_LIST_FILTER.UPCOMING, now);

    expect(where.patientId).toBe('patient-1');
    expect(where.date).toEqual({ gte: startOfHospitalDay(now) });
    expect(startOfHospitalDay(now).toISOString()).toBe(
      new Date('2026-06-15T00:00:00.000+01:00').toISOString(),
    );
    expect(where.status).toEqual({ in: [...RAW_CONFIRMED_STATUSES] });
    expect(RAW_CONFIRMED_STATUSES).toEqual(
      expect.arrayContaining(['CONFIRMED', 'scheduled', 'rescheduled']),
    );
    expect(RAW_CONFIRMED_STATUSES).not.toEqual(
      expect.arrayContaining(['REQUESTED']),
    );
  });

  it('lists requested appointments on Pending with no time cutoff', () => {
    const where = buildAppointmentFilterWhere('patient-1', APPOINTMENT_LIST_FILTER.PENDING, now);

    expect(where.date).toBeUndefined();
    expect(where.status).toEqual({
      in: expect.arrayContaining([...RAW_REQUESTED_STATUSES, 'PENDING', 'pending']),
    });
  });
});
