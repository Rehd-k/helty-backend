import {
  accountTypeTokenMatches,
  auditDepartmentMayWrite,
} from './access.guard';

describe('accountTypeTokenMatches department heads', () => {
  it('lets FRONT_DESK_HEAD through FRONTDESK and FRONT_DESK tokens', () => {
    const user = {
      accountType: 'FRONT_DESK',
      staffRole: 'FRONT_DESK_HEAD',
    };
    expect(accountTypeTokenMatches('FRONTDESK', user)).toBe(true);
    expect(accountTypeTokenMatches('FRONT_DESK', user)).toBe(true);
  });

  it('lets MEDICAL_RECORDS_HEAD through MEDICAL_RECORDS', () => {
    expect(
      accountTypeTokenMatches('MEDICAL_RECORDS', {
        accountType: 'MEDICAL_RECORDS',
        staffRole: 'MEDICAL_RECORDS_HEAD',
      }),
    ).toBe(true);
  });

  it('treats HOUSE_OFFICER as INPATIENT_DOCTOR', () => {
    expect(
      accountTypeTokenMatches('INPATIENT_DOCTOR', {
        accountType: 'PHYSICIAN',
        staffRole: 'HOUSE_OFFICER',
      }),
    ).toBe(true);
  });

  it('does not treat DISPLAY as a department token', () => {
    expect(
      accountTypeTokenMatches('NURSE', {
        accountType: 'DISPLAY',
        staffRole: 'DISPLAY_SCREEN',
      }),
    ).toBe(false);
  });

  it('matches JANITOR account type', () => {
    expect(
      accountTypeTokenMatches('JANITOR', {
        accountType: 'JANITOR',
        staffRole: 'JANITOR_HEAD',
      }),
    ).toBe(true);
  });
});

describe('audit department write rule', () => {
  it('allows stock and billing reads', () => {
    expect(auditDepartmentMayWrite('GET', '/pharmacy/drugs')).toBe(true);
    expect(auditDepartmentMayWrite('GET', '/store/stock')).toBe(true);
    expect(auditDepartmentMayWrite('GET', '/purchases/items')).toBe(true);
    expect(auditDepartmentMayWrite('GET', '/invoices/payments')).toBe(true);
  });

  it('blocks stock and billing changes', () => {
    expect(auditDepartmentMayWrite('POST', '/pharmacy/drugs')).toBe(false);
    expect(auditDepartmentMayWrite('POST', '/store/movements/issue')).toBe(
      false,
    );
    expect(auditDepartmentMayWrite('PATCH', '/purchases/items/1')).toBe(false);
    expect(auditDepartmentMayWrite('POST', '/invoices/1/payments')).toBe(
      false,
    );
    expect(auditDepartmentMayWrite('POST', '/hospital-assets')).toBe(false);
  });

  it('still allows the audit department to manage its own roster', () => {
    expect(auditDepartmentMayWrite('POST', '/department-head/rosters')).toBe(
      true,
    );
  });
});
