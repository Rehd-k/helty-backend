export type WalletLedgerTxn = {
  id: string;
  type: 'CREDIT' | 'DEBIT' | string;
  amount: number;
  createdAt: Date;
  reference?: string | null;
  invoiceId?: string | null;
  invoiceNumber?: string | null;
};

export type WalletDepositUsage = {
  walletTransactionId: string;
  amount: number;
  usedAt: Date;
  invoiceId: string | null;
  invoiceNumber: string | null;
  kind: 'invoice_payment' | 'wallet_debit';
  reference: string;
};

export type WalletDepositAllocation = {
  usedAmount: number;
  remainingAmount: number;
  status: 'UNUSED' | 'PARTIALLY_USED' | 'FULLY_USED';
  usages: WalletDepositUsage[];
};

function toCents(amount: number): number {
  return Math.round(Number(amount) * 100);
}

function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/** Staff wallet funds listed on Credit. System refunds and void restores are excluded. */
export function isCollectedWalletDeposit(
  type: string,
  reference?: string | null,
): boolean {
  if (String(type).toUpperCase() !== 'CREDIT') return false;
  const ref = (reference ?? '').trim();
  if (ref.startsWith('refund_item_')) return false;
  if (ref.startsWith('invoice_soft_delete_')) return false;
  return true;
}

function usageKind(reference?: string | null): WalletDepositUsage['kind'] {
  const ref = (reference ?? '').trim();
  if (ref === 'invoice_payment' || ref === 'invoice_payment_allocation') {
    return 'invoice_payment';
  }
  return 'wallet_debit';
}

function statusFor(amountCents: number, remainingCents: number): WalletDepositAllocation['status'] {
  if (remainingCents <= 0) return 'FULLY_USED';
  if (remainingCents >= amountCents) return 'UNUSED';
  return 'PARTIALLY_USED';
}

/**
 * Attribute wallet spending oldest-credit-first across a patient's full ledger.
 * Refund and adjustment credits stay in the pool so later deposits are not
 * treated as spent before earlier wallet money.
 */
export function allocateWalletDepositsFifo(
  transactions: WalletLedgerTxn[],
): Map<string, WalletDepositAllocation> {
  const ordered = [...transactions].sort((a, b) => {
    const byTime = a.createdAt.getTime() - b.createdAt.getTime();
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  });

  type Bucket = {
    id: string;
    amountCents: number;
    remainingCents: number;
    usages: WalletDepositUsage[];
  };

  const buckets: Bucket[] = [];
  const allocations = new Map<string, WalletDepositAllocation>();

  for (const txn of ordered) {
    const amountCents = toCents(txn.amount);
    if (amountCents <= 0) continue;

    if (String(txn.type).toUpperCase() === 'CREDIT') {
      buckets.push({
        id: txn.id,
        amountCents,
        remainingCents: amountCents,
        usages: [],
      });
      continue;
    }

    if (String(txn.type).toUpperCase() !== 'DEBIT') continue;

    let left = amountCents;
    for (const bucket of buckets) {
      if (left <= 0) break;
      if (bucket.remainingCents <= 0) continue;
      const take = Math.min(bucket.remainingCents, left);
      bucket.remainingCents -= take;
      left -= take;
      bucket.usages.push({
        walletTransactionId: txn.id,
        amount: fromCents(take),
        usedAt: txn.createdAt,
        invoiceId: txn.invoiceId ?? null,
        invoiceNumber: txn.invoiceNumber ?? null,
        kind: usageKind(txn.reference),
        reference: (txn.reference ?? '').trim(),
      });
    }
  }

  for (const bucket of buckets) {
    allocations.set(bucket.id, {
      usedAmount: fromCents(bucket.amountCents - bucket.remainingCents),
      remainingAmount: fromCents(bucket.remainingCents),
      status: statusFor(bucket.amountCents, bucket.remainingCents),
      usages: bucket.usages,
    });
  }

  return allocations;
}
