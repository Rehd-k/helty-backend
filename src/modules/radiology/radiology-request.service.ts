import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InvoiceStatus, Prisma, RadiologyRequestStatus, AdmissionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvoiceService } from '../invoice/invoice.service';
import { invoiceLinkException } from '../../common/exceptions/invoice-link.exception';
import { CreateRadiologyRequestDto } from './dto/create-radiology-request.dto';
import { UpdateRadiologyRequestDto } from './dto/update-radiology-request.dto';
import { UpdateRadiologyOrderItemDto } from './dto/update-radiology-order-item.dto';
import { ListRadiologyRequestsQueryDto } from './dto/list-radiology-requests-query.dto';
import { parseDateRange } from '../../common/utils/date-range';
import { getPatientAdmissionContext } from '../../common/utils/patient-admission-context.util';
import { patientNameFieldsSelect } from '../../common/utils/patient-display-name.util';
import {
  resolveOrderingDoctorId,
} from '../encounter/encounter-inpatient-edit.util';
import { syncRadiologyOrderStatusAfterItemChange } from './radiology-order-status.util';
import { PregnancyClinicalContextService } from '../obstetrics/pregnancy-clinical-context.service';
import { ClinicalPackageService } from '../clinical-package/clinical-package.service';

const RADIOLOGY_ORDER_ITEM_DETAIL_INCLUDE = {
  schedule: {
    include: {
      radiographer: {
        select: { id: true, firstName: true, lastName: true },
      },
      machine: true,
    },
  },
  procedure: {
    include: {
      performedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
      machine: true,
    },
  },
  images: true,
  report: {
    include: {
      signedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  },
  invoiceItem: {
    select: {
      id: true,
      invoiceId: true,
      serviceId: true,
      service: { select: { id: true, name: true } },
    },
  },
} as const;

@Injectable()
export class RadiologyRequestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoiceService: InvoiceService,
    private readonly pregnancyClinicalContext: PregnancyClinicalContextService,
    private readonly clinicalPackageService: ClinicalPackageService,
  ) {}

  async create(dto: CreateRadiologyRequestDto, actingStaffId: string) {
    let encounterId = dto.encounterId;
    let pregnancyId = dto.pregnancyId;
    if (dto.pregnancyId) {
      const ctx = await this.pregnancyClinicalContext.resolve(dto.pregnancyId, {
        patientId: dto.patientId,
      });
      encounterId = encounterId ?? ctx.encounterId;
      pregnancyId = ctx.pregnancyId;
    }

    const patient = await this.prisma.patient.findUnique({
      where: { id: dto.patientId },
    });
    if (!patient) {
      throw new NotFoundException(`Patient "${dto.patientId}" not found.`);
    }
    let encounterForDoctor: {
      admissionId: string | null;
      admission?: { status: AdmissionStatus } | null;
    } | null = null;
    if (encounterId) {
      const encounter = await this.prisma.encounter.findUnique({
        where: { id: encounterId },
        select: {
          patientId: true,
          admissionId: true,
          admission: { select: { status: true } },
        },
      });
      if (!encounter) {
        throw new NotFoundException(`Encounter "${encounterId}" not found.`);
      }
      if (encounter.patientId !== dto.patientId) {
        throw new BadRequestException(
          'Encounter does not belong to the given patient.',
        );
      }
      encounterForDoctor = encounter;
    }
    const requestedById = encounterForDoctor
      ? resolveOrderingDoctorId(
          encounterForDoctor,
          actingStaffId,
          dto.requestedById,
        )
      : dto.requestedById;
    const doctor = await this.prisma.staff.findUnique({
      where: { id: requestedById },
    });
    if (!doctor) {
      throw new NotFoundException(`Staff "${requestedById}" not found.`);
    }
    if (dto.departmentId) {
      const dept = await this.prisma.department.findUnique({
        where: { id: dto.departmentId },
      });
      if (!dept) {
        throw new NotFoundException(
          `Department "${dto.departmentId}" not found.`,
        );
      }
    }

    const orderInclude = {
      patient: {
        select: patientNameFieldsSelect,
      },
      encounter: { select: { id: true, encounterType: true, status: true } },
      ward: { select: { id: true, name: true } },
      requestedBy: {
        select: { id: true, firstName: true, lastName: true, staffId: true },
      },
      department: { select: { id: true, name: true } },
      items: {
        include: {
          invoiceItem: {
            select: {
              id: true,
              invoiceId: true,
              serviceId: true,
            },
          },
          schedule: true,
          procedure: true,
          report: true,
        },
      },
    } as const;

    type PreparedItem = {
      item: CreateRadiologyRequestDto['items'][number] & {
        invoiceId?: string;
        invoiceItemId?: string;
      };
      encounterBilled: boolean;
    };

    const prepared: PreparedItem[] = [];
    for (const item of dto.items) {
      let resolved: PreparedItem['item'] = { ...item };
      let encounterBilled = false;

      if (
        encounterId &&
        item.serviceId &&
        !item.invoiceId &&
        !item.invoiceItemId
      ) {
        encounterBilled = true;
        await this.invoiceService.assertServiceCategoryForEncounterBilling(
          item.serviceId,
          'radiology',
        );
        const packageItem =
          item.useAntenatalPackage !== false
            ? await this.clinicalPackageService.resolveAntenatalPackageItemForService(
                dto.patientId,
                item.serviceId,
              )
            : null;
        const billing =
          packageItem != null
            ? await this.invoiceService.createAntenatalPackageServiceItem({
                patientId: dto.patientId,
                encounterId,
                staffId: requestedById,
                serviceId: item.serviceId,
                clinicalPackageItemId: packageItem.packageItemId,
              })
            : await this.invoiceService.createWithServiceItem({
                patientId: dto.patientId,
                encounterId,
                staffId: requestedById,
                serviceId: item.serviceId,
              });
        const { invoice, invoiceItemId } = billing;
        resolved = {
          ...resolved,
          invoiceId: invoice.id,
          invoiceItemId,
        };
      } else {
        const hasAll = !!(
          item.invoiceId &&
          item.invoiceItemId &&
          item.serviceId
        );
        const hasAny = !!(
          item.invoiceId ||
          item.invoiceItemId ||
          item.serviceId
        );
        if (hasAny && !hasAll) {
          throw invoiceLinkException(
            'INVALID_INVOICE_LINK_PAYLOAD',
            'invoiceId, invoiceItemId, and serviceId must all be provided together.',
          );
        }
      }

      prepared.push({ item: resolved, encounterBilled });
    }

    const admissionCtx = await getPatientAdmissionContext(
      this.prisma,
      dto.patientId,
    );

    return this.prisma.$transaction(async (tx) => {
      for (const { item, encounterBilled } of prepared) {
        if (
          item.invoiceId &&
          item.invoiceItemId &&
          item.serviceId &&
          !encounterBilled
        ) {
          await this.invoiceService.assertPaidInvoiceItemConsumable(tx, {
            invoiceId: item.invoiceId,
            invoiceItemId: item.invoiceItemId,
            serviceId: item.serviceId,
            patientId: dto.patientId,
            mode: 'radiology',
          });
        }
      }
      return tx.radiologyOrder.create({
        data: {
          patientId: dto.patientId,
          encounterId: encounterId ?? undefined,
          pregnancyId: pregnancyId ?? undefined,
          requestedById,
          departmentId: dto.departmentId ?? undefined,
          admissionId: admissionCtx.admissionId,
          wardId: admissionCtx.wardId,
          items: {
            create: prepared.map(({ item }) => ({
              clinicalNotes: item.clinicalNotes ?? null,
              reasonForInvestigation: item.reasonForInvestigation ?? null,
              priority: item.priority ?? 'ROUTINE',
              scanType: item.scanType,
              bodyPart: item.bodyPart ?? null,
              contrast: item.contrast ?? false,
              invoiceItemId: item.invoiceItemId ?? undefined,
            })),
          },
        },
        include: orderInclude,
      });
    });
  }

  async findAll(query: ListRadiologyRequestsQueryDto) {
    const {
      skip = 0,
      take = 20,
      encounterId,
      patientId,
      status,
      fromDate,
      toDate,
      search,
    } = query;
    const { from, to } = parseDateRange(fromDate, toDate);

    const where: Prisma.RadiologyOrderWhereInput = {
      NOT: {
        items: {
          some: { invoiceItem: { invoice: { status: InvoiceStatus.DELETED } } },
        },
      },
    };
    if (status) {
      where.items = { some: { status } };
    }
    if (patientId) where.patientId = patientId;
    if (encounterId) where.encounterId = encounterId;
    if (fromDate && toDate) where.createdAt = { gte: from, lte: to };
    const needleText = search?.trim();
    if (needleText) {
      const needle = { contains: needleText, mode: 'insensitive' as const };
      where.patient = {
        OR: [
          { patientId: needle },
          { firstName: needle },
          { otherName: needle },
          { surname: needle },
        ],
      };
    }

    const [requests, total] = await Promise.all([
      this.prisma.radiologyOrder.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          patient: {
            select: patientNameFieldsSelect,
          },
          ward: { select: { id: true, name: true } },
          requestedBy: {
            select: { id: true, firstName: true, lastName: true },
          },
          items: {
            include: {
              schedule: true,
              report: { select: { id: true, signedAt: true } },
            },
          },
        },
      }),
      this.prisma.radiologyOrder.count({ where }),
    ]);

    return { requests, total, skip, take };
  }

  async findOne(id: string) {
    const request = await this.prisma.radiologyOrder.findUnique({
      where: { id },
      include: {
        patient: true,
        encounter: {
          select: {
            id: true,
            encounterType: true,
            status: true,
            startTime: true,
          },
        },
        requestedBy: {
          select: { id: true, firstName: true, lastName: true, staffId: true },
        },
        department: { select: { id: true, name: true } },
        items: {
          include: {
            schedule: {
              include: {
                radiographer: {
                  select: { id: true, firstName: true, lastName: true },
                },
                machine: true,
              },
            },
            procedure: {
              include: {
                performedBy: {
                  select: { id: true, firstName: true, lastName: true },
                },
                machine: true,
              },
            },
            images: true,
            report: {
              include: {
                signedBy: {
                  select: { id: true, firstName: true, lastName: true },
                },
              },
            },
          },
        },
      },
    });
    if (!request) {
      throw new NotFoundException(`Radiology order "${id}" not found.`);
    }
    return request;
  }

  async update(id: string, dto: UpdateRadiologyRequestDto) {
    const order = await this.prisma.radiologyOrder.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            procedure: { select: { id: true } },
            report: { select: { id: true } },
          },
        },
      },
    });
    if (!order) {
      throw new NotFoundException(`Radiology order "${id}" not found.`);
    }

    const reportDoctorName =
      dto.reportDoctorName === undefined
        ? undefined
        : dto.reportDoctorName.trim() || null;

    if (dto.status === RadiologyRequestStatus.CANCELLED) {
      if (order.status === RadiologyRequestStatus.CANCELLED) {
        if (reportDoctorName === undefined) return this.findOne(id);
        return this.prisma.radiologyOrder.update({
          where: { id },
          data: { reportDoctorName },
          include: {
            patient: { select: patientNameFieldsSelect },
            requestedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
            items: true,
          },
        });
      }
      for (const item of order.items) {
        this.assertRadiologyOrderItemCancellable(item);
      }
      return this.prisma.$transaction(async (tx) => {
        for (const item of order.items) {
          await this.invoiceService.removeBillableLineForEncounterRequest(
            item.invoiceItemId,
            tx,
          );
        }
        await tx.radiologyOrderItem.updateMany({
          where: { orderId: id },
          data: { status: RadiologyRequestStatus.CANCELLED },
        });
        return tx.radiologyOrder.update({
          where: { id },
          data: {
            status: RadiologyRequestStatus.CANCELLED,
            ...(reportDoctorName !== undefined && { reportDoctorName }),
          },
          include: {
            patient: { select: patientNameFieldsSelect },
            requestedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
            items: true,
          },
        });
      });
    }

    return this.prisma.radiologyOrder.update({
      where: { id },
      data: {
        ...(dto.status !== undefined && { status: dto.status }),
        ...(reportDoctorName !== undefined && { reportDoctorName }),
      },
      include: {
        patient: { select: patientNameFieldsSelect },
        requestedBy: { select: { id: true, firstName: true, lastName: true } },
        items: true,
      },
    });
  }

  async findItemById(itemId: string) {
    const item = await this.prisma.radiologyOrderItem.findUnique({
      where: { id: itemId },
      include: RADIOLOGY_ORDER_ITEM_DETAIL_INCLUDE,
    });
    if (!item) {
      throw new NotFoundException(
        `Radiology order item "${itemId}" not found.`,
      );
    }
    return item;
  }

  async updateItemById(itemId: string, dto: UpdateRadiologyOrderItemDto) {
    const item = await this.prisma.radiologyOrderItem.findUnique({
      where: { id: itemId },
      select: { orderId: true },
    });
    if (!item) {
      throw new NotFoundException(
        `Radiology order item "${itemId}" not found.`,
      );
    }
    await this.applyItemUpdate(item.orderId, itemId, dto);
    return this.findItemById(itemId);
  }

  async removeItemById(itemId: string) {
    const item = await this.prisma.radiologyOrderItem.findUnique({
      where: { id: itemId },
      select: { orderId: true },
    });
    if (!item) {
      throw new NotFoundException(
        `Radiology order item "${itemId}" not found.`,
      );
    }
    return this.removeItem(item.orderId, itemId);
  }

  async updateItem(
    orderId: string,
    itemId: string,
    dto: UpdateRadiologyOrderItemDto,
  ) {
    await this.applyItemUpdate(orderId, itemId, dto);
    return this.findOne(orderId);
  }

  private async applyItemUpdate(
    orderId: string,
    itemId: string,
    dto: UpdateRadiologyOrderItemDto,
  ) {
    const item = await this.prisma.radiologyOrderItem.findFirst({
      where: { id: itemId, orderId },
      include: {
        procedure: { select: { id: true } },
        report: { select: { id: true } },
        order: { select: { id: true, status: true } },
      },
    });
    if (!item) {
      throw new NotFoundException(
        `Radiology order item "${itemId}" not found on order "${orderId}".`,
      );
    }

    if (dto.status === RadiologyRequestStatus.CANCELLED) {
      if (item.status === RadiologyRequestStatus.CANCELLED) {
        return;
      }
      this.assertRadiologyOrderItemCancellable(item);
      await this.prisma.$transaction(async (tx) => {
        await this.invoiceService.removeBillableLineForEncounterRequest(
          item.invoiceItemId,
          tx,
        );
        await tx.radiologyOrderItem.update({
          where: { id: itemId },
          data: { status: RadiologyRequestStatus.CANCELLED },
        });
        await syncRadiologyOrderStatusAfterItemChange(tx, orderId);
      });
      return;
    }

    const hasClinicalUpdates =
      dto.clinicalNotes !== undefined ||
      dto.reasonForInvestigation !== undefined ||
      dto.priority !== undefined ||
      dto.scanType !== undefined ||
      dto.bodyPart !== undefined ||
      dto.contrast !== undefined;

    if (hasClinicalUpdates) {
      if (item.procedure || item.report) {
        throw new BadRequestException(
          'Cannot update clinical details after the study has been performed or reported.',
        );
      }
    }

    const updateData: Prisma.RadiologyOrderItemUpdateInput = {};
    if (dto.status !== undefined) updateData.status = dto.status;
    if (dto.clinicalNotes !== undefined) {
      updateData.clinicalNotes = dto.clinicalNotes;
    }
    if (dto.reasonForInvestigation !== undefined) {
      updateData.reasonForInvestigation = dto.reasonForInvestigation;
    }
    if (dto.priority !== undefined) updateData.priority = dto.priority;
    if (dto.scanType !== undefined) updateData.scanType = dto.scanType;
    if (dto.bodyPart !== undefined) updateData.bodyPart = dto.bodyPart;
    if (dto.contrast !== undefined) updateData.contrast = dto.contrast;

    if (Object.keys(updateData).length === 0) {
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.radiologyOrderItem.update({
        where: { id: itemId },
        data: updateData,
      });
      if (dto.status !== undefined) {
        await syncRadiologyOrderStatusAfterItemChange(tx, orderId);
      }
    });
  }

  async remove(id: string) {
    const order = await this.prisma.radiologyOrder.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            procedure: { select: { id: true } },
            report: { select: { id: true } },
          },
        },
      },
    });
    if (!order) {
      throw new NotFoundException(`Radiology order "${id}" not found.`);
    }
    for (const item of order.items) {
      this.assertRadiologyOrderItemCancellable(item);
    }

    await this.prisma.$transaction(async (tx) => {
      for (const item of order.items) {
        await this.invoiceService.removeBillableLineForEncounterRequest(
          item.invoiceItemId,
          tx,
        );
      }
      await tx.radiologyOrder.delete({ where: { id } });
    });
    return { message: 'Radiology order removed successfully.' };
  }

  async removeItem(orderId: string, itemId: string) {
    const item = await this.prisma.radiologyOrderItem.findFirst({
      where: { id: itemId, orderId },
      include: {
        procedure: { select: { id: true } },
        report: { select: { id: true } },
      },
    });
    if (!item) {
      throw new NotFoundException(
        `Radiology order item "${itemId}" not found on order "${orderId}".`,
      );
    }
    this.assertRadiologyOrderItemCancellable(item);

    await this.prisma.$transaction(async (tx) => {
      await this.invoiceService.removeBillableLineForEncounterRequest(
        item.invoiceItemId,
        tx,
      );
      await tx.radiologyOrderItem.delete({ where: { id: itemId } });
      const remaining = await tx.radiologyOrderItem.count({
        where: { orderId },
      });
      if (remaining === 0) {
        await tx.radiologyOrder.delete({ where: { id: orderId } });
      } else {
        await syncRadiologyOrderStatusAfterItemChange(tx, orderId);
      }
    });

    const orderStillExists = await this.prisma.radiologyOrder.findUnique({
      where: { id: orderId },
      select: { id: true },
    });
    if (!orderStillExists) {
      return { message: 'Radiology order item removed; order deleted (no items left).' };
    }
    return {
      message: 'Radiology order item removed successfully.',
      order: await this.findOne(orderId),
    };
  }

  private assertRadiologyOrderItemCancellable(item: {
    status: RadiologyRequestStatus;
    procedure: { id: string } | null;
    report: { id: string } | null;
  }) {
    if (item.status === RadiologyRequestStatus.CANCELLED) {
      return;
    }
    if (item.procedure || item.report) {
      throw new BadRequestException(
        'Cannot remove this imaging request: the study has already been performed or reported.',
      );
    }
    if (
      item.status === RadiologyRequestStatus.IN_PROGRESS ||
      item.status === RadiologyRequestStatus.COMPLETED ||
      item.status === RadiologyRequestStatus.REPORTED
    ) {
      throw new BadRequestException(
        `Cannot remove an imaging request with status ${item.status}.`,
      );
    }
  }
}
