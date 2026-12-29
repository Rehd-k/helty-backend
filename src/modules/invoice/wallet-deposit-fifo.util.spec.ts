import {
  allocateWalletDepositsFifo,
  isCollectedWalletDeposit,
} from './wallet-deposit-fifo.util';

describe('wallet deposit FIFO allocation', () => {
  it('treats staff deposits as collected credits and skips system refunds', () => {
    expect(isCollectedWalletDeposit('CREDIT', 'deposit')).toBe(true);
    expect(isCollectedWalletDeposit('CREDIT', 'cash drop')).toBe(true);
    expect(isCollectedWalletDeposit('CREDIT', 'refund_item_abc')).toBe(false);
    expect(
      isCollectedWalletDeposit('CREDIT', 'invoice_soft_delete_inv-1'),
    ).toBe(false);
    expect(isCollectedWalletDeposit('DEBIT', 'invoice_payment')).toBe(false);
  });

  it('marks an unused deposit as a remaining balance', () => {
    const allocations = allocateWalletDepositsFifo([
      {
        id: 'dep-1',
        type: 'CREDIT',
        amount: 5000,
        createdAt: new Date('2026-12-29T08:00:00.000Z'),
        reference: 'deposit',
      },
    ]);

    expect(allocations.get('dep-1')).toEqual({
      usedAmount: 0,
      remainingAmount: 5000,
      status: 'UNUSED',
      usages: [],
    });
  });

  it('consumes an earlier deposit when a later wallet debit pays an invoice', () => {
    const allocations = allocateWalletDepositsFifo([
      {
        id: 'dep-1',
        type: 'CREDIT',
        amount: 10000,
        createdAt: new Date('2026-12-28T09:00:00.000Z'),
        reference: 'deposit',
      },
      {
        id: 'pay-1',
        type: 'DEBIT',
        amount: 4000,
        createdAt: new Date('2026-12-29T10:00:00.000Z'),
        reference: 'invoice_payment',
        invoiceId: 'inv-1',
        invoiceNumber: 'ABC123',
      },
    ]);

    const first = allocations.get('dep-1');
    expect(first?.usedAmount).toBe(4000);
    expect(first?.remainingAmount).toBe(6000);
    expect(first?.status).toBe('PARTIALLY_USED');
    expect(first?.usages).toEqual([
      {
        walletTransactionId: 'pay-1',
        amount: 4000,
        usedAt: new Date('2026-12-29T10:00:00.000Z'),
        invoiceId: 'inv-1',
        invoiceNumber: 'ABC123',
        kind: 'invoice_payment',
        reference: 'invoice_payment',
      },
    ]);
  });

  it('spends the oldest credit first across two deposits', () => {
    const allocations = allocateWalletDepositsFifo([
      {
        id: 'dep-1',
        type: 'CREDIT',
        amount: 3000,
        createdAt: new Date('2026-12-28T09:00:00.000Z'),
        reference: 'deposit',
      },
      {
        id: 'dep-2',
        type: 'CREDIT',
        amount: 2000,
        createdAt: new Date('2026-12-29T09:00:00.000Z'),
        reference: 'deposit',
      },
      {
        id: 'pay-1',
        type: 'DEBIT',
        amount: 3500,
        createdAt: new Date('2026-12-29T11:00:00.000Z'),
        reference: 'invoice_payment_allocation',
        invoiceId: 'inv-9',
        invoiceNumber: 'INV9',
      },
    ]);

    expect(allocations.get('dep-1')?.status).toBe('FULLY_USED');
    expect(allocations.get('dep-1')?.remainingAmount).toBe(0);
    expect(allocations.get('dep-2')?.usedAmount).toBe(500);
    expect(allocations.get('dep-2')?.remainingAmount).toBe(1500);
    expect(allocations.get('dep-2')?.status).toBe('PARTIALLY_USED');
  });
});
