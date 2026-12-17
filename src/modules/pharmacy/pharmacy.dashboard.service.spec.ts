import { PharmacyDashboardService } from './pharmacy.dashboard.service';

describe('PharmacyDashboardService.getDispenseHistory', () => {
  const prisma = {
    invoiceItem: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  };

  const service = new PharmacyDashboardService(prisma as any);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.invoiceItem.findMany.mockResolvedValue([]);
    prisma.invoiceItem.count.mockResolvedValue(0);
  });

  it('omits the dispense date window when both dates are missing', async () => {
    await service.getDispenseHistory({ patientQuery: 'Ada' });

    const where = prisma.invoiceItem.findMany.mock.calls[0][0].where;
    expect(where.dispensedAt).toEqual({ not: null });
  });

  it('keeps today when a date is present', async () => {
    await service.getDispenseHistory({ fromDate: '2026-12-01' });

    const where = prisma.invoiceItem.findMany.mock.calls[0][0].where;
    expect(where.dispensedAt).toEqual(
      expect.objectContaining({
        not: null,
        gte: expect.any(Date),
        lte: expect.any(Date),
      }),
    );
  });
});
