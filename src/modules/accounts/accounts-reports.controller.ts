import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccountTypes } from '../../common/decorators/account-types.decorator';
import { JwtAuthGuard, AccessGuard } from '../../common/guards';
import {
  FINANCE_AUDIT_READ_ACCESS,
  FINANCE_HEAD_AND_AUDIT_READ,
} from './accounts.constants';
import { AccountsReportsService } from './accounts-reports.service';
import {
  AccountsAgingQueryDto,
  AccountsDateRangeQueryDto,
  AccountsPeriodQueryDto,
  AccountsReportPeriodQueryDto,
  AccountsRevenueByServiceDetailsQueryDto,
} from './dto/accounts-query.dto';

@ApiTags('Accounts - Reports')
@Controller('accounts/reports')
@UseGuards(JwtAuthGuard, AccessGuard)
@AccountTypes(...FINANCE_AUDIT_READ_ACCESS)
export class AccountsReportsController {
  constructor(private readonly service: AccountsReportsService) {}

  @Get('daily-collections')
  @ApiOperation({ summary: 'Daily collections by payment method' })
  dailyCollections(@Query() q: AccountsDateRangeQueryDto) {
    return this.service.dailyCollections(q);
  }

  @Get('aging')
  @ApiOperation({ summary: 'HMO/discount receivables aging' })
  aging(@Query() q: AccountsAgingQueryDto) {
    return this.service.aging(q);
  }

  @Get('collection-efficiency')
  @ApiOperation({ summary: 'Collection efficiency metrics' })
  collectionEfficiency(@Query() q: AccountsPeriodQueryDto) {
    return this.service.collectionEfficiency(q);
  }

  
  @Get('revenue-by-service/details')
  @AccountTypes(...FINANCE_AUDIT_READ_ACCESS, 'BILLING_HEAD')
  @ApiOperation({
    summary: 'Revenue by service category — payment drill-down',
    description:
      'Paginated list of patient payments for a service category row from revenue-by-service. Pass the same period, asOf (or from/to for custom), as the summary.',
  })
  revenueByServiceDetails(@Query() q: AccountsRevenueByServiceDetailsQueryDto) {
    return this.service.revenueByServiceDetails(q);
  }

  @Get('revenue-by-service')
  @AccountTypes(...FINANCE_AUDIT_READ_ACCESS, 'BILLING_HEAD')
  @ApiOperation({ summary: 'Revenue breakdown by service category' })
  revenueByService(@Query() q: AccountsReportPeriodQueryDto) {
    return this.service.revenueByService(q);
  }

  @Get('profit-loss')
  @AccountTypes(...FINANCE_HEAD_AND_AUDIT_READ)
  @ApiOperation({ summary: 'Profit and loss statement (account head)' })
  profitLoss(@Query() q: AccountsPeriodQueryDto) {
    return this.service.profitLoss(q);
  }

  @Get('cash-flow')
  @AccountTypes(...FINANCE_HEAD_AND_AUDIT_READ)
  @ApiOperation({ summary: 'Cash flow statement (account head)' })
  cashFlow(@Query() q: AccountsPeriodQueryDto) {
    return this.service.cashFlow(q);
  }

  @Get('expense-vs-budget')
  @ApiOperation({ summary: 'Expense vs budget variance' })
  expenseVsBudget(@Query() q: AccountsPeriodQueryDto) {
    return this.service.expenseVsBudget(q);
  }

  @Get('period-comparison')
  @AccountTypes(...FINANCE_HEAD_AND_AUDIT_READ)
  @ApiOperation({ summary: 'Period-over-period comparison (account head)' })
  periodComparison(@Query() q: AccountsPeriodQueryDto) {
    return this.service.periodComparison(q);
  }
}
