import { resolveStaffAwareTracker } from './staff-aware-throttler.guard';

describe('resolveStaffAwareTracker', () => {
  const ip = '10.0.0.8';

  it('tracks by IP when no Bearer token is present', async () => {
    const verify = jest.fn();
    await expect(
      resolveStaffAwareTracker({ ip, headers: {} }, verify),
    ).resolves.toBe(ip);
    expect(verify).not.toHaveBeenCalled();
  });

  it('tracks valid staff tokens by staff account id', async () => {
    const verify = jest.fn().mockResolvedValue({
      sub: 'staff-uuid-1',
      staffId: 'STF-1',
      accountType: 'NURSE',
    });
    await expect(
      resolveStaffAwareTracker(
        { ip, headers: { authorization: 'Bearer good-token' } },
        verify,
      ),
    ).resolves.toBe('staff:staff-uuid-1');
  });

  it('falls back to staffId when sub is missing', async () => {
    const verify = jest.fn().mockResolvedValue({
      staffId: 'STF-9',
      accountType: 'DISPLAY',
    });
    await expect(
      resolveStaffAwareTracker(
        { ip, headers: { authorization: 'Bearer display-token' } },
        verify,
      ),
    ).resolves.toBe('staff:STF-9');
  });

  it('tracks valid patient tokens by patient id', async () => {
    const verify = jest.fn().mockResolvedValue({
      sub: 'patient-uuid-1',
      accountType: 'PATIENT',
    });
    await expect(
      resolveStaffAwareTracker(
        { ip, headers: { authorization: 'Bearer patient-token' } },
        verify,
      ),
    ).resolves.toBe('patient:patient-uuid-1');
  });

  it('falls back to IP when the token is invalid', async () => {
    const verify = jest.fn().mockRejectedValue(new Error('invalid token'));
    await expect(
      resolveStaffAwareTracker(
        { ip, headers: { authorization: 'Bearer bad-token' } },
        verify,
      ),
    ).resolves.toBe(ip);
  });
});
