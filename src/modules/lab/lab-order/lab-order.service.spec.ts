jest.mock('../../../common/utils/human-readable-id.util', () => ({
  generateHumanReadableId: jest.fn(() => 'TESTID1234'),
  generateSafeNanoid: jest.fn(() => 'safe-nanoid'),
}));

import { LabOrderService } from './lab-order.service';

describe('LabOrderService.findAll', () => {
  const prisma = {
    labOrder: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  };

  const service = new LabOrderService(
    prisma as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.labOrder.findMany.mockResolvedValue([]);
    prisma.labOrder.count.mockResolvedValue(0);
  });

  it('searches without a date window when dates are omitted', async () => {
    await service.findAll({ search: 'Ada' });

    const where = prisma.labOrder.findMany.mock.calls[0][0].where;
    expect(where.createdAt).toBeUndefined();
    expect(where.OR).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          patient: expect.objectContaining({
            OR: expect.arrayContaining([
              expect.objectContaining({
                firstName: { contains: 'Ada', mode: 'insensitive' },
              }),
            ]),
          }),
        }),
      ]),
    );
  });

  it('keeps the date window when dates are sent with search', async () => {
    await service.findAll({
      search: 'Ada',
      fromDate: '2026-12-01',
      toDate: '2026-12-01',
    });

    const where = prisma.labOrder.findMany.mock.calls[0][0].where;
    expect(where.createdAt).toEqual(
      expect.objectContaining({
        gte: expect.any(Date),
        lte: expect.any(Date),
      }),
    );
  });
});
