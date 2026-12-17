jest.mock('../../common/utils/human-readable-id.util', () => ({
  generateHumanReadableId: jest.fn(() => 'TESTID1234'),
  generateSafeNanoid: jest.fn(() => 'safe-nanoid'),
}));

import { RadiologyRequestService } from './radiology-request.service';

describe('RadiologyRequestService.findAll', () => {
  const prisma = {
    radiologyOrder: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  };

  const service = new RadiologyRequestService(
    prisma as any,
    {} as any,
    {} as any,
    {} as any,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.radiologyOrder.findMany.mockResolvedValue([]);
    prisma.radiologyOrder.count.mockResolvedValue(0);
  });

  it('searches without a date window when dates are omitted', async () => {
    await service.findAll({ search: 'Bola' });

    const where = prisma.radiologyOrder.findMany.mock.calls[0][0].where;
    expect(where.createdAt).toBeUndefined();
    expect(where.patient).toEqual(
      expect.objectContaining({
        OR: expect.arrayContaining([
          expect.objectContaining({
            surname: { contains: 'Bola', mode: 'insensitive' },
          }),
        ]),
      }),
    );
  });

  it('keeps the date window when both dates are sent', async () => {
    await service.findAll({
      search: 'Bola',
      fromDate: '2026-12-01',
      toDate: '2026-12-01',
    });

    const where = prisma.radiologyOrder.findMany.mock.calls[0][0].where;
    expect(where.createdAt).toEqual(
      expect.objectContaining({
        gte: expect.any(Date),
        lte: expect.any(Date),
      }),
    );
  });
});
