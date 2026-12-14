import { buildWardStaySegments } from './ward-stay-segments.util';

describe('buildWardStaySegments', () => {
  const t0 = new Date('2026-01-01T10:00:00.000Z');
  const t1 = new Date('2026-01-03T14:00:00.000Z');
  const t2 = new Date('2026-01-05T08:00:00.000Z');
  const now = new Date('2026-01-06T08:00:00.000Z');

  it('returns empty for no history', () => {
    expect(buildWardStaySegments([])).toEqual([]);
  });

  it('builds one ongoing segment from admission', () => {
    const segments = buildWardStaySegments(
      [
        {
          toWardId: 'w1',
          toWard: { id: 'w1', name: 'IP' },
          toBedId: 'b1',
          toBed: { id: 'b1', bedNumber: '1' },
          changedAt: t0,
          reason: 'Admission',
        },
      ],
      null,
      now,
    );
    expect(segments).toHaveLength(1);
    expect(segments[0].wardName).toBe('IP');
    expect(segments[0].bedNumber).toBe('1');
    expect(segments[0].fromAt).toBe(t0.toISOString());
    expect(segments[0].toAt).toBeNull();
    expect(segments[0].ongoing).toBe(true);
    expect(segments[0].durationLabel).toContain('d');
  });

  it('closes prior segment when transferred', () => {
    const segments = buildWardStaySegments(
      [
        {
          toWardId: 'w1',
          toWard: { id: 'w1', name: 'IP' },
          changedAt: t0,
          reason: 'Admission',
        },
        {
          fromWardId: 'w1',
          toWardId: 'w2',
          fromWard: { id: 'w1', name: 'IP' },
          toWard: { id: 'w2', name: 'ICU' },
          changedAt: t1,
          reason: 'Ward/bed change',
        },
      ],
      null,
      now,
    );
    expect(segments).toHaveLength(2);
    expect(segments[0].wardName).toBe('IP');
    expect(segments[0].toAt).toBe(t1.toISOString());
    expect(segments[0].ongoing).toBe(false);
    expect(segments[1].wardName).toBe('ICU');
    expect(segments[1].ongoing).toBe(true);
    expect(segments[1].toAt).toBeNull();
  });

  it('uses dischargeAt to close the last segment', () => {
    const segments = buildWardStaySegments(
      [
        {
          toWardId: 'w1',
          toWard: { id: 'w1', name: 'IP' },
          changedAt: t0,
        },
        {
          toWardId: 'w2',
          toWard: { id: 'w2', name: 'ICU' },
          changedAt: t1,
        },
      ],
      t2,
      now,
    );
    expect(segments[1].toAt).toBe(t2.toISOString());
    expect(segments[1].ongoing).toBe(false);
  });
});
