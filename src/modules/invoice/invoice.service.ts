import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AdmissionStatus,
  InvoiceAuditAction,
  InvoiceItemRefundStatus,
  InvoicePaymentMethod,
  InvoicePaymentSource,
  InvoiceStatus,
  PatientStatus,
  Prisma,
  WalletTransactionType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  patientNameFieldsSelect,
  toPatientNameWithLegacyKey,
} from '../../common/utils/patient-display-name.util';
import { buildPatientNameSearchWhere } from '../../common/utils/patient-name-search.util';
import {
  AddInvoiceItemDto,
  AllocateInvoiceItemPaymentDto,
  CreateInvoiceInsuranceClaimDto,
  CreateInvoiceDto,
  RecordInvoicePaymentDto,
  UpdateInvoiceInsuranceClaimDto,
  UpdateInvoiceDto,
  UpdateInvoiceItemDto,
  WalletDepositDto,
  WalletAdjustDto,
  ListInvoicesByCategoryQueryDto,
  ListInvoicePaymentsQueryDto,
  ListWalletDepositsQueryDto,
  SplitInvoiceDto,
} from './dto/invoice.dto';
import { DateRangeSkipTakeDto } from '../../common/dto/date-range.dto';
import { parseDateRange } from '../../common/utils/date-range';
import { invoiceLinkException } from '../../common/exceptions/invoice-link.exception';
import {
  DIALYSIS_BILLING_CATEGORIES,
  LAB_BILLING_CATEGORIES,
  RADIOLOGY_BILLING_CATEGORY,
  CONSULTATION_BILLING_CATEGORY,
  CONSULTATION_CREDIT_MAX_VISITS,
  CONSULTATION_CREDIT_VALIDITY_DAYS,
  PROCEDURE_BILLING_CATEGORIES,
} from './invoice-link.constants';
import { ConsumableStockService } from '../store/consumable-stock.service';
import { PurchaseItemStockService } from '../purchases/purchase-item-stock.service';
import { InvoiceItemRefundService } from './invoice-item-refund.service';
import { generateHumanReadableId } from '../../common/utils/human-readable-id.util';
import {
  computeDrugUnitPrice,
  DrugWithLatestCost,
  loadDrugWithLatestCost,
} from '../pharmacy/drug-pricing-batch.util';
import {
  computeRecurringDays,
  invoiceLineTotal,
} from '../../common/utils/invoice-line-total.util';
import { deriveBillType } from '../patient-billing/patient-billing.util';
import { staffBriefSelect } from '../../common/constants/staff-select.constants';
import { allocateWalletDepositsFifo } from './wallet-deposit-fifo.util';

function generateInvoiceHumanId(): string {
  return generateHumanReadableId(10);
}

export type ConsolidatePendingInvoicesForPatientResult = {
  targetInvoiceId: string | null;
  mergedCount: number;
  deletedCount: number;
  skippedSourceIds: string[];
};

export type ConsolidatePendingInvoicesResult = {
  patientsProcessed: number;
  invoicesMerged: number;
  invoicesDeleted: number;
  sourcesSkipped: number;
};

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly consumableStock: ConsumableStockService,
    private readonly purchaseItemStock: PurchaseItemStockService,
    @Inject(forwardRef(() => InvoiceItemRefundService))
    private readonly itemRefundService: InvoiceItemRefundService,
  ) { }

  /** At most one open bill per patient: PENDING or PARTIALLY_PAID (not PAID). */
  private async findOpenInvoiceForPatient(
    patientId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    return tx.invoice.findFirst({
      where: {
        patientId,
        status: {
          in: [InvoiceStatus.PENDING, InvoiceStatus.PARTIALLY_PAID],
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  /** Returns an open invoice for the patient, creating a new PENDING one when none exists. */
  async ensureOpenInvoiceForPatient(
    patientId: string,
    staffId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<{ id: string }> {
    const open = await this.findOpenInvoiceForPatient(patientId, tx);
    if (open) return { id: open.id };
    const staff = await tx.staff.findUnique({
      where: { id: staffId },
      select: { id: true },
    });
    if (!staff) {
      throw new NotFoundException(`Staff "${staffId}" not found.`);
    }
    const invoice = await tx.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId,
        status: InvoiceStatus.PENDING,
        createdById: staffId,
        staffId,
      },
      select: { id: true },
    });
    return { id: invoice.id };
  }

  private async assertConsultingRoomExists(consultingRoomId: string) {
    const room = await this.prisma.consultingRoom.findUnique({
      where: { id: consultingRoomId },
      select: { id: true },
    });
    if (!room) {
      throw new NotFoundException(
        `Consulting room "${consultingRoomId}" not found.`,
      );
    }
  }

  private async assertVitalsLinkValid(params: {
    vitalsId: string;
    patientId: string;
    invoiceIdToIgnore?: string;
  }) {
    const vitals = await this.prisma.patientVitals.findUnique({
      where: { id: params.vitalsId },
      select: {
        id: true,
        patientId: true,
        invoice: { select: { id: true } },
      },
    });
    if (!vitals) {
      throw new NotFoundException(
        `Patient vitals "${params.vitalsId}" not found.`,
      );
    }
    if (vitals.patientId && vitals.patientId !== params.patientId) {
      throw new BadRequestException(
        'Selected vitals does not belong to the invoice patient.',
      );
    }
    if (vitals.invoice && vitals.invoice.id !== params.invoiceIdToIgnore) {
      throw new BadRequestException(
        'This vitals record is already linked to another invoice.',
      );
    }
  }

  private assertInvoiceNotPaid(status: InvoiceStatus) {
    if (status === InvoiceStatus.PAID) {
      throw new BadRequestException(
        'This invoice is paid and cannot be modified.',
      );
    }
  }

  private asDecimal(value: number | string | Prisma.Decimal) {
    return value instanceof Prisma.Decimal ? value : new Prisma.Decimal(value);
  }

  /**
   * When set, `InvoiceItem.createdById` must reference a real `Staff` row.
   * When omitted, the line is stored without a creator (legacy or internal call).
   */
  private async resolveOptionalInvoiceItemCreator(
    staffId: string | undefined,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<{ createdById?: string }> {
    if (!staffId) return {};
    const staff = await tx.staff.findUnique({
      where: { id: staffId },
    });
    if (!staff) {
      throw new NotFoundException(`Staff "${staffId}" not found.`);
    }
    return { createdById: staffId };
  }

  private static readonly uuidRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  private isUuid(s: string): boolean {
    return InvoiceService.uuidRe.test(s);
  }

  /** Resolves invoice primary key from UUID or human `invoiceID`. */
  private async resolveInvoicePrimaryKey(idOrInvoiceID: string): Promise<string> {
    const key = idOrInvoiceID.trim();
    if (!key) {
      throw new NotFoundException('Invoice not found');
    }
    if (this.isUuid(key)) {
      const row = await this.prisma.invoice.findUnique({
        where: { id: key },
        select: { id: true },
      });
      if (!row) {
        throw new NotFoundException(`Invoice ${key} not found`);
      }
      return row.id;
    }
    const row = await this.prisma.invoice.findFirst({
      where: { invoiceID: { equals: key, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!row) {
      throw new NotFoundException(`Invoice ${key} not found`);
    }
    return row.id;
  }

  private buildBroadInvoiceSearchOr(q: string): Prisma.InvoiceWhereInput[] {
    const or: Prisma.InvoiceWhereInput[] = [
      { invoiceID: { contains: q, mode: 'insensitive' } },
      {
        patient: {
          OR: [
            buildPatientNameSearchWhere(q),
            { patientId: { contains: q, mode: 'insensitive' } },
          ],
        },
      },
      {
        payments: {
          some: { reference: { contains: q, mode: 'insensitive' } },
        },
      },
    ];
    if (this.isUuid(q)) {
      or.push({ id: q });
    }
    return or;
  }

  private buildPaymentListSearchOr(
    q: string,
  ): Prisma.InvoicePaymentWhereInput[] {
    const needle = { contains: q, mode: 'insensitive' as const };
    return [
      { reference: needle },
      { invoice: { invoiceID: needle } },
      {
        invoice: {
          patient: buildPatientNameSearchWhere(q),
        },
      },
    ];
  }

  /** True when the patient has at least one admission with status ACTIVE. */
  async hasActiveAdmission(
    tx: Prisma.TransactionClient,
    patientId: string,
  ): Promise<boolean> {
    const n = await tx.admission.count({
      where: { patientId, status: AdmissionStatus.ACTIVE },
    });
    return n > 0;
  }

  /** Blocks encounter credit billing when the patient is not actively admitted. */
  async assertInpatientCreditAllowed(
    tx: Prisma.TransactionClient,
    patientId: string,
  ): Promise<void> {
    if (!(await this.hasActiveAdmission(tx, patientId))) {
      throw new BadRequestException(
        'Only patients with an active admission can receive services on credit.',
      );
    }
  }

  /**
   * Blocks lab/imaging result delivery for outpatients until the linked invoice is paid.
   * Actively admitted inpatients may deliver on pending/credit lines.
   */
  async assertInvoiceItemPaidOrInpatientCredit(
    tx: Prisma.TransactionClient,
    params: { invoiceItemId: string; patientId: string },
  ): Promise<void> {
    const item = await tx.invoiceItem.findUnique({
      where: { id: params.invoiceItemId },
      include: {
        invoice: { select: { id: true, patientId: true, status: true } },
      },
    });
    if (!item?.invoice) {
      throw new BadRequestException('Invoice line item not found.');
    }
    if (item.invoice.patientId !== params.patientId) {
      throw new BadRequestException(
        'This invoice does not belong to the selected patient.',
      );
    }
    if (item.invoice.status === InvoiceStatus.PAID) {
      return;
    }
    if (!(await this.hasActiveAdmission(tx, params.patientId))) {
      throw new BadRequestException(
        'Payment is required before entering results for this patient.',
      );
    }
  }

  /**
   * Validates an invoice line for radiology/lab consumption inside a transaction.
   * Outpatients require a fully paid invoice when `requirePayment` is true (default);
   * actively admitted patients may use pending lines.
   * Call before creating orders from paid counter links; defer payment to result delivery
   * for encounter-billed lines by passing `requirePayment: false`.
   */
  async assertPaidInvoiceItemConsumable(
    tx: Prisma.TransactionClient,
    params: {
      invoiceId: string;
      invoiceItemId: string;
      serviceId: string;
      patientId: string;
      mode: 'radiology' | 'lab' | 'dialysis';
    },
    options?: { requirePayment?: boolean },
  ): Promise<void> {
    const invoice = await tx.invoice.findUnique({
      where: { id: params.invoiceId },
      select: { id: true, patientId: true, status: true },
    });
    if (!invoice) {
      throw invoiceLinkException(
        'INVOICE_ITEM_NOT_FOUND',
        'Invoice not found.',
      );
    }
    if (invoice.patientId !== params.patientId) {
      throw invoiceLinkException(
        'INVOICE_PATIENT_MISMATCH',
        'This invoice does not belong to the selected patient.',
      );
    }
    const requirePayment = options?.requirePayment !== false;
    if (requirePayment && invoice.status !== InvoiceStatus.PAID) {
      const onCredit = await this.hasActiveAdmission(tx, params.patientId);
      if (!onCredit) {
        throw invoiceLinkException(
          'INVOICE_NOT_PAID',
          'This invoice is not paid. Only paid invoices can be used for this flow.',
        );
      }
    }

    const item = await tx.invoiceItem.findFirst({
      where: {
        id: params.invoiceItemId,
        invoiceId: params.invoiceId,
      },
      include: {
        service: {
          include: { category: { select: { name: true } } },
        },
      },
    });

    if (!item) {
      throw invoiceLinkException(
        'INVOICE_ITEM_NOT_FOUND',
        'Invoice line item not found on this invoice.',
      );
    }

    if (item.clinicalPackageItemId) {
      return;
    }

    if (item.serviceId !== params.serviceId) {
      throw invoiceLinkException(
        'INVOICE_ITEM_SERVICE_MISMATCH',
        'The selected service does not match this invoice line.',
      );
    }
    if (item.settled) {
      throw invoiceLinkException(
        'INVOICE_ITEM_ALREADY_CONSUMED',
        'This paid invoice item has already been settled and cannot be reused.',
      );
    }

    const categoryName = item.service?.category?.name ?? null;

    if (params.mode === 'radiology') {
      if (
        !categoryName ||
        categoryName.trim().toLowerCase() !==
        RADIOLOGY_BILLING_CATEGORY.trim().toLowerCase()
      ) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'This invoice line is not a Radiology & Imaging service.',
        );
      }
      const existing = await tx.radiologyOrderItem.findFirst({
        where: { invoiceItemId: params.invoiceItemId },
      });
      if (existing) {
        throw invoiceLinkException(
          'INVOICE_ITEM_ALREADY_CONSUMED',
          'This paid invoice item has already been used for a radiology order item.',
        );
      }
    } else if (params.mode === 'lab') {
      const okCat = LAB_BILLING_CATEGORIES.some(
        (c) =>
          !!categoryName &&
          categoryName.trim().toLowerCase() === c.trim().toLowerCase(),
      );
      if (!okCat) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'This invoice line is not a laboratory service.',
        );
      }
      const existing = await tx.labOrder.findFirst({
        where: { invoiceItemId: params.invoiceItemId },
      });
      if (existing) {
        throw invoiceLinkException(
          'INVOICE_ITEM_ALREADY_CONSUMED',
          'This paid invoice item has already been used for a lab order.',
        );
      }
    } else {
      const okCat = DIALYSIS_BILLING_CATEGORIES.some(
        (c) =>
          !!categoryName &&
          categoryName.trim().toLowerCase() === c.trim().toLowerCase(),
      );
      if (!okCat) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'This invoice line is not a dialysis service.',
        );
      }
      const existing = await tx.dialysisSession.findFirst({
        where: { invoiceItemId: params.invoiceItemId },
      });
      if (existing) {
        throw invoiceLinkException(
          'INVOICE_ITEM_ALREADY_CONSUMED',
          'This paid invoice item has already been used for a dialysis session.',
        );
      }
    }
  }

  /**
   * Idempotently marks an invoice item as settled.
   * No-op when `invoiceItemId` is empty or already settled.
   */
  async settleInvoiceItemIfPresent(
    tx: Prisma.TransactionClient,
    invoiceItemId?: string | null,
  ): Promise<void> {
    if (!invoiceItemId) return;
    await tx.invoiceItem.updateMany({
      where: { id: invoiceItemId, settled: false },
      data: { settled: true },
    });
  }

  private static consultationCategoryWhere(): Prisma.ServiceCategoryWhereInput {
    return {
      name: {
        equals: CONSULTATION_BILLING_CATEGORY,
        mode: 'insensitive',
      },
    };
  }

  private static consumableConsultationItemWhere(
    now: Date,
  ): Prisma.InvoiceItemWhereInput {
    return {
      settled: false,
      consultationVisitsConsumed: { lt: CONSULTATION_CREDIT_MAX_VISITS },
      consultationCreditExpiresAt: { gt: now },
      service: {
        category: InvoiceService.consultationCategoryWhere(),
      },
    };
  }

  isConsultationCreditConsumable(
    item: {
      settled: boolean;
      consultationVisitsConsumed: number;
      consultationCreditExpiresAt: Date | null;
    },
    now: Date = new Date(),
  ): boolean {
    if (item.settled) return false;
    if (item.consultationVisitsConsumed >= CONSULTATION_CREDIT_MAX_VISITS) {
      return false;
    }
    if (!item.consultationCreditExpiresAt) return false;
    return item.consultationCreditExpiresAt > now;
  }

  private addConsultationCreditValidityDays(paidAt: Date): Date {
    const expiresAt = new Date(paidAt);
    expiresAt.setDate(expiresAt.getDate() + CONSULTATION_CREDIT_VALIDITY_DAYS);
    return expiresAt;
  }

  async stampConsultationCreditExpiry(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    paidAt: Date,
  ): Promise<void> {
    const expiresAt = this.addConsultationCreditValidityDays(paidAt);
    await tx.invoiceItem.updateMany({
      where: {
        invoiceId,
        consultationCreditExpiresAt: null,
        service: {
          category: InvoiceService.consultationCategoryWhere(),
        },
      },
      data: { consultationCreditExpiresAt: expiresAt },
    });
  }

  /**
   * Drop unused OPD consultation credit after HMO coverage is reversed and the
   * invoice is no longer PAID, so a mistaken cover cannot keep free visits.
   */
  async clearUnusedConsultationCredit(
    tx: Prisma.TransactionClient,
    invoiceId: string,
  ): Promise<void> {
    await tx.invoiceItem.updateMany({
      where: {
        invoiceId,
        consultationVisitsConsumed: 0,
        consultationCreditExpiresAt: { not: null },
        service: {
          category: InvoiceService.consultationCategoryWhere(),
        },
      },
      data: { consultationCreditExpiresAt: null },
    });
  }

  /**
   * Consumes one OPD visit from consultation credit lines on the encounter invoice.
   * After the first visit, clears invoice.encounterId so the credit can be selected again.
   */
  async settleConsultationItemsForEncounter(
    tx: Prisma.TransactionClient,
    encounterId: string,
  ): Promise<void> {
    const items = await tx.invoiceItem.findMany({
      where: {
        settled: false,
        invoice: { encounterId },
        service: {
          category: InvoiceService.consultationCategoryWhere(),
        },
      },
      select: {
        id: true,
        invoiceId: true,
        consultationVisitsConsumed: true,
      },
    });
    if (!items.length) return;

    const invoiceIds = new Set<string>();
    let releaseInvoiceForReuse = false;

    for (const item of items) {
      const visitsConsumed = item.consultationVisitsConsumed + 1;
      const exhausted = visitsConsumed >= CONSULTATION_CREDIT_MAX_VISITS;
      await tx.invoiceItem.update({
        where: { id: item.id },
        data: {
          consultationVisitsConsumed: visitsConsumed,
          settled: exhausted,
        },
      });
      invoiceIds.add(item.invoiceId);
      if (!exhausted) releaseInvoiceForReuse = true;
    }

    if (releaseInvoiceForReuse) {
      await tx.invoice.updateMany({
        where: { id: { in: [...invoiceIds] } },
        data: { encounterId: null },
      });
    }
  }

  /**
   * Picks the first paid consultation credit for a patient (FIFO by expiry, then invoice).
   */
  async findFirstConsumableConsultationItem(
    tx: Prisma.TransactionClient,
    patientId: string,
  ): Promise<{ invoiceId: string; invoiceItemId: string } | null> {
    const now = new Date();
    const itemWhere = InvoiceService.consumableConsultationItemWhere(now);

    const invoice = await tx.invoice.findFirst({
      where: {
        patientId,
        status: InvoiceStatus.PAID,
        encounterId: null,
        invoiceItems: { some: itemWhere },
      },
      include: {
        invoiceItems: {
          where: itemWhere,
          select: { id: true, consultationCreditExpiresAt: true },
          orderBy: [
            { consultationCreditExpiresAt: 'asc' },
            { id: 'asc' },
          ],
          take: 1,
        },
      },
      orderBy: { updatedAt: 'asc' },
    });
    const invoiceItemId = invoice?.invoiceItems?.[0]?.id;
    if (!invoice || !invoiceItemId) return null;
    return { invoiceId: invoice.id, invoiceItemId };
  }

  /**
   * Human-readable reason when no consumable consultation credit exists (for OPD start errors).
   */
  async getConsultationCreditBlockReason(
    tx: Prisma.TransactionClient,
    patientId: string,
  ): Promise<string> {
    const now = new Date();
    const items = await tx.invoiceItem.findMany({
      where: {
        invoice: { patientId, status: InvoiceStatus.PAID },
        service: {
          category: InvoiceService.consultationCategoryWhere(),
        },
      },
      select: {
        settled: true,
        consultationVisitsConsumed: true,
        consultationCreditExpiresAt: true,
        invoice: { select: { encounterId: true } },
      },
      orderBy: { consultationCreditExpiresAt: 'asc' },
    });

    if (!items.length) {
      return 'No paid consultation invoice is on file for this patient.';
    }

    const hasActiveEncounterHold = items.some((i) => i.invoice.encounterId);
    if (hasActiveEncounterHold) {
      return 'A consultation is already in progress for this patient.';
    }

    const hasExpired = items.some(
      (i) =>
        i.consultationCreditExpiresAt != null &&
        i.consultationCreditExpiresAt <= now,
    );
    if (hasExpired && !items.some((i) => this.isConsultationCreditConsumable(i, now))) {
      return 'The consultation payment has expired (valid for 14 days after payment).';
    }

    const allExhausted = items.every(
      (i) =>
        i.settled ||
        i.consultationVisitsConsumed >= CONSULTATION_CREDIT_MAX_VISITS,
    );
    if (allExhausted) {
      return 'The consultation payment has already been used for the maximum number of visits (2).';
    }

    return 'No paid consultation credit is currently available for this patient.';
  }

  async listConsultationCredits(patientId: string) {
    const now = new Date();
    const items = await this.prisma.invoiceItem.findMany({
      where: {
        invoice: { patientId, status: InvoiceStatus.PAID },
        service: {
          category: InvoiceService.consultationCategoryWhere(),
        },
      },
      include: {
        service: { select: { id: true, name: true } },
        invoice: { select: { id: true, invoiceID: true, encounterId: true } },
      },
      orderBy: [
        { consultationCreditExpiresAt: 'asc' },
        { id: 'asc' },
      ],
    });

    return {
      credits: items.map((item) => {
        const visitsRemaining = Math.max(
          0,
          CONSULTATION_CREDIT_MAX_VISITS - item.consultationVisitsConsumed,
        );
        const expired =
          item.consultationCreditExpiresAt != null &&
          item.consultationCreditExpiresAt <= now;
        return {
          invoiceItemId: item.id,
          invoiceId: item.invoice.id,
          invoiceID: item.invoice.invoiceID,
          serviceId: item.service?.id ?? null,
          serviceName: item.service?.name ?? null,
          visitsConsumed: item.consultationVisitsConsumed,
          visitsRemaining,
          expiresAt: item.consultationCreditExpiresAt?.toISOString() ?? null,
          expired,
          settled: item.settled,
          consumable:
            !item.invoice.encounterId &&
            this.isConsultationCreditConsumable(item, now),
        };
      }),
    };
  }

  /** When auto-adding a service line from an encounter, enforce Radiology vs Lab category rules. */
  async assertServiceCategoryForEncounterBilling(
    serviceId: string,
    mode: 'radiology' | 'lab' | 'dialysis',
  ): Promise<void> {
    const svc = await this.prisma.service.findUnique({
      where: { id: serviceId },
      include: { category: { select: { name: true } } },
    });
    if (!svc) {
      throw new NotFoundException(`Service "${serviceId}" not found.`);
    }
    const name = svc.category?.name ?? null;
    if (mode === 'radiology') {
      if (
        !name ||
        name.trim().toLowerCase() !==
        RADIOLOGY_BILLING_CATEGORY.trim().toLowerCase()
      ) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'Encounter billing for imaging/radiology must use a Radiology & Imaging service.',
        );
      }
    } else if (mode === 'lab') {
      const okCat = LAB_BILLING_CATEGORIES.some(
        (c) => !!name && name.trim().toLowerCase() === c.trim().toLowerCase(),
      );
      if (!okCat) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'Encounter billing for laboratory orders must use a Laboratory service category.',
        );
      }
    } else {
      const okCat = DIALYSIS_BILLING_CATEGORIES.some(
        (c) => !!name && name.trim().toLowerCase() === c.trim().toLowerCase(),
      );
      if (!okCat) {
        throw invoiceLinkException(
          'INVOICE_ITEM_CATEGORY_MISMATCH',
          'Encounter billing for dialysis must use a Dialysis service category.',
        );
      }
    }
  }

  /** When auto-adding a procedure service line from an encounter, enforce allowed categories. */
  async assertServiceCategoryForProcedureBilling(
    serviceId: string,
  ): Promise<void> {
    const svc = await this.prisma.service.findUnique({
      where: { id: serviceId },
      include: { category: { select: { name: true } } },
    });
    if (!svc) {
      throw new NotFoundException(`Service "${serviceId}" not found.`);
    }
    // const name = svc.category?.name ?? null;
    // const okCat = PROCEDURE_BILLING_CATEGORIES.some(
    //   (c) => !!name && name.trim().toLowerCase() === c.trim().toLowerCase(),
    // );
    // if (!okCat) {
    //   throw invoiceLinkException(
    //     'INVOICE_ITEM_CATEGORY_MISMATCH',
    //     'Encounter procedure billing must use a Therapy, Physiotherapy, or Procedures service category.',
    //   );
    // }
  }

  private patientAgeYears(dob: Date | null | undefined): number | null {
    if (!dob) return null;
    const birth = new Date(dob);
    const today = new Date();
    let age = today.getFullYear() - birth.getFullYear();
    const m = today.getMonth() - birth.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) {
      age -= 1;
    }
    return age;
  }

  /** Doctor urgency shown on lab and radiology waiting lists. */
  private displayUrgency(
    raw: string | null | undefined,
  ): 'Routine' | 'Urgent' | 'STAT' | null {
    const value = raw?.trim().toUpperCase() ?? '';
    if (!value) return null;
    if (value === 'STAT' || value === 'EMERGENCY') return 'STAT';
    if (value === 'URGENT') return 'Urgent';
    if (value === 'ROUTINE') return 'Routine';
    return null;
  }

  private highestUrgency(
    values: Array<string | null | undefined>,
  ): 'Routine' | 'Urgent' | 'STAT' {
    const rank = { Routine: 1, Urgent: 2, STAT: 3 } as const;
    let best: 'Routine' | 'Urgent' | 'STAT' = 'Routine';
    for (const value of values) {
      const label = this.displayUrgency(value);
      if (label && rank[label] > rank[best]) best = label;
    }
    return best;
  }

  /** Maps billing payment method to invoice payment source enum. */
  paymentMethodToInvoiceSource(
    method: InvoicePaymentMethod,
  ): InvoicePaymentSource {
    switch (method) {
      case InvoicePaymentMethod.CASH:
        return InvoicePaymentSource.CASH;
      case InvoicePaymentMethod.CARD:
        return InvoicePaymentSource.CARD;
      case InvoicePaymentMethod.TRANSFER:
        return InvoicePaymentSource.TRANSFER;
      case InvoicePaymentMethod.INSURANCE:
        return InvoicePaymentSource.INSURANCE;
      case InvoicePaymentMethod.WAIVER:
        return InvoicePaymentSource.WAIVER;
      case InvoicePaymentMethod.WALLET:
        return InvoicePaymentSource.WALLET;
      default:
        return InvoicePaymentSource.CASH;
    }
  }

  private sourceToDefaultMethod(
    source: InvoicePaymentSource,
  ): InvoicePaymentMethod | undefined {
    switch (source) {
      case InvoicePaymentSource.CASH:
        return InvoicePaymentMethod.CASH;
      case InvoicePaymentSource.TRANSFER:
        return InvoicePaymentMethod.TRANSFER;
      case InvoicePaymentSource.CARD:
        return InvoicePaymentMethod.CARD;
      case InvoicePaymentSource.INSURANCE:
        return InvoicePaymentMethod.INSURANCE;
      case InvoicePaymentSource.WAIVER:
        return InvoicePaymentMethod.WAIVER;
      case InvoicePaymentSource.WALLET:
      default:
        return undefined;
    }
  }

  private async ensureWallet(
    patientId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    return tx.patientWallet.upsert({
      where: { patientId },
      update: {},
      create: { patientId },
    });
  }

  private async invoiceCoveredAmount(
    invoiceId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    const coverageModel = (tx as unknown as { invoiceCoverage?: any }).invoiceCoverage;
    if (!coverageModel?.aggregate) {
      return new Prisma.Decimal(0);
    }
    const aggregated = await tx.invoiceCoverage.aggregate({
      where: {
        invoiceId,
        status: { not: 'REVERSED' },
      },
      _sum: { amount: true },
    });
    return this.asDecimal(aggregated._sum.amount ?? 0);
  }

  computeLineCoverageFromRows(
    items: Array<{
      id: string;
      unitPrice: Prisma.Decimal;
      quantity: number;
      isRecurringDaily: boolean;
      usageSegments: Array<{ startAt: Date; endAt: Date | null }>;
    }>,
    coverages: Array<{
      scope: 'INVOICE' | 'ITEM';
      amount: Prisma.Decimal;
      invoiceItemId: string | null;
    }>,
    now: Date,
  ): Map<string, Prisma.Decimal> {
    const lineTotals = new Map<string, Prisma.Decimal>();
    let invoiceGross = new Prisma.Decimal(0);
    for (const item of items) {
      const total = invoiceLineTotal(item, now);
      lineTotals.set(item.id, total);
      invoiceGross = invoiceGross.add(total);
    }

    const perLineCovered = new Map<string, Prisma.Decimal>(
      items.map((it) => [it.id, new Prisma.Decimal(0)]),
    );
    let invoiceScopeCovered = new Prisma.Decimal(0);

    for (const c of coverages) {
      const amt = this.asDecimal(c.amount);
      if (amt.lte(0)) continue;
      if (c.scope === 'ITEM' && c.invoiceItemId && perLineCovered.has(c.invoiceItemId)) {
        perLineCovered.set(
          c.invoiceItemId,
          this.asDecimal(perLineCovered.get(c.invoiceItemId)!).add(amt),
        );
      } else if (c.scope === 'INVOICE') {
        invoiceScopeCovered = invoiceScopeCovered.add(amt);
      }
    }

    if (invoiceScopeCovered.gt(0) && invoiceGross.gt(0)) {
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const lineTotal = this.asDecimal(lineTotals.get(item.id)!);
        const proportional =
          idx === items.length - 1
            ? invoiceScopeCovered.sub(
              [...items.slice(0, idx)].reduce((sum, prev) => {
                const prevTotal = this.asDecimal(lineTotals.get(prev.id)!);
                return sum.add(invoiceScopeCovered.mul(prevTotal).div(invoiceGross));
              }, new Prisma.Decimal(0)),
            )
            : invoiceScopeCovered.mul(lineTotal).div(invoiceGross);
        const next = this.asDecimal(perLineCovered.get(item.id)!).add(proportional);
        perLineCovered.set(item.id, next.gt(lineTotal) ? lineTotal : next);
      }
    }

    return perLineCovered;
  }

  async recalculateInvoiceTotals(
    invoiceId: string,
    tx: Prisma.TransactionClient = this.prisma,
    now: Date = new Date(),
  ) {
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        invoiceItems: {
          include: {
            usageSegments: {
              orderBy: { startAt: 'asc' },
            },
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);

    const totalAmount = invoice.invoiceItems.reduce((sum, item) => {
      const unitPrice = this.asDecimal(item.unitPrice);
      if (item.isRecurringDaily) {
        const totalDays = computeRecurringDays(item.usageSegments, now);
        return sum.add(unitPrice.mul(totalDays));
      }
      return sum.add(unitPrice.mul(item.quantity));
    }, new Prisma.Decimal(0));

    if (invoice.status === InvoiceStatus.DELETED) {
      return tx.invoice.update({
        where: { id: invoiceId },
        data: { totalAmount, status: InvoiceStatus.DELETED },
      });
    }

    const amountPaid = this.asDecimal(invoice.amountPaid);
    const coveredAmount = await this.invoiceCoveredAmount(invoiceId, tx);
    let status: InvoiceStatus = InvoiceStatus.PENDING;
    if (totalAmount.gt(0) && amountPaid.add(coveredAmount).gte(totalAmount)) {
      status = InvoiceStatus.PAID;
    } else if (amountPaid.gt(0) || coveredAmount.gt(0)) {
      status = InvoiceStatus.PARTIALLY_PAID;
    }

    return tx.invoice.update({
      where: { id: invoiceId },
      data: { totalAmount, status },
    });
  }

  // ─── Invoice CRUD ─────────────────────────────────────────────────────────────

  /** Shown on each line item when the creator is known */
  private static readonly invoiceItemCreatedBySelect = {
    id: true,
    firstName: true,
    lastName: true,
  } as const;

  private static readonly invoiceCreateInclude = {
    patient: {
      select: patientNameFieldsSelect,
    },
    createdBy: { select: { id: true, firstName: true, lastName: true } },
    invoiceItems: {
      include: {
        service: { select: { id: true, name: true, cost: true } },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    },
    consultingRoom: { select: { id: true, name: true } },
    vitals: true,
  } satisfies Prisma.InvoiceInclude;

  /**
   * Create a new invoice for a patient.
   * If the patient already has a PENDING or PARTIALLY_PAID invoice, that invoice
   * is returned and updated (staff/encounter) instead of creating another.
   * After the bill is PAID, a new invoice must be created for new charges.
   * The authenticated staff member is recorded as `createdBy` on new invoices,
   * or `updatedBy` when reusing an open invoice.
   */
  async create(dto: CreateInvoiceDto, req: any) {
    if (dto.consultingRoomId) {
      await this.assertConsultingRoomExists(dto.consultingRoomId);
    }
    if (dto.vitalsId) {
      await this.assertVitalsLinkValid({
        vitalsId: dto.vitalsId,
        patientId: dto.patientId,
      });
    }

    const existing = await this.findOpenInvoiceForPatient(dto.patientId);
    if (existing) {
      await this.prisma.invoice.update({
        where: { id: existing.id },
        data: {
          ...(dto.staffId !== undefined && { staffId: dto.staffId }),
          ...(dto.encounterId !== undefined && {
            encounterId: dto.encounterId,
          }),
          ...(dto.consultingRoomId !== undefined && {
            consultingRoomId: dto.consultingRoomId,
          }),
          ...(dto.vitalsId !== undefined && { vitalsId: dto.vitalsId }),
          updatedById: req.user.sub,
        },
      });
      await this.recalculateInvoiceTotals(existing.id);
      return this.prisma.invoice.findUniqueOrThrow({
        where: { id: existing.id },
        include: InvoiceService.invoiceCreateInclude,
      });
    }

    return this.prisma.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId: dto.patientId,
        status: dto.status ?? InvoiceStatus.PENDING,
        createdById: req.user.sub,
        staffId: dto.staffId ?? '',
        encounterId: dto.encounterId ?? undefined,
        consultingRoomId: dto.consultingRoomId ?? undefined,
        vitalsId: dto.vitalsId ?? undefined,
      },
      include: InvoiceService.invoiceCreateInclude,
    });
  }

  /** Query params may send booleans as strings (`?allowIP=true`). */
  private parseAllowInpatient(value: unknown): boolean {
    if (value === true) return true;
    if (value === false || value === undefined || value === null) return false;
    if (typeof value === 'string') return value.toLowerCase() === 'true';
    return Boolean(value);
  }

  /**
   * Optional `?status=` query (case-insensitive).
   * Supports:
   * - single value: `PAID`
   * - comma list: `PENDING,PARTIALLY_PAID`
   * - bracket list string: `['PENDING','PARTIALLY_PAID']`
   */
  private parseInvoiceListStatus(value: unknown): InvoiceStatus[] | undefined {
    if (value === undefined || value === null || value === '') return undefined;

    const allowed = Object.values(InvoiceStatus) as string[];
    const raw = String(value).trim();

    // Remove optional wrappers like [ ... ] and quotes.
    const unwrapped = raw.startsWith('[') && raw.endsWith(']')
      ? raw.slice(1, -1)
      : raw;

    const parts = unwrapped
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
      .map((s) => s.toUpperCase().replace(/-/g, '_'));

    const normalizedList = parts.length > 0
      ? [...new Set(parts)]
      : [raw.toUpperCase().replace(/-/g, '_')];

    const invalid = normalizedList.filter((s) => !allowed.includes(s));
    if (invalid.length > 0) {
      throw new BadRequestException(
        `Invalid invoice status filter. Use one of: ${allowed.join(', ')}.`,
      );
    }

    return normalizedList as InvoiceStatus[];
  }

  private invoiceListWhere(
    from: Date,
    to: Date,
    allowInpatient: boolean,
    rawQuery?: string,
    category?: string,
    invoiceStatuses?: InvoiceStatus[],
    /** `Patient.id` / invoice FK — not the optional hospital `Patient.patientId` string */
    filterPatientId?: string,
  ): Prisma.InvoiceWhereInput {
    const patientStatus = allowInpatient
      ? PatientStatus.ADMITED
      : PatientStatus.OUTPATIENT;
    const updatedAt: Prisma.DateTimeFilter = { gte: from, lte: to };
    const statusWhere: Prisma.InvoiceWhereInput = invoiceStatuses?.length
      ? invoiceStatuses.length === 1
        ? { status: invoiceStatuses[0] }
        : { status: { in: invoiceStatuses } }
      : { status: { not: InvoiceStatus.DELETED } };
    const patientPkScope: Prisma.InvoiceWhereInput = filterPatientId?.trim()
      ? { patientId: filterPatientId.trim() }
      : {};
    const q = rawQuery?.trim();
    if (!q) {
      return {
        ...patientPkScope,
        ...statusWhere,
        updatedAt,
        patient: { status: patientStatus },
      };
    }

    const needle = { contains: q, mode: 'insensitive' as const };

    if (category === 'patientId') {
      return {
        ...patientPkScope,
        ...statusWhere,
        updatedAt,
        patient: { status: patientStatus, patientId: needle },
      };
    }
    if (category === 'fullName') {
      return {
        ...patientPkScope,
        ...statusWhere,
        updatedAt,
        patient: {
          status: patientStatus,
          ...buildPatientNameSearchWhere(q),
        },
      };
    }
    if (category === 'service') {
      return {
        ...patientPkScope,
        ...statusWhere,
        updatedAt,
        patient: { status: patientStatus },
        invoiceItems: {
          some: { service: { name: needle } },
        },
      };
    }
    if (category) {
      return {
        ...patientPkScope,
        ...statusWhere,
        updatedAt,
        patient: { status: patientStatus },
      };
    }

    return {
      ...patientPkScope,
      ...statusWhere,
      updatedAt,
      AND: [
        { patient: { status: patientStatus } },
        {
          OR: [
            {
              patient: {
                OR: [
                  buildPatientNameSearchWhere(q),
                  { patientId: needle },
                ],
              },
            },
            {
              invoiceItems: {
                some: { service: { name: needle } },
              },
            },
          ],
        },
      ],
    };
  }

  private static readonly invoiceFindAllInclude = {
    staff: {
      select: { id: true, firstName: true, lastName: true },
    },
    invoiceItems: {
      include: {
        service: {
          select: { id: true, name: true, cost: true },
        },
        drug: {
          select: {
            id: true,
            genericName: true,
            brandName: true,
            strength: true,
            dosageForm: true,
          },
        },
        purchasesLocation: {
          select: {
            id: true,
            name: true
          },
        },
        purchaseItem: {
          select: {
            id: true,
            itemName: true
          },

        },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    },
    patient: {
      select: {
        ...patientNameFieldsSelect,
        hmo: true,
        hmoId: true,
      },
    },
    createdBy: { select: { id: true, firstName: true, lastName: true } },
    consultingRoom: { select: { id: true, name: true } },
    vitals: true,
    _count: { select: { invoiceItems: true } },
  } satisfies Prisma.InvoiceInclude;

  /**
   * Paginated list of all invoices, most-recent first.
   * Inpatient vs outpatient is enforced via the related patient's `status`
   * (`ADMITED` when allowIP is true, otherwise `OUTPATIENT`).
   * Optional `status` filters by invoice payment status (PENDING, PARTIALLY_PAID, PAID).
   * Optional `patientId` is the patient's primary-key UUID and matches `Invoice.patientId`.
   */
  async findAll(
    params: DateRangeSkipTakeDto & {
      search?: string;
      category?: string;
      query?: string;
      allowIP: boolean;
      status?: string;
      /** Patient primary key UUID (`Patient.id`); filters `Invoice.patientId` */
      patientId?: string;
    },
  ) {
    const {
      skip = 0,
      take = 20,
      fromDate,
      toDate,
      query,
      category,
      patientId,
    } = params;
    const { from, to } = parseDateRange(fromDate, toDate);
    const allowInpatient = this.parseAllowInpatient(params.allowIP);
    const invoiceStatuses = this.parseInvoiceListStatus(params.status);
    const where = this.invoiceListWhere(
      from,
      to,
      allowInpatient,
      query,
      category,
      invoiceStatuses,
      patientId,
    );
    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take,
        orderBy: { updatedAt: 'desc' },
        include: InvoiceService.invoiceFindAllInclude,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return { invoices, total, skip, take };
  }

  /**
   * Waiting-room filter for PAID invoices not linked to an active encounter.
   * Includes return OPD visits while consultation credit is still consumable
   * (even when `updatedAt` is outside the requested date range), and omits
   * consultation-only invoices whose credit is expired or fully used.
   */
  private static paidWithoutEncounterWhere(
    from: Date,
    to: Date,
    now: Date,
    patientStatus: PatientStatus,
    patientPkScope: Prisma.InvoiceWhereInput,
  ): Prisma.InvoiceWhereInput {
    const consumableConsultation =
      InvoiceService.consumableConsultationItemWhere(now);
    const consultationCategory = InvoiceService.consultationCategoryWhere();

    return {
      ...patientPkScope,
      status: InvoiceStatus.PAID,
      encounterId: null,
      patient: { status: patientStatus },
      OR: [
        { invoiceItems: { some: consumableConsultation } },
        {
          updatedAt: { gte: from, lte: to },
          OR: [
            {
              NOT: {
                invoiceItems: {
                  some: { service: { category: consultationCategory } },
                },
              },
            },
            { invoiceItems: { some: consumableConsultation } },
            {
              invoiceItems: {
                some: {
                  service: { category: { NOT: consultationCategory } },
                },
              },
            },
          ],
        },
      ],
    };
  }

  /**
   * PAID invoices with consumable consultation credit for one patient
   * (visits remaining, not expired, no active encounter hold).
   */
  private static patientConsumableConsultationCreditWhere(
    patientId: string,
    now: Date,
    patientStatus: PatientStatus,
  ): Prisma.InvoiceWhereInput {
    return {
      patientId,
      status: InvoiceStatus.PAID,
      encounterId: null,
      patient: { status: patientStatus },
      invoiceItems: {
        some: InvoiceService.consumableConsultationItemWhere(now),
      },
    };
  }

  /** Accept patient UUID (`Patient.id`) or hospital chart number (`Patient.patientId`). */
  private async resolvePatientPk(patientRef: string): Promise<string | null> {
    const trimmed = patientRef.trim();
    if (!trimmed) return null;
    const patient = await this.prisma.patient.findFirst({
      where: {
        OR: [{ id: trimmed }, { patientId: trimmed }],
      },
      select: { id: true },
    });
    return patient?.id ?? null;
  }

  /**
   * Paginated PAID invoices with no linked encounter (`encounterId` is null).
   * When `patientId` is set, returns only that patient's invoices that still
   * have consumable consultation credit (visits left within the 14-day window).
   * Otherwise uses the waiting-room filter (date range + reusable credit OR).
   * Consultation lines expose `consultationVisitsConsumed`,
   * `consultationCreditExpiresAt`, and `settled` on each `invoiceItem`.
   */
  async findPaidWithoutEncounter(
    params: DateRangeSkipTakeDto & {
      allowIP?: boolean;
      patientId?: string;
    },
  ) {
    const { skip = 0, take = 20, fromDate, toDate, patientId } = params;
    const now = new Date();
    const { from, to } = parseDateRange(fromDate, toDate);
    const allowInpatient = this.parseAllowInpatient(params.allowIP);
    const patientStatus = allowInpatient
      ? PatientStatus.ADMITED
      : PatientStatus.OUTPATIENT;
    const trimmedPatientRef = patientId?.trim();
    let resolvedPatientPk: string | undefined;
    if (trimmedPatientRef) {
      const pk = await this.resolvePatientPk(trimmedPatientRef);
      if (!pk) {
        return { invoices: [], total: 0, skip, take };
      }
      resolvedPatientPk = pk;
    }
    const where = resolvedPatientPk
      ? InvoiceService.patientConsumableConsultationCreditWhere(
          resolvedPatientPk,
          now,
          patientStatus,
        )
      : InvoiceService.paidWithoutEncounterWhere(
          from,
          to,
          now,
          patientStatus,
          {},
        );
    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take,
        orderBy: resolvedPatientPk
          ? [{ updatedAt: 'asc' }]
          : [{ updatedAt: 'desc' }],
        include: InvoiceService.invoiceFindAllInclude,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return { invoices, total, skip, take };
  }

  async findByPatient(patientId: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { patientId },
      orderBy: { updatedAt: 'desc' },
      include: {
        createdBy: { select: { id: true, firstName: true, lastName: true } },
        invoiceItems: {
          include: {
            service: { select: { id: true, name: true, cost: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        },
      },
    });
    return Promise.all(invoices.map((invoice) => this.findOne(invoice.id)));
  }

  /**
   * Full invoice detail with computed `totalAmount`.
   * Accepts invoice UUID (`id`) or human bill number (`invoiceID`).
   */
  async findOne(idOrInvoiceID: string) {
    const id = await this.resolveInvoicePrimaryKey(idOrInvoiceID);
    await this.recalculateInvoiceTotals(id);
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        patient: {
          select: {
            ...patientNameFieldsSelect,
            phoneNumber: true,
            hmoProvider: true
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            staffRole: true,
            accountType: true,
          },
        },
        updatedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            staffRole: true,
            accountType: true,
          },
        },
        staff: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            staffRole: true,
            accountType: true,
          },
        },
        invoiceItems: {
          include: {
            service: {
              select: {
                id: true,
                name: true,
                description: true,
                cost: true,
                category: { select: { id: true, name: true } },
                department: { select: { id: true, name: true } },
              },
            },
            purchaseItem: { select: { id: true, itemName: true } },
            drug: { select: { id: true, genericName: true } },
            usageSegments: true,
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
            refundRequests: {
              where: { status: InvoiceItemRefundStatus.pending },
              include: {
                requestedBy: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true,
                    staffId: true,
                  },
                },
              },
              take: 1,
            },
            radiologyOrderItem: {
              include: { procedure: true, report: true },
            },
            labOrder: true,
            labRequest: true,
            dialysisSession: true,
            medicationOrder: {
              include: { _count: { select: { administrations: true } } },
            },
          },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
        coverages: {
          where: { status: { not: 'REVERSED' } },
          orderBy: { createdAt: 'desc' },
          include: {
            hmo: { select: { id: true, name: true } },
            policy: { select: { id: true, name: true, reason: true, mode: true, value: true } },
            payer: { select: { id: true, firstName: true, lastName: true } },
            appliedBy: { select: { id: true, firstName: true, lastName: true, accountType: true, staffRole: true } },
          },
        },
        refunds: {
          orderBy: { refundedAt: 'desc' },
          include: {
            processedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
          },
        },
        consultingRoom: { select: { id: true, name: true } },
        vitals: true,
        encounter: {
          select: {
            id: true,
            encounterType: true,
            admissionId: true,
            admission: {
              select: {
                id: true,
                status: true,
                admissionDate: true,
                admissionDateTime: true,
                dischargeDate: true,
                dischargeDateTime: true,
                ward: true,
                wardEntity: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException(`Invoice ${idOrInvoiceID} not found`);
    }
    const coveredAmount = await this.invoiceCoveredAmount(id);
    const effectivePayable = this.asDecimal(invoice.totalAmount).sub(coveredAmount);
    const amountDue = effectivePayable.sub(invoice.amountPaid);
    const now = new Date();
    const lineCoveredById = this.computeLineCoverageFromRows(
      invoice.invoiceItems,
      invoice.coverages.map((c) => ({
        scope: c.scope,
        amount: c.amount,
        invoiceItemId: c.invoiceItemId ?? null,
      })),
      now,
    );
    const invoiceItems = invoice.invoiceItems.map((item) => {
      const lineTotal = invoiceLineTotal(item, now);
      const lineCovered = this.asDecimal(lineCoveredById.get(item.id) ?? 0);
      const lineEffectiveDue = lineTotal.sub(lineCovered);
      const paid = this.asDecimal(item.amountPaid);
      const refundFields = this.itemRefundService.enrichItemRefundFields({
        ...item,
        invoice: { id: invoice.id, staffId: invoice.staffId, patientId: invoice.patientId },
      });
      return {
        ...item,
        lineTotal,
        lineCovered,
        lineEffectiveDue,
        lineAmountDue: lineEffectiveDue.sub(paid),
        ...refundFields,
      };
    });

    // Invoice is authoritative for client-facing due amount.
    // Do not override with linked transaction financial fields.
    const netAmountDue = amountDue;
    const billType = deriveBillType(invoice.encounter);
    const wardName =
      invoice.encounter?.admission?.wardEntity?.name?.trim() ||
      invoice.encounter?.admission?.ward?.trim() ||
      null;

    return {
      ...invoice,
      invoiceItems,
      coveredAmount,
      effectivePayable,
      amountDue,
      netAmountDue,
      billType,
      wardName,
    };
  }

  /**
   * Update invoice status or associated staff.
   * Authenticated staff member is recorded as `updatedBy`.
   */
  async update(id: string, dto: UpdateInvoiceDto, req: any) {
    const existing = await this.findOne(id);
    if (dto.consultingRoomId) {
      await this.assertConsultingRoomExists(dto.consultingRoomId);
    }
    if (dto.vitalsId) {
      await this.assertVitalsLinkValid({
        vitalsId: dto.vitalsId,
        patientId: existing.patientId,
        invoiceIdToIgnore: id,
      });
    }
    return this.prisma.invoice.update({
      where: { id },
      data: {
        status: dto.status,
        staffId: dto.staffId,
        encounterId: dto.encounterId,
        consultingRoomId: dto.consultingRoomId,
        vitalsId: dto.vitalsId,
        updatedById: req.user.sub,
      },
      include: {
        patient: {
          select: patientNameFieldsSelect,
        },
        updatedBy: { select: { id: true, firstName: true, lastName: true } },
        consultingRoom: { select: { id: true, name: true } },
        vitals: true,
        invoiceItems: {
          include: {
            service: { select: { id: true, name: true, cost: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        },
      },
    });
  }

  /**
   * Delete an invoice with its line items.
   * Only `PENDING` invoices are deletable.
   */
  async remove(id: string) {
    const invoice = await this.findOne(id);
    if (invoice.status !== InvoiceStatus.PENDING) {
      throw new BadRequestException(
        'Cannot delete invoice: only PENDING invoices can be deleted.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({
        where: { invoiceId: id },
      });
      return tx.invoice.delete({ where: { id } });
    });
  }

  private async getMovableItemIdsForInvoice(
    invoiceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ movableIds: string[]; unmovableIds: string[] }> {
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId },
      include: { _count: { select: { allocations: true } } },
    });
    const movableIds: string[] = [];
    const unmovableIds: string[] = [];
    for (const item of items) {
      if (
        item.settled ||
        this.asDecimal(item.amountPaid).gt(0) ||
        item._count.allocations > 0
      ) {
        unmovableIds.push(item.id);
      } else {
        movableIds.push(item.id);
      }
    }
    return { movableIds, unmovableIds };
  }

  private async repointInvoiceItemLinks(
    itemIds: string[],
    targetInvoiceId: string,
    tx: Prisma.TransactionClient,
  ) {
    if (itemIds.length === 0) return;
    await tx.invoiceItem.updateMany({
      where: { id: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.labRequest.updateMany({
      where: { invoiceItemId: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.dialysisSession.updateMany({
      where: { invoiceItemId: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.dialysisSessionConsumable.updateMany({
      where: { invoiceItemId: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.surgeryRequest.updateMany({
      where: { invoiceItemId: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.theatreCaseConsumable.updateMany({
      where: { invoiceItemId: { in: itemIds } },
      data: { invoiceId: targetInvoiceId },
    });
  }

  private async repointInvoiceLevelLinks(
    sourceInvoiceId: string,
    targetInvoiceId: string,
    tx: Prisma.TransactionClient,
  ) {
    await tx.labRequest.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.dialysisSession.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.dialysisSessionConsumable.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.surgeryRequest.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.theatreCaseConsumable.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.invoiceDrugReturn.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
    await tx.invoicePurchaseItemReturn.updateMany({
      where: { invoiceId: sourceInvoiceId },
      data: { invoiceId: targetInvoiceId },
    });
  }

  private async transferInvoiceMetadata(
    source: {
      id: string;
      vitalsId: string | null;
      encounterId: string | null;
      consultingRoomId: string | null;
    },
    targetInvoiceId: string,
    tx: Prisma.TransactionClient,
  ) {
    const target = await tx.invoice.findUniqueOrThrow({
      where: { id: targetInvoiceId },
      select: {
        id: true,
        vitalsId: true,
        encounterId: true,
        consultingRoomId: true,
      },
    });

    const targetUpdates: Prisma.InvoiceUncheckedUpdateInput = {};
    if (!target.vitalsId && source.vitalsId) {
      await tx.invoice.update({
        where: { id: source.id },
        data: { vitalsId: null },
      });
      targetUpdates.vitalsId = source.vitalsId;
    }
    if (!target.encounterId && source.encounterId) {
      targetUpdates.encounterId = source.encounterId;
    }
    if (!target.consultingRoomId && source.consultingRoomId) {
      targetUpdates.consultingRoomId = source.consultingRoomId;
    }
    if (Object.keys(targetUpdates).length > 0) {
      await tx.invoice.update({
        where: { id: targetInvoiceId },
        data: targetUpdates,
      });
    }

    const [targetAssignment, sourceAssignment] = await Promise.all([
      tx.outpatientNurseAssignment.findUnique({
        where: { invoiceId: targetInvoiceId },
      }),
      tx.outpatientNurseAssignment.findUnique({
        where: { invoiceId: source.id },
      }),
    ]);
    if (!targetAssignment && sourceAssignment) {
      await tx.outpatientNurseAssignment.update({
        where: { id: sourceAssignment.id },
        data: { invoiceId: targetInvoiceId },
      });
    } else if (targetAssignment && sourceAssignment) {
      await tx.outpatientNurseAssignment.delete({
        where: { id: sourceAssignment.id },
      });
    }
  }

  /**
   * Moves the given line items onto a new invoice for the same patient.
   * Copies encounter and consulting room from the source; `vitalsId` stays on the
   * source invoice only (PatientVitals is one-to-one with an invoice).
   * Blocked for paid invoices and for lines that are settled, paid, or have allocations.
   */
  async splitInvoice(sourceInvoiceId: string, dto: SplitInvoiceDto, req: any) {
    const uniqueItemIds = [...new Set(dto.invoiceItemIds)];
    if (uniqueItemIds.length === 0) {
      throw new BadRequestException(
        'At least one invoice line id is required.',
      );
    }

    const { newInvoiceId } = await this.prisma.$transaction(async (tx) => {
      const source = await tx.invoice.findUnique({
        where: { id: sourceInvoiceId },
      });
      if (!source) {
        throw new NotFoundException(`Invoice ${sourceInvoiceId} not found`);
      }
      this.assertInvoiceNotPaid(source.status);

      const totalLines = await tx.invoiceItem.count({
        where: { invoiceId: sourceInvoiceId },
      });
      if (uniqueItemIds.length >= totalLines) {
        throw new BadRequestException(
          'Cannot move every line: leave at least one line on the original invoice.',
        );
      }

      const itemsToMove = await tx.invoiceItem.findMany({
        where: { invoiceId: sourceInvoiceId, id: { in: uniqueItemIds } },
        include: {
          _count: { select: { allocations: true } },
        },
      });
      if (itemsToMove.length !== uniqueItemIds.length) {
        throw new BadRequestException(
          'One or more line items were not found on this invoice.',
        );
      }

      for (const item of itemsToMove) {
        if (item.settled) {
          throw new BadRequestException(
            `Line item ${item.id} is settled and cannot be moved.`,
          );
        }
        if (this.asDecimal(item.amountPaid).gt(0)) {
          throw new BadRequestException(
            `Line item ${item.id} has a payment amount and cannot be moved.`,
          );
        }
        if (item._count.allocations > 0) {
          throw new BadRequestException(
            `Line item ${item.id} has payment allocations and cannot be moved.`,
          );
        }
      }

      const newInvoice = await tx.invoice.create({
        data: {
          invoiceID: generateInvoiceHumanId(),
          patientId: source.patientId,
          status: InvoiceStatus.PENDING,
          amountPaid: new Prisma.Decimal(0),
          totalAmount: new Prisma.Decimal(0),
          createdById: req.user.sub,
          staffId: source.staffId,
          encounterId: source.encounterId ?? undefined,
          consultingRoomId: source.consultingRoomId ?? undefined,
        },
      });

      await this.repointInvoiceItemLinks(uniqueItemIds, newInvoice.id, tx);

      await tx.invoice.update({
        where: { id: sourceInvoiceId },
        data: { updatedById: req.user.sub },
      });

      await this.recalculateInvoiceTotals(sourceInvoiceId, tx);
      await this.recalculateInvoiceTotals(newInvoice.id, tx);

      return { newInvoiceId: newInvoice.id };
    });

    return {
      original: await this.findOne(sourceInvoiceId),
      splitOff: await this.findOne(newInvoiceId),
    };
  }

  /**
   * Join every open invoice for a patient into the latest one (`updatedAt` desc).
   * Moves lines, payments, and related rows. Source coverage rows are left behind
   * and deleted with the emptied invoice. Returns the target invoice id.
   */
  async consolidateOpenInvoicesIntoLatest(
    patientId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<string | null> {
    const openStatuses = [
      InvoiceStatus.PENDING,
      InvoiceStatus.PARTIALLY_PAID,
    ] as const;
    const openInvoices = await tx.invoice.findMany({
      where: { patientId, status: { in: [...openStatuses] } },
      orderBy: { updatedAt: 'desc' },
    });
    if (openInvoices.length === 0) return null;

    const target = openInvoices[0];
    const sources = openInvoices.slice(1);
    for (const source of sources) {
      const remitted = await tx.invoiceCoverage.findFirst({
        where: {
          invoiceId: source.id,
          remittance: { isNot: null },
        },
        select: { id: true },
      });
      if (remitted) {
        throw new BadRequestException(
          `Cannot join invoice ${source.invoiceID}: its coverage has already been remitted.`,
        );
      }

      const items = await tx.invoiceItem.findMany({
        where: { invoiceId: source.id },
        select: { id: true },
      });
      await this.repointInvoiceItemLinks(
        items.map((item) => item.id),
        target.id,
        tx,
      );

      const paidSum = await tx.invoicePayment.aggregate({
        where: { invoiceId: source.id },
        _sum: { amount: true },
      });
      const movedPaid = this.asDecimal(paidSum._sum.amount ?? 0);
      await tx.invoicePayment.updateMany({
        where: { invoiceId: source.id },
        data: { invoiceId: target.id },
      });
      if (movedPaid.gt(0)) {
        await tx.invoice.update({
          where: { id: target.id },
          data: { amountPaid: { increment: movedPaid } },
        });
      }

      await tx.invoiceRefund.updateMany({
        where: { invoiceId: source.id },
        data: { invoiceId: target.id },
      });
      await tx.invoiceItemRefundRequest.updateMany({
        where: { invoiceId: source.id },
        data: { invoiceId: target.id },
      });
      await tx.walletTransaction.updateMany({
        where: { invoiceId: source.id },
        data: { invoiceId: target.id },
      });
      await tx.insuranceClaim.updateMany({
        where: { invoiceId: source.id },
        data: { invoiceId: target.id },
      });
      await this.repointInvoiceLevelLinks(source.id, target.id, tx);
      await this.transferInvoiceMetadata(source, target.id, tx);

      const remainingItems = await tx.invoiceItem.count({
        where: { invoiceId: source.id },
      });
      if (remainingItems > 0) {
        throw new BadRequestException(
          `Could not move every line off invoice ${source.invoiceID}.`,
        );
      }

      await tx.invoice.delete({ where: { id: source.id } });
      await this.recalculateInvoiceTotals(target.id, tx);
      await this.logInvoiceAudit(tx, {
        invoiceId: target.id,
        action: InvoiceAuditAction.ITEM_UPDATED,
        description: `HMO cover merged invoice ${source.invoiceID} (${items.length} line(s)) into this bill.`,
        metadata: {
          sourceInvoiceId: source.id,
          sourceInvoiceID: source.invoiceID,
          movedLineCount: items.length,
          movedPaid: movedPaid.toFixed(2),
        },
      });
    }

    await this.recalculateInvoiceTotals(target.id, tx);
    return target.id;
  }

  /**
   * Merge duplicate open invoices (PENDING or PARTIALLY_PAID) for one patient
   * into the oldest open bill. Newer invoices have their line items moved into
   * the target; emptied sources are deleted.
   */
  async consolidatePendingInvoicesForPatient(
    patientId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<ConsolidatePendingInvoicesForPatientResult> {
    const openStatuses = [
      InvoiceStatus.PENDING,
      InvoiceStatus.PARTIALLY_PAID,
    ] as const;
    const pendingInvoices = await tx.invoice.findMany({
      where: { patientId, status: { in: [...openStatuses] } },
      orderBy: { createdAt: 'asc' },
    });

    if (pendingInvoices.length <= 1) {
      return {
        targetInvoiceId: pendingInvoices[0]?.id ?? null,
        mergedCount: 0,
        deletedCount: 0,
        skippedSourceIds: [],
      };
    }

    const target = pendingInvoices[0];
    const sources = pendingInvoices.slice(1);
    let mergedCount = 0;
    let deletedCount = 0;
    const skippedSourceIds: string[] = [];

    for (const source of sources) {
      const { movableIds, unmovableIds } =
        await this.getMovableItemIdsForInvoice(source.id, tx);
      if (unmovableIds.length > 0) {
        this.logger.warn(
          `Skipping open invoice ${source.invoiceID} (${source.id}, ${source.status}) for patient ${patientId}: ${unmovableIds.length} unmovable line(s).`,
        );
        skippedSourceIds.push(source.id);
        continue;
      }

      if (movableIds.length > 0) {
        await this.repointInvoiceItemLinks(movableIds, target.id, tx);
      }
      await this.repointInvoiceLevelLinks(source.id, target.id, tx);
      await this.transferInvoiceMetadata(source, target.id, tx);
      await this.recalculateInvoiceTotals(target.id, tx);

      const remainingItems = await tx.invoiceItem.count({
        where: { invoiceId: source.id },
      });
      if (remainingItems > 0) {
        skippedSourceIds.push(source.id);
        continue;
      }

      await tx.invoice.delete({ where: { id: source.id } });
      deletedCount += 1;
      mergedCount += 1;
      await this.logInvoiceAudit(tx, {
        invoiceId: target.id,
        action: InvoiceAuditAction.ITEM_UPDATED,
        description: `Nightly consolidation merged invoice ${source.invoiceID} (${movableIds.length} line(s)) into this bill.`,
        metadata: {
          sourceInvoiceId: source.id,
          sourceInvoiceID: source.invoiceID,
          movedLineCount: movableIds.length,
        },
      });
    }

    return {
      targetInvoiceId: target.id,
      mergedCount,
      deletedCount,
      skippedSourceIds,
    };
  }

  /**
   * Batch entry point for nightly consolidation: one open (PENDING or
   * PARTIALLY_PAID) invoice per patient.
   */
  async consolidatePendingInvoices(): Promise<ConsolidatePendingInvoicesResult> {
    const pending = await this.prisma.invoice.findMany({
      where: {
        status: {
          in: [InvoiceStatus.PENDING, InvoiceStatus.PARTIALLY_PAID],
        },
      },
      select: { patientId: true },
    });
    const countByPatient = new Map<string, number>();
    for (const row of pending) {
      countByPatient.set(
        row.patientId,
        (countByPatient.get(row.patientId) ?? 0) + 1,
      );
    }
    const patientIds = [...countByPatient.entries()]
      .filter(([, count]) => count > 1)
      .map(([patientId]) => patientId);

    let patientsProcessed = 0;
    let invoicesMerged = 0;
    let invoicesDeleted = 0;
    let sourcesSkipped = 0;

    for (const patientId of patientIds) {
      try {
        const result = await this.prisma.$transaction((tx) =>
          this.consolidatePendingInvoicesForPatient(patientId, tx),
        );
        patientsProcessed += 1;
        invoicesMerged += result.mergedCount;
        invoicesDeleted += result.deletedCount;
        sourcesSkipped += result.skippedSourceIds.length;
      } catch (err) {
        this.logger.error(
          `Pending invoice consolidation failed for patient ${patientId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return {
      patientsProcessed,
      invoicesMerged,
      invoicesDeleted,
      sourcesSkipped,
    };
  }

  // ─── InvoiceItem CRUD ──────────────────────────────────────────────────────────

  /**
   * Add a service as a line item to an invoice.
   * Both invoice and service are validated to exist.
   * When `createdByStaffId` is set (e.g. authenticated user), it is stored on the line.
   */
  async addItem(
    invoiceId: string,
    dto: AddInvoiceItemDto,
    createdByStaffId?: string,
  ) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    this.assertInvoiceNotPaid(invoice.status);

    if (dto.serviceId) {
      const service = await this.prisma.service.findUnique({
        where: { id: dto.serviceId },
      });
      if (!service)
        throw new NotFoundException(`Service ${dto.serviceId} not found`);
    }
    if (dto.drugId) {
      const drug = await this.prisma.drug.findUnique({
        where: { id: dto.drugId },
      });
      if (!drug) throw new NotFoundException(`Drug ${dto.drugId} not found`);
    }
    if (dto.drugId && dto.consumableId) {
      throw new BadRequestException(
        'An invoice line cannot reference both a drug and a consumable.',
      );
    }
    const stockLineCount = [dto.drugId, dto.consumableId, dto.purchaseItemId].filter(
      Boolean,
    ).length;
    if (stockLineCount > 1) {
      throw new BadRequestException(
        'An invoice line cannot reference more than one of drug, consumable, or purchase item.',
      );
    }
    if (dto.consumableId) {
      if (!dto.storeLocationId) {
        throw new BadRequestException(
          'storeLocationId is required when adding a consumable invoice line.',
        );
      }
      const c = await this.prisma.consumable.findUnique({
        where: { id: dto.consumableId },
      });
      if (!c) {
        throw new NotFoundException(`Consumable "${dto.consumableId}" not found.`);
      }
      if (!c.isBillable) {
        throw new BadRequestException(
          'This consumable is not billable; record usage from nursing/procedures instead.',
        );
      }
    }
    if (dto.purchaseItemId) {
      if (!dto.purchasesLocationId) {
        throw new BadRequestException(
          'purchasesLocationId is required when adding a purchase item invoice line.',
        );
      }
      const purchaseItem = await this.prisma.purchaseItem.findFirst({
        where: { id: dto.purchaseItemId, deletedAt: null },
      });
      if (!purchaseItem) {
        throw new NotFoundException(
          `Purchase item "${dto.purchaseItemId}" not found.`,
        );
      }
    }

    const creator =
      await this.resolveOptionalInvoiceItemCreator(createdByStaffId);
    const performedById =
      createdByStaffId ?? invoice.createdById ?? invoice.staffId;

    const qty = dto.quantity ?? 1;

    let serviceUnitPrice: Prisma.Decimal | undefined;
    if (dto.serviceId && dto.unitPrice === undefined) {
      const resolved = await this.resolveServiceUnitPrice(
        invoice.patientId,
        dto.serviceId,
      );
      serviceUnitPrice = resolved.unitPrice;
    }

    if (dto.consumableId && dto.storeLocationId) {
      const item = await this.prisma.$transaction(async (tx) => {
        await this.consumableStock.assertStoreLocation(tx, dto.storeLocationId!);
        await this.consumableStock.assertEnoughStock(
          tx,
          dto.consumableId!,
          dto.storeLocationId!,
          qty,
        );

        const row = await tx.invoiceItem.create({
          data: {
            invoiceId,
            serviceId: dto.serviceId ?? null,
            drugId: null,
            consumableId: dto.consumableId!,
            storeLocationId: dto.storeLocationId!,
            quantity: qty,
            unitPrice: this.asDecimal(dto.unitPrice ?? 0),
            isRecurringDaily: dto.isRecurringDaily ?? false,
            ...creator,
          },
          include: {
            service: {
              select: { id: true, name: true, description: true, cost: true },
            },
            consumable: { select: { id: true, name: true } },
            invoice: { select: { id: true, status: true, patientId: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        });

        await this.consumableStock.applyFifoOut(tx, {
          consumableId: dto.consumableId!,
          storeLocationId: dto.storeLocationId!,
          quantity: qty,
          performedById,
          ctx: {
            kind: 'invoice',
            invoiceItemId: row.id,
            referenceId: row.id,
          },
        });

        await this.recalculateInvoiceTotals(invoiceId, tx);
        return row;
      });

      return item;
    }

    if (dto.purchaseItemId && dto.purchasesLocationId) {
      const purchaseItem = await this.prisma.purchaseItem.findFirstOrThrow({
        where: { id: dto.purchaseItemId, deletedAt: null },
      });
      const unitPrice =
        dto.unitPrice !== undefined
          ? this.asDecimal(dto.unitPrice)
          : purchaseItem.sellingPrice;

      const item = await this.prisma.$transaction(async (tx) => {
        await this.purchaseItemStock.assertPurchasesLocation(
          tx,
          dto.purchasesLocationId!,
        );
        await this.purchaseItemStock.assertEnoughStock(
          tx,
          dto.purchaseItemId!,
          dto.purchasesLocationId!,
          qty,
        );

        const row = await tx.invoiceItem.create({
          data: {
            invoiceId,
            serviceId: dto.serviceId ?? null,
            drugId: null,
            consumableId: null,
            purchaseItemId: dto.purchaseItemId!,
            purchasesLocationId: dto.purchasesLocationId!,
            quantity: qty,
            unitPrice,
            isRecurringDaily: dto.isRecurringDaily ?? false,
            ...creator,
          },
          include: {
            service: {
              select: { id: true, name: true, description: true, cost: true },
            },
            purchaseItem: {
              select: { id: true, itemName: true, sku: true, sellingPrice: true },
            },
            purchasesLocation: { select: { id: true, name: true } },
            invoice: { select: { id: true, status: true, patientId: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        });

        await this.purchaseItemStock.applyFifoOut(tx, {
          purchaseItemId: dto.purchaseItemId!,
          purchasesLocationId: dto.purchasesLocationId!,
          quantity: qty,
          performedById,
          invoiceItemId: row.id,
        });

        await this.recalculateInvoiceTotals(invoiceId, tx);
        return row;
      });

      return item;
    }

    const item = await this.prisma.invoiceItem.create({
      data: {
        invoiceId,
        serviceId: dto.serviceId,
        drugId: dto.drugId,
        quantity: qty,
        unitPrice:
          dto.unitPrice !== undefined
            ? this.asDecimal(dto.unitPrice)
            : (serviceUnitPrice ?? new Prisma.Decimal(0)),
        isRecurringDaily: dto.isRecurringDaily ?? false,
        ...creator,
      },
      include: {
        service: {
          select: { id: true, name: true, description: true, cost: true },
        },
        invoice: { select: { id: true, status: true, patientId: true } },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    });
    if (item.isRecurringDaily) {
      const startAt = dto.recurringSegmentStartAt
        ? new Date(dto.recurringSegmentStartAt)
        : new Date();
      if (Number.isNaN(startAt.getTime())) {
        throw new BadRequestException(
          'recurringSegmentStartAt must be a valid ISO 8601 date string',
        );
      }
      await this.prisma.invoiceItemUsageSegment.create({
        data: { invoiceItemId: item.id, startAt },
      });
    }

    await this.recalculateInvoiceTotals(invoiceId);
    return item;
  }

  /**
   * Update a line item's quantity or price snapshot.
   */
  async updateItem(
    invoiceId: string,
    itemId: string,
    dto: UpdateInvoiceItemDto,
  ) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    this.assertInvoiceNotPaid(invoice.status);

    const existing = await this.prisma.invoiceItem.findFirst({
      where: { id: itemId, invoiceId },
    });
    if (!existing) {
      throw new NotFoundException(
        `Invoice item ${itemId} not found on invoice ${invoiceId}`,
      );
    }

    const performedById = invoice.staffId;

    if (existing.consumableId && existing.storeLocationId) {
      const consumableId = existing.consumableId;
      const storeLocationId = existing.storeLocationId;
      const nextQty = dto.quantity ?? existing.quantity;
      const nextPrice =
        dto.unitPrice !== undefined
          ? this.asDecimal(dto.unitPrice)
          : existing.unitPrice;

      return this.prisma.$transaction(async (tx) => {
        await this.consumableStock.releaseFifoOutForInvoiceItem(
          tx,
          itemId,
          performedById,
        );

        const updated = await tx.invoiceItem.update({
          where: { id: itemId },
          data: {
            quantity: nextQty,
            unitPrice: nextPrice,
          },
          include: {
            service: { select: { id: true, name: true, cost: true } },
            consumable: { select: { id: true, name: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        });

        if (nextQty > 0) {
          await this.consumableStock.assertEnoughStock(
            tx,
            consumableId,
            storeLocationId,
            nextQty,
          );
          await this.consumableStock.applyFifoOut(tx, {
            consumableId,
            storeLocationId,
            quantity: nextQty,
            performedById,
            ctx: {
              kind: 'invoice',
              invoiceItemId: itemId,
              referenceId: itemId,
            },
          });
        }

        await this.recalculateInvoiceTotals(invoiceId, tx);
        return updated;
      });
    }

    if (existing.purchaseItemId && existing.purchasesLocationId) {
      const purchaseItemId = existing.purchaseItemId;
      const purchasesLocationId = existing.purchasesLocationId;
      const nextQty = dto.quantity ?? existing.quantity;
      const nextPrice =
        dto.unitPrice !== undefined
          ? this.asDecimal(dto.unitPrice)
          : existing.unitPrice;

      return this.prisma.$transaction(async (tx) => {
        await this.purchaseItemStock.releaseFifoOutForInvoiceItem(
          tx,
          itemId,
          performedById,
        );

        const updated = await tx.invoiceItem.update({
          where: { id: itemId },
          data: {
            quantity: nextQty,
            unitPrice: nextPrice,
          },
          include: {
            service: { select: { id: true, name: true, cost: true } },
            purchaseItem: { select: { id: true, itemName: true } },
            purchasesLocation: { select: { id: true, name: true } },
            createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
          },
        });

        if (nextQty > 0) {
          await this.purchaseItemStock.assertEnoughStock(
            tx,
            purchaseItemId,
            purchasesLocationId,
            nextQty,
          );
          await this.purchaseItemStock.applyFifoOut(tx, {
            purchaseItemId,
            purchasesLocationId,
            quantity: nextQty,
            performedById,
            invoiceItemId: itemId,
          });
        }

        await this.recalculateInvoiceTotals(invoiceId, tx);
        return updated;
      });
    }

    const updated = await this.prisma.invoiceItem.update({
      where: { id: itemId },
      data: {
        quantity: dto.quantity ?? existing.quantity,
        unitPrice:
          dto.unitPrice !== undefined
            ? this.asDecimal(dto.unitPrice)
            : existing.unitPrice,
      },
      include: {
        service: { select: { id: true, name: true, cost: true } },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    });
    await this.recalculateInvoiceTotals(invoiceId);
    return updated;
  }

  /**
   * Removes an encounter-billed service line when a lab or radiology request is
   * cancelled or deleted. No-op when `invoiceItemId` is empty or the line is already gone.
   * Blocked for paid invoices, settled lines, lines with payments, or allocations.
   */
  async removeBillableLineForEncounterRequest(
    invoiceItemId: string | null | undefined,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (!invoiceItemId) return;

    const item = await tx.invoiceItem.findUnique({
      where: { id: invoiceItemId },
      include: {
        invoice: { select: { id: true, status: true, staffId: true } },
        _count: { select: { allocations: true } },
      },
    });
    if (!item) return;

    this.assertInvoiceNotPaid(item.invoice.status);

    if (item.settled) {
      throw new BadRequestException(
        'This charge has already been settled and cannot be removed.',
      );
    }
    if (this.asDecimal(item.amountPaid).gt(0)) {
      throw new BadRequestException(
        'This charge has a payment applied and cannot be removed.',
      );
    }
    if (item._count.allocations > 0) {
      throw new BadRequestException(
        'This charge has payment allocations and cannot be removed.',
      );
    }

    if (item.consumableId) {
      const performedById = item.invoice.staffId;
      await this.consumableStock.releaseFifoOutForInvoiceItem(
        tx,
        invoiceItemId,
        performedById,
      );
    }

    if (item.purchaseItemId) {
      const performedById = item.invoice.staffId;
      await this.purchaseItemStock.releaseFifoOutForInvoiceItem(
        tx,
        invoiceItemId,
        performedById,
      );
    }

    await tx.invoiceItem.delete({ where: { id: invoiceItemId } });
    await this.recalculateInvoiceTotals(item.invoice.id, tx);
  }

  /**
   * Remove a line item from an invoice.
   */
  async removeItem(invoiceId: string, itemId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    this.assertInvoiceNotPaid(invoice.status);

    const existing = await this.prisma.invoiceItem.findFirst({
      where: { id: itemId, invoiceId },
    });
    if (!existing) {
      throw new NotFoundException(
        `Invoice item ${itemId} not found on invoice ${invoiceId}`,
      );
    }

    if (existing.consumableId) {
      const performedById = invoice.staffId;
      return this.prisma.$transaction(async (tx) => {
        await this.consumableStock.releaseFifoOutForInvoiceItem(
          tx,
          itemId,
          performedById,
        );
        const deleted = await tx.invoiceItem.delete({ where: { id: itemId } });
        await this.recalculateInvoiceTotals(invoiceId, tx);
        return deleted;
      });
    }

    if (existing.purchaseItemId) {
      const performedById = invoice.staffId;
      return this.prisma.$transaction(async (tx) => {
        await this.purchaseItemStock.releaseFifoOutForInvoiceItem(
          tx,
          itemId,
          performedById,
        );
        const deleted = await tx.invoiceItem.delete({ where: { id: itemId } });
        await this.recalculateInvoiceTotals(invoiceId, tx);
        return deleted;
      });
    }

    const deleted = await this.prisma.invoiceItem.delete({
      where: { id: itemId },
    });
    await this.recalculateInvoiceTotals(invoiceId);
    return deleted;
  }

  async pauseRecurringItem(invoiceId: string, itemId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    this.assertInvoiceNotPaid(invoice.status);

    const item = await this.prisma.invoiceItem.findFirst({
      where: { id: itemId, invoiceId },
    });
    if (!item) {
      throw new NotFoundException(
        `Invoice item ${itemId} not found on invoice ${invoiceId}`,
      );
    }
    if (!item.isRecurringDaily) {
      throw new BadRequestException('Only recurring daily items can be paused');
    }

    const openSegment = await this.prisma.invoiceItemUsageSegment.findFirst({
      where: { invoiceItemId: itemId, endAt: null },
      orderBy: { startAt: 'desc' },
    });
    if (!openSegment) {
      throw new BadRequestException('Recurring item is already paused');
    }

    await this.prisma.invoiceItemUsageSegment.update({
      where: { id: openSegment.id },
      data: { endAt: new Date() },
    });
    await this.recalculateInvoiceTotals(invoiceId);
    return { message: 'Recurring item paused' };
  }

  async resumeRecurringItem(invoiceId: string, itemId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    this.assertInvoiceNotPaid(invoice.status);

    const item = await this.prisma.invoiceItem.findFirst({
      where: { id: itemId, invoiceId },
    });
    if (!item) {
      throw new NotFoundException(
        `Invoice item ${itemId} not found on invoice ${invoiceId}`,
      );
    }
    if (!item.isRecurringDaily) {
      throw new BadRequestException(
        'Only recurring daily items can be resumed',
      );
    }

    const openSegment = await this.prisma.invoiceItemUsageSegment.findFirst({
      where: { invoiceItemId: itemId, endAt: null },
    });
    if (openSegment) {
      throw new BadRequestException('Recurring item is already active');
    }

    await this.prisma.invoiceItemUsageSegment.create({
      data: { invoiceItemId: itemId, startAt: new Date() },
    });
    await this.recalculateInvoiceTotals(invoiceId);
    return { message: 'Recurring item resumed' };
  }

  private async logInvoiceAudit(
    tx: Prisma.TransactionClient,
    params: {
      invoiceId: string;
      action: InvoiceAuditAction;
      description: string;
      performedById?: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    await tx.invoiceAuditLog.create({
      data: {
        invoiceId: params.invoiceId,
        action: params.action,
        description: params.description,
        performedById: params.performedById,
        metadata: params.metadata,
      },
    });
  }

  /**
   * Side effects when an invoice becomes fully PAID (cash, coverage, or mixed):
   * rebuild per-line payments after coverage and stamp consultation credit expiry.
   */
  async handleInvoiceFullyPaid(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.reconcileLinePaymentsWhenInvoiceFullyPaid(tx, invoiceId, now);
  }

  /**
   * When an invoice becomes fully PAID, keep real per-payment line links and
   * only allocate payments that have no line rows. Existing
   * `InvoiceItemPayment` rows are not deleted or rewritten.
   */
  private async reconcileLinePaymentsWhenInvoiceFullyPaid(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    now: Date,
  ) {
    const [items, coverageRows] = await Promise.all([
      tx.invoiceItem.findMany({
        where: { invoiceId },
        include: {
          usageSegments: { orderBy: { startAt: 'asc' } },
        },
        orderBy: { id: 'asc' },
      }),
      (tx as any).invoiceCoverage?.findMany
        ? tx.invoiceCoverage.findMany({
          where: { invoiceId, status: { not: 'REVERSED' } },
          select: { scope: true, amount: true, invoiceItemId: true },
        })
        : Promise.resolve([]),
    ]);

    const lineTotalById = new Map<string, Prisma.Decimal>();
    for (const it of items) {
      lineTotalById.set(it.id, invoiceLineTotal(it, now));
    }

    const lineCoveredById = this.computeLineCoverageFromRows(
      items,
      coverageRows.map((c) => ({
        scope: c.scope,
        amount: c.amount,
        invoiceItemId: c.invoiceItemId ?? null,
      })),
      now,
    );
    const lineRequiredById = new Map<string, Prisma.Decimal>();
    for (const it of items) {
      const gross = this.asDecimal(lineTotalById.get(it.id)!);
      const covered = this.asDecimal(lineCoveredById.get(it.id) ?? 0);
      const required = gross.sub(covered);
      lineRequiredById.set(
        it.id,
        required.isNeg() ? new Prisma.Decimal(0) : required,
      );
    }

    const payments = await tx.invoicePayment.findMany({
      where: { invoiceId },
      orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
      include: { itemAllocations: true },
    });

    const remaining = new Map<string, Prisma.Decimal>();
    for (const it of items) {
      remaining.set(it.id, this.asDecimal(lineRequiredById.get(it.id)!));
    }

    const epsilon = new Prisma.Decimal('0.009');
    const unallocated: Array<{ paymentId: string; amount: Prisma.Decimal }> = [];
    for (const p of payments) {
      const allocs = p.itemAllocations ?? [];
      if (allocs.length > 0) {
        let allocatedSum = new Prisma.Decimal(0);
        for (const alloc of allocs) {
          const take = this.asDecimal(alloc.amount);
          allocatedSum = allocatedSum.add(take);
          const rem = remaining.get(alloc.invoiceItemId);
          if (rem == null) continue;
          const next = rem.sub(take);
          remaining.set(
            alloc.invoiceItemId,
            next.isNeg() ? new Prisma.Decimal(0) : next,
          );
        }
        const gap = this.asDecimal(p.amount).sub(allocatedSum);
        if (gap.gt(epsilon)) {
          unallocated.push({ paymentId: p.id, amount: gap });
        }
        continue;
      }
      unallocated.push({
        paymentId: p.id,
        amount: this.asDecimal(p.amount),
      });
    }

    for (const gap of unallocated) {
      let payLeft = gap.amount;
      for (const it of items) {
        if (payLeft.lte(epsilon)) break;
        const rem = remaining.get(it.id)!;
        if (rem.lte(epsilon)) continue;
        const take = rem.lt(payLeft) ? rem : payLeft;
        if (take.lte(0)) continue;
        await tx.invoiceItemPayment.create({
          data: {
            invoiceItemId: it.id,
            invoicePaymentId: gap.paymentId,
            amount: take,
          },
        });
        remaining.set(it.id, rem.sub(take));
        payLeft = payLeft.sub(take);
      }
      if (payLeft.gt(epsilon)) {
        throw new BadRequestException(
          `Cannot reconcile line payments: payment ${gap.paymentId} has unallocated remainder ${payLeft.toFixed(2)}.`,
        );
      }
    }

    const allocRows = await tx.invoiceItemPayment.findMany({
      where: { invoiceItem: { invoiceId } },
      select: { invoiceItemId: true, amount: true },
    });
    const paidByLine = new Map<string, Prisma.Decimal>();
    for (const row of allocRows) {
      const prev = paidByLine.get(row.invoiceItemId) ?? new Prisma.Decimal(0);
      paidByLine.set(row.invoiceItemId, prev.add(this.asDecimal(row.amount)));
    }
    for (const it of items) {
      await tx.invoiceItem.update({
        where: { id: it.id },
        data: { amountPaid: paidByLine.get(it.id) ?? new Prisma.Decimal(0) },
      });
    }

    await this.stampConsultationCreditExpiry(tx, invoiceId, now);
  }

  /**
   * Record a payment inside an existing interactive transaction (invoice + wallet + payment + audit).
   */
  async recordPaymentWithTx(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    dto: RecordInvoicePaymentDto,
    createdByStaffId?: string,
  ) {
    await this.recalculateInvoiceTotals(invoiceId, tx);

    let bankId: string | undefined;
    if (dto.bankAccountNumber) {
      const bank = await tx.bank.findUnique({
        where: { accountNumber: dto.bankAccountNumber },
      });
      if (!bank) {
        throw new NotFoundException(
          `No bank found with account number "${dto.bankAccountNumber}".`,
        );
      }
      bankId = bank.id;
    }

    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new NotFoundException(`Invoice ${invoiceId} not found`);
    if (invoice.status === InvoiceStatus.DELETED) {
      throw new BadRequestException('Deleted invoices cannot accept payments');
    }

    const paymentAmount = this.asDecimal(dto.amount);
    if (paymentAmount.lte(0)) {
      throw new BadRequestException('Payment amount must be greater than zero');
    }

    const coveredAmount = await this.invoiceCoveredAmount(invoiceId, tx);
    const effectivePayable = this.asDecimal(invoice.totalAmount).sub(coveredAmount);
    const maxPayable = effectivePayable.sub(this.asDecimal(invoice.amountPaid));

    if (paymentAmount.gt(maxPayable)) {
      throw new BadRequestException(
        `Payment amount exceeds outstanding balance ${maxPayable.toFixed(2)}`,
      );
    }

    const method =
      dto.source === InvoicePaymentSource.WALLET
        ? InvoicePaymentMethod.WALLET
        : (dto.method ?? this.sourceToDefaultMethod(dto.source));

    let walletTransactionId: string | undefined;
    if (dto.source === InvoicePaymentSource.WALLET) {
      const wallet = await this.ensureWallet(invoice.patientId, tx);
      if (wallet.balance.lt(paymentAmount)) {
        throw new BadRequestException({
          message:
            'Insufficient wallet balance. Please fund wallet and try again.',
          walletBalance: wallet.balance.toFixed(2),
          amountRequired: paymentAmount.toFixed(2),
        });
      }

      const walletTxn = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: WalletTransactionType.DEBIT,
          amount: paymentAmount,
          reference: dto.reference ?? 'invoice_payment',
          invoiceId,
          ...(createdByStaffId ? { createdById: createdByStaffId } : {}),
        },
      });
      walletTransactionId = walletTxn.id;

      await tx.patientWallet.update({
        where: { id: wallet.id },
        data: { balance: wallet.balance.sub(paymentAmount) },
      });
    }

    const payment = await tx.invoicePayment.create({
      data: {
        invoiceId,
        amount: paymentAmount,
        source: dto.source,
        ...(method !== undefined ? { method } : {}),
        reference: dto.reference,
        notes: dto.notes,
        ...(createdByStaffId
          ? {
            receivedById: createdByStaffId,
            createdById: createdByStaffId,
          }
          : {}),
        ...(bankId ? { bankId } : {}),
        walletTransactionId,
      },
    });

    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        amountPaid: this.asDecimal(invoice.amountPaid).add(paymentAmount),
      },
    });
    const updated = await this.recalculateInvoiceTotals(invoiceId, tx);
    const now = new Date();
    if (updated.status === InvoiceStatus.PAID) {
      await this.handleInvoiceFullyPaid(tx, invoiceId, now);
    }
    await this.logInvoiceAudit(tx, {
      invoiceId,
      action: InvoiceAuditAction.PAYMENT_RECEIVED,
      description: `Payment of ₦${paymentAmount.toFixed(2)} recorded via ${dto.source}.`,
      performedById: createdByStaffId,
      metadata: {
        invoicePaymentId: payment.id,
        amount: paymentAmount.toFixed(2),
        source: dto.source,
        reference: dto.reference,
      } as Prisma.InputJsonValue,
    });

    return { payment, invoice: updated };
  }

  async recordPayment(
    invoiceId: string,
    dto: RecordInvoicePaymentDto,
    createdByStaffId?: string,
  ) {
    try {
      await this.recalculateInvoiceTotals(invoiceId);
      const result = await this.prisma.$transaction((tx) =>
        this.recordPaymentWithTx(tx, invoiceId, dto, createdByStaffId),
      );
      return result;
    } catch (error) {
      throw error;
    }
  }

  /** Record a payment and allocate it across invoice line items. */
  async allocatePaymentToInvoiceItems(
    invoiceId: string,
    dto: AllocateInvoiceItemPaymentDto,
  ) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: dto.staffId },
    });
    if (!staff) {
      throw new NotFoundException(`Staff "${dto.staffId}" not found.`);
    }

    let bankId: string | undefined;
    if (dto.bankAccountNumber) {
      const bank = await this.prisma.bank.findUnique({
        where: { accountNumber: dto.bankAccountNumber },
      });
      if (!bank) {
        throw new NotFoundException(
          `No bank found with account number "${dto.bankAccountNumber}".`,
        );
      }
      bankId = bank.id;
    }

    await this.recalculateInvoiceTotals(invoiceId);

    const result = await this.prisma.$transaction(async (tx) => {
      await this.recalculateInvoiceTotals(invoiceId, tx);
      const now = new Date();
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: {
          invoiceItems: {
            include: { usageSegments: { orderBy: { startAt: 'asc' } } },
          },
        },
      });
      if (!invoice) {
        throw new NotFoundException(`Invoice ${invoiceId} not found`);
      }
      if (invoice.status === InvoiceStatus.DELETED) {
        throw new BadRequestException('Deleted invoices cannot accept payments');
      }

      const paymentAmount = this.asDecimal(dto.amount);
      if (paymentAmount.lte(0)) {
        throw new BadRequestException(
          'Payment amount must be greater than zero',
        );
      }

      const merged = new Map<string, Prisma.Decimal>();
      for (const a of dto.allocations) {
        const add = this.asDecimal(a.amount);
        if (add.lte(0)) {
          throw new BadRequestException(
            'Each allocation amount must be greater than zero',
          );
        }
        const cur = merged.get(a.invoiceItemId) ?? new Prisma.Decimal(0);
        merged.set(a.invoiceItemId, cur.add(add));
      }

      let allocSum = new Prisma.Decimal(0);
      for (const v of merged.values()) {
        allocSum = allocSum.add(v);
      }
      if (allocSum.comparedTo(paymentAmount) !== 0) {
        throw new BadRequestException(
          `Sum of allocations (${allocSum.toFixed(2)}) must equal payment amount (${paymentAmount.toFixed(2)})`,
        );
      }

      const itemsById = new Map(invoice.invoiceItems.map((it) => [it.id, it]));
      const coveredAmount = await this.invoiceCoveredAmount(invoiceId, tx);
      const coverageRows = (tx as any).invoiceCoverage?.findMany
        ? await tx.invoiceCoverage.findMany({
          where: { invoiceId, status: { not: 'REVERSED' } },
          select: { scope: true, amount: true, invoiceItemId: true },
        })
        : [];
      const lineCoveredById = this.computeLineCoverageFromRows(
        invoice.invoiceItems,
        coverageRows.map((c) => ({
          scope: c.scope,
          amount: c.amount,
          invoiceItemId: c.invoiceItemId ?? null,
        })),
        now,
      );
      for (const [itemId, allocAmt] of merged) {
        const item = itemsById.get(itemId);
        if (!item) {
          throw new BadRequestException(
            `Invoice item "${itemId}" is not on invoice ${invoiceId}`,
          );
        }
        const lineTotal = invoiceLineTotal(item, now);
        const lineCovered = this.asDecimal(lineCoveredById.get(itemId) ?? 0);
        const lineEffectiveDue = lineTotal.sub(lineCovered);
        const itemPaid = this.asDecimal(item.amountPaid);
        if (itemPaid.add(allocAmt).gt(lineEffectiveDue)) {
          throw new BadRequestException(
            `Allocation for item "${itemId}" would exceed line due (max ${lineEffectiveDue.toFixed(2)}, already paid ${itemPaid.toFixed(2)})`,
          );
        }
      }

      const effectivePayable = this.asDecimal(invoice.totalAmount).sub(coveredAmount);
      const invoiceOutstanding = effectivePayable.sub(invoice.amountPaid);
      if (paymentAmount.gt(invoiceOutstanding)) {
        throw new BadRequestException(
          `Payment amount exceeds outstanding invoice balance ${invoiceOutstanding.toFixed(2)}`,
        );
      }

      let walletTransactionId: string | undefined;
      if (dto.method === InvoicePaymentMethod.WALLET) {
        const wallet = await this.ensureWallet(invoice.patientId, tx);
        if (wallet.balance.lt(paymentAmount)) {
          throw new BadRequestException({
            message:
              'Insufficient wallet balance. Please fund wallet and try again.',
            walletBalance: wallet.balance.toFixed(2),
            amountRequired: paymentAmount.toFixed(2),
          });
        }

        const walletTxn = await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: WalletTransactionType.DEBIT,
            amount: paymentAmount,
            reference: dto.reference ?? 'invoice_payment_allocation',
            invoiceId,
            createdById: dto.staffId,
          },
        });
        walletTransactionId = walletTxn.id;

        await tx.patientWallet.update({
          where: { id: wallet.id },
          data: { balance: wallet.balance.sub(paymentAmount) },
        });
      }

      const invoicePaymentRow = await tx.invoicePayment.create({
        data: {
          invoiceId,
          amount: paymentAmount,
          source: this.paymentMethodToInvoiceSource(dto.method),
          method: dto.method,
          reference: dto.reference,
          notes: dto.notes,
          receivedById: dto.staffId,
          createdById: dto.staffId,
          ...(bankId ? { bankId } : {}),
          ...(walletTransactionId ? { walletTransactionId } : {}),
        },
        include: {
          receivedBy: {
            select: { id: true, firstName: true, lastName: true },
          },
          bank: {
            select: { id: true, name: true, accountNumber: true },
          },
        },
      });

      const allocationRows: Awaited<
        ReturnType<typeof tx.invoiceItemPayment.create>
      >[] = [];
      for (const [itemId, allocAmt] of merged) {
        const row = await tx.invoiceItemPayment.create({
          data: {
            invoiceItemId: itemId,
            invoicePaymentId: invoicePaymentRow.id,
            amount: allocAmt,
          },
        });
        await tx.invoiceItem.update({
          where: { id: itemId },
          data: { amountPaid: { increment: allocAmt } },
        });
        allocationRows.push(row);
      }

      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          amountPaid: this.asDecimal(invoice.amountPaid).add(paymentAmount),
        },
      });

      const updatedInvoice = await this.recalculateInvoiceTotals(invoiceId, tx);
      await this.logInvoiceAudit(tx, {
        invoiceId,
        action: InvoiceAuditAction.PAYMENT_RECEIVED,
        description: `Invoice item allocation: ₦${paymentAmount.toFixed(2)} across ${merged.size} line(s).`,
        performedById: dto.staffId,
        metadata: {
          invoicePaymentId: invoicePaymentRow.id,
          allocationIds: allocationRows.map((r) => r.id),
        } as Prisma.InputJsonValue,
      });

      return {
        invoicePayment: invoicePaymentRow,
        allocations: allocationRows,
        invoice: updatedInvoice,
      };
    });

    return result;
  }

  async listPayments(invoiceId: string) {
    await this.findOne(invoiceId);
    const payments = await this.prisma.invoicePayment.findMany({
      where: { invoiceId },
      orderBy: { createdAt: 'desc' },
      include: {
        walletTransaction: true,
        receivedBy: { select: { id: true, firstName: true, lastName: true } },
        bank: { select: { id: true, name: true, accountNumber: true } },
        createdBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    return payments;
  }

  /**
   * Void an invoice payment: reverse line allocations, invoice amountPaid,
   * wallet debit (if any), delete the payment row, then recalculate invoice totals.
   */
  async voidInvoicePayment(
    paymentId: string,
    performedByStaffId?: string,
    reason?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const payment = await tx.invoicePayment.findUnique({
        where: { id: paymentId },
        include: {
          itemAllocations: true,
          invoice: {
            select: { id: true, amountPaid: true, patientId: true },
          },
          walletTransaction: {
            include: { wallet: true },
          },
        },
      });

      if (!payment) {
        throw new NotFoundException(`Invoice payment "${paymentId}" not found`);
      }

      const amount = this.asDecimal(payment.amount);
      const invoiceId = payment.invoice.id;
      const currentInvoicePaid = this.asDecimal(payment.invoice.amountPaid);

      if (currentInvoicePaid.lt(amount)) {
        throw new BadRequestException(
          'Invoice paid amount is inconsistent with this payment; void aborted',
        );
      }

      if (
        payment.source === InvoicePaymentSource.WALLET &&
        !payment.walletTransactionId
      ) {
        throw new BadRequestException(
          'Wallet payment is missing a wallet transaction; void aborted',
        );
      }

      for (const alloc of payment.itemAllocations) {
        const allocAmt = this.asDecimal(alloc.amount);
        await tx.invoiceItem.update({
          where: { id: alloc.invoiceItemId },
          data: { amountPaid: { decrement: allocAmt } },
        });
      }

      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          amountPaid: currentInvoicePaid.sub(amount),
        },
      });

      if (payment.walletTransactionId) {
        const wt = payment.walletTransaction;
        if (!wt) {
          throw new BadRequestException(
            'Wallet transaction row is missing; cannot void payment safely',
          );
        }
        const wallet = wt.wallet;
        if (!wallet) {
          throw new BadRequestException(
            'Wallet transaction has no wallet; cannot void payment safely',
          );
        }
        const wtAmount = this.asDecimal(wt.amount);
        if (wtAmount.comparedTo(amount) !== 0) {
          throw new BadRequestException(
            'Wallet transaction amount does not match payment; void aborted',
          );
        }
        if (wt.type !== WalletTransactionType.DEBIT) {
          throw new BadRequestException(
            'Expected a debit wallet transaction for this payment; void aborted',
          );
        }

        await tx.patientWallet.update({
          where: { id: wallet.id },
          data: { balance: { increment: amount } },
        });
        await tx.walletTransaction.delete({ where: { id: wt.id } });
      }

      await tx.invoicePayment.delete({ where: { id: paymentId } });

      const updatedInvoice = await this.recalculateInvoiceTotals(invoiceId, tx);

      await this.logInvoiceAudit(tx, {
        invoiceId,
        action: InvoiceAuditAction.PAYMENT_VOIDED,
        description:
          reason?.trim() ||
          `Payment of ₦${amount.toFixed(2)} voided (invoice payment ${paymentId}).`,
        performedById: performedByStaffId,
        metadata: {
          invoicePaymentId: paymentId,
          amount: amount.toFixed(2),
          source: payment.source,
          reason: reason ?? null,
        } as Prisma.InputJsonValue,
      });

      return { invoice: updatedInvoice };
    });
  }

  async listAllPayments(query: ListInvoicePaymentsQueryDto) {
    const {
      skip = 0,
      take = 20,
      fromDate,
      toDate,
      source,
      paymentMethod,
      processedById,
      q,
      patientId,
      invoiceStatus,
    } = query;
    const needle = q?.trim();
    const hasExplicitDates = Boolean(
      (fromDate && String(fromDate).trim()) ||
        (toDate && String(toDate).trim()),
    );
    // Patient account history: skip default today-range when dates omitted.
    const paidAtFilter =
      patientId && !hasExplicitDates
        ? undefined
        : (() => {
            const { from, to } = parseDateRange(fromDate, toDate);
            return { paidAt: { gte: from, lte: to } as const };
          })();

    const deletedOnly =
      invoiceStatus?.trim().toUpperCase() === InvoiceStatus.DELETED;
    const where: Prisma.InvoicePaymentWhereInput = {
      ...paidAtFilter,
      ...(source ? { source } : {}),
      ...(paymentMethod ? { method: paymentMethod } : {}),
      ...(processedById ? { receivedById: processedById } : {}),
      invoice: {
        ...(patientId ? { patientId } : {}),
        status: deletedOnly
          ? InvoiceStatus.DELETED
          : { not: InvoiceStatus.DELETED },
      },
      ...(needle ? { OR: this.buildPaymentListSearchOr(needle) } : {}),
    };

    const [payments, total, grouped] = await Promise.all([
      this.prisma.invoicePayment.findMany({
        where,
        skip: Number(skip),
        take: Number(take),
        orderBy: { createdAt: 'desc' },
        include: {
          invoice: {
            select: {
              id: true,
              invoiceID: true,
              patientId: true,
              status: true,
              deletedAt: true,
              deletedBy: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  staffId: true,
                },
              },
              patient: {
                select: patientNameFieldsSelect,
              },
              invoiceItems: {
                select: {
                  id: true,
                  customDescription: true,
                  quantity: true,
                  unitPrice: true,
                  amountPaid: true,
                  service: { select: { id: true, name: true } },
                  drug: {
                    select: { id: true, genericName: true, brandName: true },
                  },
                  purchaseItem: { select: { id: true, itemName: true } },
                  purchasesLocation: { select: { id: true, name: true } },
                  createdBy: {
                    select: InvoiceService.invoiceItemCreatedBySelect,
                  },
                },
              },
            },
          },
          receivedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              staffId: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              staffId: true,
            },
          },
          bank: { select: { id: true, name: true, accountNumber: true } },
          walletTransaction: true,
          itemAllocations: {
            select: {
              id: true,
              amount: true,
              invoiceItem: {
                select: {
                  id: true,
                  quantity: true,
                  unitPrice: true,
                  customDescription: true,
                  service: { select: { id: true, name: true } },
                  drug: {
                    select: { id: true, genericName: true, brandName: true },
                  },
                  consumable: { select: { id: true, name: true } },
                  purchaseItem: { select: { id: true, itemName: true } },
                },
              },
            },
          },
        },
      }),
      this.prisma.invoicePayment.count({ where }),
      this.prisma.invoicePayment.groupBy({
        by: ['receivedById'],
        where,
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);

    const staffIds = grouped
      .map((g) => g.receivedById)
      .filter((id): id is string => Boolean(id));

    const staffRows = staffIds.length
      ? await this.prisma.staff.findMany({
        where: { id: { in: staffIds } },
        select: { id: true, staffId: true, firstName: true, lastName: true },
      })
      : [];
    const staffById = new Map(staffRows.map((s) => [s.id, s]));

    const staffSummary = grouped.map((g) => ({
      receivedById: g.receivedById,
      staff: g.receivedById ? (staffById.get(g.receivedById) ?? null) : null,
      paymentCount: g._count._all,
      totalAmount: g._sum.amount ?? new Prisma.Decimal(0),
    }));
    return {
      payments,
      total,
      skip,
      take,
      staffSummary,
    };
  }

  async listWalletDeposits(query: ListWalletDepositsQueryDto) {
    const skip = Number(query.skip ?? 0);
    const take = Number(query.take ?? 20);
    const { from, to } = parseDateRange(query.fromDate, query.toDate);
    const needle = query.q?.trim();

    const where: Prisma.WalletTransactionWhereInput = {
      type: WalletTransactionType.CREDIT,
      createdAt: { gte: from, lte: to },
      NOT: [
        { reference: { startsWith: 'refund_item_' } },
        { reference: { startsWith: 'invoice_soft_delete_' } },
      ],
      ...(needle
        ? {
            OR: [
              { reference: { contains: needle, mode: 'insensitive' } },
              {
                wallet: {
                  patient: {
                    OR: [
                      { firstName: { contains: needle, mode: 'insensitive' } },
                      { otherName: { contains: needle, mode: 'insensitive' } },
                      { surname: { contains: needle, mode: 'insensitive' } },
                      { searchName: { contains: needle, mode: 'insensitive' } },
                      { patientId: { contains: needle, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [rows, total, allMatching] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          createdBy: { select: staffBriefSelect },
          wallet: {
            select: {
              id: true,
              patientId: true,
              balance: true,
              patient: { select: patientNameFieldsSelect },
            },
          },
        },
      }),
      this.prisma.walletTransaction.count({ where }),
      this.prisma.walletTransaction.findMany({
        where,
        select: { id: true, walletId: true, amount: true },
      }),
    ]);

    const walletIds = [
      ...new Set(allMatching.map((row) => row.walletId)),
    ];
    const history = walletIds.length
      ? await this.prisma.walletTransaction.findMany({
          where: { walletId: { in: walletIds } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            invoice: { select: { id: true, invoiceID: true, status: true } },
          },
        })
      : [];

    const historyByWallet = new Map<string, typeof history>();
    for (const txn of history) {
      const list = historyByWallet.get(txn.walletId) ?? [];
      list.push(txn);
      historyByWallet.set(txn.walletId, list);
    }

    const allocationByTxnId = new Map<
      string,
      ReturnType<typeof allocateWalletDepositsFifo>
    >();
    for (const [walletId, txns] of historyByWallet) {
      allocationByTxnId.set(
        walletId,
        allocateWalletDepositsFifo(
          txns.map((txn) => ({
            id: txn.id,
            type: txn.type,
            amount: Number(txn.amount),
            createdAt: txn.createdAt,
            reference: txn.reference,
            invoiceId: txn.invoiceId,
            invoiceNumber: txn.invoice?.invoiceID ?? null,
          })),
        ),
      );
    }

    const allocationFor = (walletId: string, txnId: string) =>
      allocationByTxnId.get(walletId)?.get(txnId) ?? {
        usedAmount: 0,
        remainingAmount: 0,
        status: 'UNUSED' as const,
        usages: [],
      };

    let collected = 0;
    let used = 0;
    let remaining = 0;
    for (const row of allMatching) {
      const allocation = allocationFor(row.walletId, row.id);
      collected += Number(row.amount);
      used += allocation.usedAmount;
      remaining += allocation.remainingAmount;
    }

    return {
      deposits: rows.map((row) => {
        const allocation = allocationFor(row.walletId, row.id);
        const patient = row.wallet.patient;
        const nameFields = toPatientNameWithLegacyKey(patient, 'patientName');
        return {
          id: row.id,
          amount: Number(row.amount),
          reference: row.reference,
          createdAt: row.createdAt,
          walletId: row.walletId,
          patientUuid: row.wallet.patientId,
          patientId: patient.patientId,
          patientName: nameFields.displayName,
          collectedBy: row.createdBy,
          walletBalance: Number(row.wallet.balance),
          usedAmount: allocation.usedAmount,
          remainingAmount: allocation.remainingAmount,
          status: allocation.status,
          usages: allocation.usages,
        };
      }),
      total,
      skip,
      take,
      summary: {
        collected: Number(collected.toFixed(2)),
        used: Number(used.toFixed(2)),
        remaining: Number(remaining.toFixed(2)),
        count: total,
      },
    };
  }

  /**
   * Invoices that include at least one line item whose linked Service belongs to
   * one of the given ServiceCategory names. Only matching line items are returned.
   */
  async listInvoicesByServiceCategories(query: ListInvoicesByCategoryQueryDto) {
    const {
      skip = 0,
      take = 20,
      fromDate,
      toDate,
      category,
      status,
      search,
      transactionId,
      invoiceId,
      invoiceID,
      patientName,
    } = query;
    const normalized = [
      ...new Set(category.map((c) => c.trim()).filter((c) => c.length > 0)),
    ];
    if (!normalized.length) {
      throw new BadRequestException('At least one category is required');
    }

    const dateClause =
      fromDate || toDate
        ? (() => {
          const { from, to } = parseDateRange(fromDate, toDate);
          return { updatedAt: { gte: from, lte: to } as const };
        })()
        : {};

    const labCategorySet = new Set(
      LAB_BILLING_CATEGORIES.map((c) => c.toLowerCase()),
    );
    const labCategories = normalized.filter((c) =>
      labCategorySet.has(c.toLowerCase()),
    );
    const nonLabCategories = normalized.filter(
      (c) => !labCategorySet.has(c.toLowerCase()),
    );

    const itemMatchWhere: Prisma.InvoiceItemWhereInput = {
      serviceId: { not: null },
      service: { categoryId: { not: null } },
      OR: [
        ...(labCategories.length
          ? [
            {
              service: {
                category: {
                  name: { in: labCategories, mode: 'insensitive' as const },
                },
              },
              labOrder: null,
            },
          ]
          : []),
        ...(nonLabCategories.length
          ? [
            {
              service: {
                category: {
                  name: { in: nonLabCategories, mode: 'insensitive' as const },
                },
              },
            },
          ]
          : []),
      ],
    };

    const andExtra: Prisma.InvoiceWhereInput[] = [];
    const humanInvoice = invoiceId?.trim() || invoiceID?.trim();
    if (humanInvoice) {
      const or: Prisma.InvoiceWhereInput[] = [
        { invoiceID: { contains: humanInvoice, mode: 'insensitive' } },
      ];
      if (this.isUuid(humanInvoice)) {
        or.push({ id: humanInvoice });
      }
      andExtra.push({ OR: or });
    }
    if (transactionId?.trim()) {
      andExtra.push({
        payments: {
          some: {
            reference: {
              contains: transactionId.trim(),
              mode: 'insensitive',
            },
          },
        },
      });
    }
    if (patientName?.trim()) {
      andExtra.push({
        patient: buildPatientNameSearchWhere(patientName.trim()),
      });
    }
    if (search?.trim()) {
      andExtra.push({ OR: this.buildBroadInvoiceSearchOr(search.trim()) });
    }

    const where: Prisma.InvoiceWhereInput = {
      ...dateClause,
      status:
        status && status !== InvoiceStatus.DELETED
          ? status
          : { not: InvoiceStatus.DELETED },
      invoiceItems: { some: itemMatchWhere },
      ...(andExtra.length ? { AND: andExtra } : {}),
    };

    const safeSkip = Math.max(0, Math.floor(Number(skip) || 0));
    const safeTake = Math.min(
      20,
      Math.max(1, Math.floor(Number(take) || 20)),
    );

    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip: safeSkip,
        take: safeTake,
        orderBy: { createdAt: 'desc' },
        include: {
          patient: {
            select: {
              ...patientNameFieldsSelect,
              phoneNumber: true,
              ward: true,
            },
          },
          invoiceItems: {
            where: itemMatchWhere,
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  category: { select: { id: true, name: true } },
                },
              },
              createdBy: {
                select: {
                  ...InvoiceService.invoiceItemCreatedBySelect,
                  accountType: true,
                },
              },
              labRequest: { select: { priority: true } },
              radiologyOrderItem: { select: { priority: true } },
            },
          },
        },
      }),
      this.prisma.invoice.count({ where }),
    ]);

    const rows = invoices.map((inv) => {
      const p = inv.patient;
      const nameFields = toPatientNameWithLegacyKey(p, 'patientName');
      return {
        ...nameFields,
        phone: p.phoneNumber ?? null,
        age: this.patientAgeYears(p.dob),
        dob: p.dob?.toISOString() ?? null,
        urgency: this.highestUrgency(
          inv.invoiceItems.map(
            (it) => it.labRequest?.priority ?? it.radiologyOrderItem?.priority,
          ),
        ),
        ward: p.ward?.name ?? null,
        gender: p.gender ?? null,
        date: inv.updatedAt.toISOString(),
        invoice: {
          id: inv.id,
          invoiceID: inv.invoiceID,
          invoiceId: inv.invoiceID,
          status: inv.status,
          patientId: inv.patientId,
          patient: {
            id: p.id,
            patientId: p.patientId ?? null,
            title: nameFields.title,
            firstName: nameFields.firstName,
            otherName: nameFields.otherName,
            surname: nameFields.surname,
            avatarUrl: nameFields.avatarUrl,
          },
          invoiceItems: inv.invoiceItems.map((it) => {
            const cb = it.createdBy;
            const requestingDoctor =
              cb?.accountType === 'PHYSICIAN'
                ? [cb.firstName, cb.lastName]
                  .filter(Boolean)
                  .join(' ')
                  .trim() || null
                : null;
            return {
              id: it.id,
              serviceId: it.serviceId,
              service: it.service
                ? {
                  id: it.service.id,
                  name: it.service.name,
                  category: it.service.category
                    ? {
                      id: it.service.category.id,
                      name: it.service.category.name,
                    }
                    : null,
                }
                : null,
              quantity: it.quantity,
              unitPrice: it.unitPrice.toFixed(2),
              amountPaid: it.amountPaid.toFixed(2),
              customDescription: it.customDescription,
              requestingDoctor,
              priority: this.displayUrgency(
                it.labRequest?.priority ?? it.radiologyOrderItem?.priority,
              ),
              createdBy: cb
                ? {
                  id: cb.id,
                  firstName: cb.firstName,
                  lastName: cb.lastName,
                }
                : null,
            };
          }),
        },
      };
    });

    return {
      total,
      skip: safeSkip,
      take: safeTake,
      hasMore: rows.length === safeTake && safeSkip + rows.length < total,
      categories: normalized,
      rows,
    };
  }

  /**
   * Invoices for patients who have no hospital `patientId` yet (null or empty string).
   */
  async listInvoicesForUnregisteredPatients(query: DateRangeSkipTakeDto) {
    const { skip = 0, take = 20, fromDate, toDate } = query;

    const dateClause =
      fromDate || toDate
        ? (() => {
          const { from, to } = parseDateRange(fromDate, toDate);
          return { updatedAt: { gte: from, lte: to } as const };
        })()
        : {};

    const where: Prisma.InvoiceWhereInput = {
      ...dateClause,
      patient: {
        OR: [{ patientId: null }, { patientId: '' }],
      },
    };

    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip: Number(skip),
        take: Number(take),
        orderBy: { updatedAt: 'desc' },
        include: {
          patient: {
            select: {
              ...patientNameFieldsSelect,
              phoneNumber: true,
            },
          },
          invoiceItems: {
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  category: { select: { id: true, name: true } },
                },
              },
              drug: {
                select: { id: true, genericName: true, brandName: true },
              },
              createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
            },
          },
        },
      }),
      this.prisma.invoice.count({ where }),
    ]);

    const rows = invoices.map((inv) => {
      const p = inv.patient;
      const nameFields = toPatientNameWithLegacyKey(p, 'patientName');
      return {
        patientId: p.id,
        ...nameFields,
        invoiceId: inv.invoiceID,
        phone: p.phoneNumber ?? null,
        age: this.patientAgeYears(p.dob),
        date: inv.updatedAt.toISOString(),
        services: inv.invoiceItems.map((it) => {
          const drugLabel = it.drug?.genericName ?? it.drug?.brandName ?? null;
          return {
            invoiceItemId: it.id,
            name: it.service?.name ?? drugLabel ?? it.customDescription ?? null,
            category: it.service?.category?.name ?? null,
            quantity: it.quantity,
            unitPrice: it.unitPrice.toFixed(2),
            amountPaid: it.amountPaid.toFixed(2),
            createdBy: it.createdBy
              ? {
                id: it.createdBy.id,
                firstName: it.createdBy.firstName,
                lastName: it.createdBy.lastName,
              }
              : null,
          };
        }),
      };
    });
    return {
      total,
      skip: Number(skip),
      take: Number(take),
      rows,
    };
  }

  async listInsuranceClaims(invoiceId: string) {
    await this.findOne(invoiceId);
    return this.prisma.insuranceClaim.findMany({
      where: { invoiceId },
      orderBy: { updatedAt: 'desc' },
      include: {
        createdBy: { select: { id: true, firstName: true, lastName: true } },
        updatedBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });
  }

  async createInsuranceClaim(
    invoiceId: string,
    dto: CreateInvoiceInsuranceClaimDto,
    authStaffId?: string,
  ) {
    await this.findOne(invoiceId);
    const staffId = dto.staffId ?? authStaffId;

    if (staffId) {
      const staff = await this.prisma.staff.findUnique({
        where: { id: staffId },
      });
      if (!staff) throw new NotFoundException(`Staff "${staffId}" not found.`);
    }

    return this.prisma.insuranceClaim.create({
      data: {
        invoiceId,
        provider: dto.provider,
        policyNumber: dto.policyNumber,
        coveredAmount: this.asDecimal(dto.coveredAmount),
        notes: dto.notes,
        ...(staffId ? { createdById: staffId, updatedById: staffId } : {}),
      },
    });
  }

  async updateInsuranceClaim(
    invoiceId: string,
    claimId: string,
    dto: UpdateInvoiceInsuranceClaimDto,
    authStaffId?: string,
  ) {
    await this.findOne(invoiceId);
    const claim = await this.prisma.insuranceClaim.findFirst({
      where: { id: claimId, invoiceId },
    });
    if (!claim) {
      throw new NotFoundException(
        `Insurance claim "${claimId}" not found on invoice "${invoiceId}".`,
      );
    }

    const auditStaffId = authStaffId;
    if (auditStaffId) {
      const staff = await this.prisma.staff.findUnique({
        where: { id: auditStaffId },
      });
      if (!staff) {
        throw new NotFoundException(`Staff "${auditStaffId}" not found.`);
      }
    }

    return this.prisma.insuranceClaim.update({
      where: { id: claim.id },
      data: {
        ...(dto.provider !== undefined ? { provider: dto.provider } : {}),
        ...(dto.policyNumber !== undefined
          ? { policyNumber: dto.policyNumber }
          : {}),
        ...(dto.coveredAmount !== undefined
          ? { coveredAmount: this.asDecimal(dto.coveredAmount) }
          : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
        ...(auditStaffId ? { updatedById: auditStaffId } : {}),
      },
    });
  }

  async getWallet(patientId: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
    });
    if (!patient) throw new NotFoundException(`Patient ${patientId} not found`);
    return this.ensureWallet(patientId);
  }

  async depositToWallet(
    patientId: string,
    dto: WalletDepositDto,
    createdByStaffId?: string,
  ) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
    });
    if (!patient) throw new NotFoundException(`Patient ${patientId} not found`);

    return this.prisma.$transaction(async (tx) => {
      const wallet = await this.ensureWallet(patientId, tx);
      const amount = this.asDecimal(dto.amount);

      const transaction = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: WalletTransactionType.CREDIT,
          amount,
          reference: dto.reference ?? 'deposit',
          ...(createdByStaffId ? { createdById: createdByStaffId } : {}),
        },
      });

      const updatedWallet = await tx.patientWallet.update({
        where: { id: wallet.id },
        data: { balance: wallet.balance.add(amount) },
      });

      return { wallet: updatedWallet, transaction };
    });
  }

  async adjustWallet(
    patientId: string,
    dto: WalletAdjustDto,
    createdByStaffId?: string,
  ) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
    });
    if (!patient) throw new NotFoundException(`Patient ${patientId} not found`);

    const reference = dto.reference?.trim();
    if (!reference) {
      throw new BadRequestException('A reason / reference is required for wallet adjustments');
    }

    return this.prisma.$transaction(async (tx) => {
      const wallet = await this.ensureWallet(patientId, tx);
      const amount = this.asDecimal(dto.amount);
      const isDebit = dto.type === WalletTransactionType.DEBIT;

      if (isDebit && wallet.balance.lt(amount)) {
        throw new BadRequestException(
          `Insufficient wallet balance (₦${wallet.balance.toFixed(2)}) for debit of ₦${amount.toFixed(2)}`,
        );
      }

      const transaction = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: dto.type,
          amount,
          reference,
          ...(createdByStaffId ? { createdById: createdByStaffId } : {}),
        },
      });

      const updatedWallet = await tx.patientWallet.update({
        where: { id: wallet.id },
        data: {
          balance: isDebit
            ? wallet.balance.sub(amount)
            : wallet.balance.add(amount),
        },
      });

      return { wallet: updatedWallet, transaction };
    });
  }

  async getWalletTransactions(patientId: string) {
    const wallet = await this.getWallet(patientId);
    return this.prisma.walletTransaction.findMany({
      where: { walletId: wallet.id },
      orderBy: { createdAt: 'desc' },
      include: {
        invoice: { select: { id: true, status: true } },
        createdBy: { select: staffBriefSelect },
      },
    });
  }

  // ─── Auto-invoice from requests (lab, imaging, radiology, procedure, medication) ─

  /**
   * Find an invoice by encounter ID (used for medication: same encounter = same invoice).
   */
  async findByEncounterId(encounterId: string) {
    return this.prisma.invoice.findFirst({
      where: { encounterId },
      orderBy: { updatedAt: 'desc' },
      include: {
        patient: {
          select: patientNameFieldsSelect,
        },
        invoiceItems: {
          include: {
            service: { select: { id: true, name: true, cost: true } },
            drug: { select: { id: true, genericName: true } },
          },
        },
      },
    });
  }

  /**
   * Get an open invoice for the encounter, or the patient's single open invoice, or create.
   * Open = PENDING or PARTIALLY_PAID. PAID encounter invoices are not reused.
   */
  async ensureInvoiceForEncounter(
    params: {
      encounterId: string;
      patientId: string;
      staffId: string;
    },
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    const encounterInclude = {
      patient: {
        select: patientNameFieldsSelect,
      },
      invoiceItems: {
        include: {
          createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
        },
      },
    } satisfies Prisma.InvoiceInclude;

    const forEncounterOpen = await tx.invoice.findFirst({
      where: {
        encounterId: params.encounterId,
        status: {
          in: [InvoiceStatus.PENDING, InvoiceStatus.PARTIALLY_PAID],
        },
      },
      orderBy: { updatedAt: 'desc' },
      include: encounterInclude,
    });
    if (forEncounterOpen) return forEncounterOpen;

    const patientOpen = await this.findOpenInvoiceForPatient(
      params.patientId,
      tx,
    );
    if (patientOpen) {
      return tx.invoice.update({
        where: { id: patientOpen.id },
        data: {
          encounterId: params.encounterId,
          staffId: params.staffId,
        },
        include: encounterInclude,
      });
    }

    return tx.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId: params.patientId,
        encounterId: params.encounterId,
        status: InvoiceStatus.PENDING,
        createdById: params.staffId,
        staffId: params.staffId,
      },
      include: encounterInclude,
    });
  }

  /**
   * Antenatal package-covered service line (0 cost). Invoice is marked PAID so
   * outpatient lab/radiology workflows can proceed without counter payment.
   */
  async createAntenatalPackageServiceItem(params: {
    patientId: string;
    encounterId: string;
    staffId: string;
    serviceId: string;
    clinicalPackageItemId: string;
    quantity?: number;
  }) {
    const packageItem = await this.prisma.clinicalServicePackageItem.findUnique({
      where: { id: params.clinicalPackageItemId },
      include: {
        package: { select: { isActive: true, isDefaultAntenatal: true } },
      },
    });
    if (!packageItem?.package.isActive || !packageItem.package.isDefaultAntenatal) {
      throw new BadRequestException('Invalid antenatal package item.');
    }
    if (packageItem.serviceId !== params.serviceId) {
      throw new BadRequestException(
        'Service does not match the antenatal package item.',
      );
    }
    const service = await this.prisma.service.findUnique({
      where: { id: params.serviceId },
    });
    if (!service) {
      throw new NotFoundException(`Service ${params.serviceId} not found`);
    }
    const quantity = params.quantity ?? 1;
    const lineCreator = await this.resolveOptionalInvoiceItemCreator(
      params.staffId,
    );

    const include = {
      patient: {
        select: patientNameFieldsSelect,
      },
      invoiceItems: {
        include: {
          service: { select: { id: true, name: true, cost: true } },
          createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
        },
      },
    } satisfies Prisma.InvoiceInclude;

    const invoice = await this.prisma.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId: params.patientId,
        encounterId: params.encounterId,
        status: InvoiceStatus.PAID,
        createdById: params.staffId,
        staffId: params.staffId,
        invoiceItems: {
          create: {
            serviceId: params.serviceId,
            quantity,
            unitPrice: 0,
            amountPaid: 0,
            clinicalPackageItemId: params.clinicalPackageItemId,
            ...lineCreator,
          },
        },
      },
      include,
    });
    const invoiceItemId = invoice.invoiceItems[0]?.id;
    if (!invoiceItemId) {
      throw new BadRequestException('Invoice was created without a line item.');
    }
    return { invoice, invoiceItemId };
  }

  async createAntenatalPackageDrugItem(params: {
    patientId: string;
    encounterId: string;
    staffId: string;
    drugId: string;
    clinicalPackageItemId: string;
    quantity?: number;
  }) {
    const packageItem = await this.prisma.clinicalServicePackageItem.findUnique({
      where: { id: params.clinicalPackageItemId },
      include: {
        package: { select: { isActive: true, isDefaultAntenatal: true } },
      },
    });
    if (!packageItem?.package.isActive || !packageItem.package.isDefaultAntenatal) {
      throw new BadRequestException('Invalid antenatal package item.');
    }
    if (packageItem.drugId !== params.drugId) {
      throw new BadRequestException(
        'Drug does not match the antenatal package item.',
      );
    }
    const quantity = params.quantity ?? 1;
    const lineCreator = await this.resolveOptionalInvoiceItemCreator(
      params.staffId,
    );
    const invoice = await this.prisma.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId: params.patientId,
        encounterId: params.encounterId,
        status: InvoiceStatus.PAID,
        createdById: params.staffId,
        staffId: params.staffId,
        invoiceItems: {
          create: {
            drugId: params.drugId,
            quantity,
            unitPrice: 0,
            amountPaid: 0,
            clinicalPackageItemId: params.clinicalPackageItemId,
            ...lineCreator,
          },
        },
      },
      include: {
        invoiceItems: true,
      },
    });
    const invoiceItemId = invoice.invoiceItems[0]?.id;
    if (!invoiceItemId) {
      throw new BadRequestException('Invoice was created without a line item.');
    }
    return { invoice, invoiceItemId };
  }

  /**
   * Create an invoice with one service line, or append the line to the patient's
   * existing PENDING / PARTIALLY_PAID invoice when present.
   * Returns the invoice (with items) and the id of the line created for this call.
   */
  async createWithServiceItem(params: {
    patientId: string;
    encounterId: string;
    staffId: string;
    serviceId?: string;
    drugId?: string;
    quantity?: number;
  }) {
    if (!params.serviceId) {
      throw new BadRequestException('serviceId is required');
    }
    const service = await this.prisma.service.findUnique({
      where: { id: params.serviceId },
    });
    if (!service) {
      throw new NotFoundException(`Service ${params.serviceId} not found`);
    }
    const { unitPrice } = await this.resolveServiceUnitPrice(
      params.patientId,
      params.serviceId,
    );
    const quantity = params.quantity ?? 1;

    const include = {
      patient: {
        select: patientNameFieldsSelect,
      },
      invoiceItems: {
        include: {
          service: { select: { id: true, name: true, cost: true } },
          createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
        },
      },
    } satisfies Prisma.InvoiceInclude;

    const open = await this.findOpenInvoiceForPatient(params.patientId);
    if (open) {
      await this.prisma.invoice.update({
        where: { id: open.id },
        data: {
          encounterId: params.encounterId,
          staffId: params.staffId,
        },
      });
      const addedItem = await this.addItem(
        open.id,
        {
          serviceId: params.serviceId,
          drugId: params.drugId,
          quantity,
          unitPrice: unitPrice.toNumber(),
        },
        params.staffId,
      );
      const invoice = await this.prisma.invoice.findUniqueOrThrow({
        where: { id: open.id },
        include,
      });
      return { invoice, invoiceItemId: addedItem.id };
    }

    const lineCreator = await this.resolveOptionalInvoiceItemCreator(
      params.staffId,
    );
    const invoice = await this.prisma.invoice.create({
      data: {
        invoiceID: generateInvoiceHumanId(),
        patientId: params.patientId,
        encounterId: params.encounterId,
        status: InvoiceStatus.PENDING,
        createdById: params.staffId,
        staffId: params.staffId,
        invoiceItems: {
          create: {
            serviceId: params.serviceId,
            quantity,
            unitPrice,
            ...lineCreator,
          },
        },
      },
      include,
    });
    const invoiceItemId = invoice.invoiceItems[0]?.id;
    if (!invoiceItemId) {
      throw new BadRequestException('Invoice was created without a line item.');
    }
    return { invoice, invoiceItemId };
  }

  /**
   * Resolve drug cost multiplier from the patient's ward (drugPricePercentage is a
   * multiplier, not a percentage — e.g. 2 × cost 1200 → 2400). HMO outpatients
   * (no active admission) use the inpatient ward multiplier (ward named "Inpatient Ward" or "IP").
   */
  private static inpatientDrugPricingWardWhere(): Prisma.WardWhereInput {
    return {
      OR: [
        { name: { equals: 'Inpatient Ward', mode: 'insensitive' } },
        { name: { equals: 'IP', mode: 'insensitive' } },
      ],
    };
  }

  private async resolveDrugPriceMultiplierForInvoice(
    invoiceId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<Prisma.Decimal> {
    const invoiceWithPatient = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        patientId: true,
        patient: {
          select: {
            hmoId: true,
            wardId: true,
          },
        },
      },
    });

    const patient = invoiceWithPatient?.patient;
    const defaultMultiplier = new Prisma.Decimal(1);
    if (!patient) return defaultMultiplier;

    const ward = patient.wardId
      ? await tx.ward.findUnique({
          where: { id: patient.wardId },
          select: { drugPricePercentage: true },
        })
      : null;

    let multiplier = ward?.drugPricePercentage
      ? this.asDecimal(ward.drugPricePercentage)
      : defaultMultiplier;

    if (patient.hmoId && invoiceWithPatient?.patientId) {
      const activeAdmissions = await tx.admission.count({
        where: {
          patientId: invoiceWithPatient.patientId,
          status: AdmissionStatus.ACTIVE,
        },
      });
      if (activeAdmissions === 0) {
        const inpatientWard = await tx.ward.findFirst({
          where: InvoiceService.inpatientDrugPricingWardWhere(),
          select: { drugPricePercentage: true },
        });
        if (!inpatientWard?.drugPricePercentage) {
          throw new BadRequestException(
            'Inpatient ward (Inpatient Ward or IP) is not configured with a drug price multiplier; cannot price HMO outpatient drugs.',
          );
        }
        multiplier = this.asDecimal(inpatientWard.drugPricePercentage);
      }
    }

    return multiplier;
  }

  /**
   * Resolve the unit price for a service line from the patient's HMO tariff or standard catalog cost.
   */
  async resolveServiceUnitPrice(
    patientId: string,
    serviceId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<{ unitPrice: Prisma.Decimal; source: 'hmo' | 'standard' }> {
    const service = await tx.service.findUnique({
      where: { id: serviceId },
      select: { id: true, cost: true },
    });
    if (!service) {
      throw new NotFoundException(`Service ${serviceId} not found`);
    }

    const patient = await tx.patient.findUnique({
      where: { id: patientId },
      select: { hmoId: true },
    });
    if (!patient) {
      throw new NotFoundException(`Patient ${patientId} not found`);
    }

    const standardCost = this.asDecimal(service.cost);

    if (patient.hmoId) {
      const hmoPrice = await tx.hmoServicePrice.findUnique({
        where: {
          hmoId_serviceId: { hmoId: patient.hmoId, serviceId },
        },
        select: { fullCost: true },
      });
      if (hmoPrice) {
        return { unitPrice: this.asDecimal(hmoPrice.fullCost), source: 'hmo' };
      }
    }

    return { unitPrice: standardCost, source: 'standard' };
  }

  private resolveDrugUnitPrice(
    drug: DrugWithLatestCost,
    multiplier: Prisma.Decimal,
  ): Prisma.Decimal {
    return computeDrugUnitPrice(drug, multiplier);
  }

  private assertDrugInvoiceLineMutable(item: {
    settled: boolean;
    amountPaid: Prisma.Decimal;
    _count: { allocations: number };
  }): void {
    if (item.settled) {
      throw new BadRequestException(
        'This charge has already been settled and cannot be modified.',
      );
    }
    if (this.asDecimal(item.amountPaid).gt(0)) {
      throw new BadRequestException(
        'This charge has a payment applied and cannot be modified.',
      );
    }
    if (item._count.allocations > 0) {
      throw new BadRequestException(
        'This charge has payment allocations and cannot be modified.',
      );
    }
  }

  /**
   * Update a linked drug invoice line when the medication order changes.
   */
  async syncDrugInvoiceLine(
    invoiceItemId: string,
    changes: { drugId?: string; billingQuantity?: number },
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    if (changes.drugId === undefined && changes.billingQuantity === undefined) {
      return null;
    }

    const existing = await tx.invoiceItem.findUnique({
      where: { id: invoiceItemId },
      include: {
        invoice: { select: { id: true, status: true } },
        _count: { select: { allocations: true } },
      },
    });
    if (!existing) {
      throw new NotFoundException(`Invoice item ${invoiceItemId} not found`);
    }
    if (!existing.drugId) {
      throw new BadRequestException(
        'Invoice item is not a drug line and cannot be synced.',
      );
    }

    this.assertInvoiceNotPaid(existing.invoice.status);
    this.assertDrugInvoiceLineMutable(existing);

    const nextDrugId = changes.drugId ?? existing.drugId;
    const nextQuantity = changes.billingQuantity ?? existing.quantity;

    let unitPrice = existing.unitPrice;
    if (changes.drugId !== undefined && changes.drugId !== existing.drugId) {
      const drug = await loadDrugWithLatestCost(tx, changes.drugId);
      const multiplier = await this.resolveDrugPriceMultiplierForInvoice(
        existing.invoice.id,
        tx,
      );
      unitPrice = this.resolveDrugUnitPrice(drug, multiplier);
    }

    const updated = await tx.invoiceItem.update({
      where: { id: invoiceItemId },
      data: {
        drugId: nextDrugId,
        quantity: nextQuantity,
        unitPrice,
      },
      include: {
        drug: { select: { id: true, genericName: true } },
        invoice: { select: { id: true, status: true, patientId: true } },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    });
    await this.recalculateInvoiceTotals(existing.invoice.id, tx);
    return updated;
  }

  /**
   * Add a drug as a line item to an invoice. Uses cost price with ward-based multiplier.
   */
  async addDrugItem(
    params: {
      invoiceId: string;
      drugId: string;
      quantity?: number;
      createdByStaffId?: string;
      preloadedDrug?: DrugWithLatestCost;
    },
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    const invoice = await tx.invoice.findUnique({
      where: { id: params.invoiceId },
    });
    if (!invoice) {
      throw new NotFoundException(`Invoice ${params.invoiceId} not found`);
    }
    this.assertInvoiceNotPaid(invoice.status);

    const drug =
      params.preloadedDrug ??
      (await loadDrugWithLatestCost(tx, params.drugId));
    if (params.preloadedDrug && params.preloadedDrug.id !== params.drugId) {
      throw new BadRequestException(
        'preloadedDrug id does not match params.drugId.',
      );
    }

    const multiplier = await this.resolveDrugPriceMultiplierForInvoice(
      params.invoiceId,
      tx,
    );
    const unitPrice = this.resolveDrugUnitPrice(drug, multiplier);
    const quantity = params.quantity ?? 1;
    const creator = await this.resolveOptionalInvoiceItemCreator(
      params.createdByStaffId,
      tx,
    );
    const item = await tx.invoiceItem.create({
      data: {
        invoiceId: params.invoiceId,
        drugId: params.drugId,
        quantity,
        unitPrice,
        ...creator,
      },
      include: {
        drug: { select: { id: true, genericName: true } },
        invoice: { select: { id: true, status: true, patientId: true } },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
      },
    });
    await this.recalculateInvoiceTotals(params.invoiceId, tx);
    return item;
  }

  /**
   * Ensure encounter invoice, add a drug line, and mark it settled/dispensed.
   * Used when inpatient MAR deducts stock from a ward dispensary (bill on administration).
   */
  async billSettledDrugDispenseLine(
    params: {
      encounterId: string;
      patientId: string;
      drugId: string;
      quantity: number;
      staffId: string;
      dispensaryLocationId: string;
    },
    tx: Prisma.TransactionClient = this.prisma,
  ) {
    const invoice = await this.ensureInvoiceForEncounter(
      {
        encounterId: params.encounterId,
        patientId: params.patientId,
        staffId: params.staffId,
      },
      tx,
    );

    const item = await this.addDrugItem(
      {
        invoiceId: invoice.id,
        drugId: params.drugId,
        quantity: params.quantity,
        createdByStaffId: params.staffId,
      },
      tx,
    );

    const dispensedAt = new Date();
    return tx.invoiceItem.update({
      where: { id: item.id },
      data: {
        settled: true,
        dispensedById: params.staffId,
        dispensaryLocationId: params.dispensaryLocationId,
        dispensedAt,
      },
      include: {
        drug: { select: { id: true, genericName: true } },
        invoice: {
          select: {
            id: true,
            invoiceID: true,
            status: true,
            totalAmount: true,
            amountPaid: true,
          },
        },
        createdBy: { select: InvoiceService.invoiceItemCreatedBySelect },
        dispensedBy: { select: InvoiceService.invoiceItemCreatedBySelect },
        dispensaryLocation: {
          select: { id: true, name: true, locationType: true },
        },
      },
    });
  }
}



