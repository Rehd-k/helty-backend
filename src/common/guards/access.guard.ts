import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  IS_PUBLIC_KEY,
  ROLES_KEY,
  ACCOUNT_TYPES_KEY,
  DISPLAY_ROUTE_KEY,
} from '../decorators';

type JwtUser = {
  accountType?: string;
  staffRole?: string;
  role?: string;
};

/** Stock, purchasing, and billing records an auditor may read but not change. */
const AUDIT_VIEW_ONLY_PREFIXES = [
  '/pharmacy',
  '/store',
  '/purchases',
  '/invoices',
  '/billing',
  '/hospital-assets',
];

export function isAuditDepartmentUser(user: JwtUser): boolean {
  const accountType = (user.accountType ?? '').toUpperCase();
  const staffRole = (user.staffRole ?? '').toUpperCase();
  return (
    accountType === 'AUDIT' ||
    staffRole === 'AUDITOR' ||
    staffRole === 'AUDIT_HEAD'
  );
}

/** Auditors review operational stock and billing. They do not post changes there. */
export function auditDepartmentMayWrite(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return true;
  const clean = path.split('?')[0];
  return !AUDIT_VIEW_ONLY_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(`${prefix}/`),
  );
}

/** Trainee / ward physician roles (legacy "INPATIENT_DOCTOR" token). */
const PHYSICIAN_TRAINEE_ROLES = new Set([
  'RESIDENT',
  'INTERN',
  'JUNIOR_RESIDENT',
  'SENIOR_RESIDENT',
  'CHIEF_RESIDENT',
  'HOUSE_OFFICER',
  'MEDICAL_OFFICER',
]);

/**
 * Route metadata lists legacy flat tokens from the old enum and/or new
 * accountType / StaffRole values. A match on either JWT field or legacy alias grants access.
 */
export function accountTypeTokenMatches(token: string, user: JwtUser): boolean {
  if (user.accountType === token || user.staffRole === token) {
    return true;
  }
  switch (token) {
    case 'INPATIENT_DOCTOR':
      return (
        user.accountType === 'PHYSICIAN' &&
        !!user.staffRole &&
        PHYSICIAN_TRAINEE_ROLES.has(user.staffRole)
      );
    case 'CONSULTANT':
      return user.staffRole === 'CONSULTANT';
    case 'RADIOLOGIST':
      return user.staffRole === 'RADIOLOGY_HEAD';
    case 'RADIOLOGY':
      return user.accountType === 'RADIOLOGY';
    case 'LAB':
      return user.accountType === 'LABORATORY';
    case 'NURSE':
      return user.accountType === 'NURSE';
    case 'PHARMACY':
      return user.accountType === 'PHARMACY';
    case 'ACCOUNTS':
      return user.accountType === 'ACCOUNTING';
    case 'BILLS':
      return user.accountType === 'BILLING';
    case 'FRONTDESK':
      return (
        user.accountType === 'FRONT_DESK' &&
        (user.staffRole === 'FRONT_DESK' ||
          user.staffRole === 'FRONT_DESK_HEAD')
      );
    case 'FRONT_DESK':
      return user.accountType === 'FRONT_DESK';
    case 'MEDICAL_RECORDS':
      return (
        user.accountType === 'MEDICAL_RECORDS' &&
        (user.staffRole === 'MEDICAL_RECORDS' ||
          user.staffRole === 'MEDICAL_RECORDS_HEAD')
      );
    case 'JANITOR':
      return (
        user.accountType === 'JANITOR' || user.staffRole === 'JANITOR_HEAD'
      );
    case 'STORE':
      return user.accountType === 'STORE';
    case 'ONG':
      return (
        user.accountType === 'PHYSICIAN' && user.staffRole !== 'MEDICAL_STUDENT'
      );
    case 'THEATERE':
      return (
        user.accountType === 'PHYSICIAN' ||
        user.staffRole === 'MATRON' ||
        user.staffRole === 'INPATIENT_NURSE' ||
        user.staffRole === 'EMERGENCY_NURSE' ||
        user.staffRole === 'ICU_NURSE' ||
        user.staffRole === 'WARD_CHARGE_NURSE' ||
        user.staffRole === 'ICU_CHARGE_NURSE' ||
        user.staffRole === 'EMERGENCY_CHARGE_NURSE'
      );
    case 'NURSING_CHARGE':
      return (
        user.staffRole === 'MATRON' ||
        user.staffRole === 'WARD_CHARGE_NURSE' ||
        user.staffRole === 'ICU_CHARGE_NURSE' ||
        user.staffRole === 'EMERGENCY_CHARGE_NURSE' ||
        user.staffRole === 'OPD_CHARGE_NURSE' ||
        user.staffRole === 'ONG_CHARGE_NURSE'
      );
    case 'DIALYSIS':
      return user.accountType === 'DIALYSIS';
    case 'THEATRE':
      return user.accountType === 'THEATRE';
    case 'HMO_DESK':
      return (
        user.accountType === 'HMO' ||
        user.staffRole === 'HMO_STAFF' ||
        user.staffRole === 'HMO_HEAD'
      );
    case 'PURCHASES':
      return user.accountType === 'PURCHASES';
    case 'PATIENT':
      return user.accountType === 'PATIENT';
    default:
      return false;
  }
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic =
      this.reflector.get<boolean>(IS_PUBLIC_KEY, context.getHandler()) ??
      this.reflector.get<boolean>(IS_PUBLIC_KEY, context.getClass());
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const user = req.user as JwtUser;
    if (!user) {
      throw new UnauthorizedException();
    }

    if (
      isAuditDepartmentUser(user) &&
      !auditDepartmentMayWrite(
        String(req.method ?? 'GET'),
        String(req.originalUrl ?? req.url ?? ''),
      )
    ) {
      throw new ForbiddenException(
        'The audit department can review these records but cannot change them.',
      );
    }

    // A waiting-room display token can only call routes marked AllowDisplay.
    if (user.accountType === 'DISPLAY') {
      const displayRoute = this.reflector.getAllAndOverride<boolean>(
        DISPLAY_ROUTE_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (!displayRoute) {
        throw new ForbiddenException('Access denied');
      }
      return true;
    }

    // Platform-wide access: SUPER_ADMIN and CMD may call any protected endpoint.
    if (
      user.staffRole === 'SUPER_ADMIN' ||
      user.accountType === 'SUPER_ADMIN' ||
      user.staffRole === 'CMD' ||
      user.accountType === 'CMD'
    ) {
      return true;
    }

    const allowedAccountTypes = this.reflector.getAllAndOverride<string[]>(
      ACCOUNT_TYPES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (user.accountType === 'PATIENT') {
      if (
        allowedAccountTypes?.some((t) =>
          accountTypeTokenMatches(t, user),
        )
      ) {
        return true;
      }
      throw new ForbiddenException('Access denied');
    }

    if (allowedAccountTypes?.length) {
      const ok = allowedAccountTypes.some((t) =>
        accountTypeTokenMatches(t, user),
      );
      if (!ok) {
        throw new ForbiddenException(
          'Access denied: requires one of account types ' +
            allowedAccountTypes.join(', '),
        );
      }
      return true;
    }

    const allowedRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!allowedRoles?.length) return true;

    const hasRole = allowedRoles.some((r) => {
      const rl = r?.toLowerCase();
      if (rl === 'admin') {
        return (
          user.staffRole === 'SUPER_ADMIN' ||
          user.accountType === 'SUPER_ADMIN' ||
          user.staffRole === 'CMD' ||
          user.accountType === 'CMD'
        );
      }
      if (rl === 'doctor') return user.accountType === 'PHYSICIAN';
      if (rl === 'nurse') return user.accountType === 'NURSE';
      if (rl === 'laboratory') return user.accountType === 'LABORATORY';
      if (rl === 'radiology') return user.accountType === 'RADIOLOGY';
      return rl === user.role?.toLowerCase();
    });
    if (!hasRole) {
      throw new ForbiddenException('Access denied');
    }

    return true;
  }
}
