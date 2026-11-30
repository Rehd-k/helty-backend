/**
 * Create or update a SUPER_ADMIN staff account from the terminal.
 *
 * Usage:
 *   npm run staff:create-super-admin -- --email admin@admin.com --password password
 *
 * Options:
 *   --email       Login email (required)
 *   --password    Login password, at least 6 characters (required)
 *   --staff-id    Unique staff id (default: email local-part, uppercased)
 *   --first-name  Default: Super
 *   --last-name   Default: Admin
 *   --phone       Optional phone
 *
 * If the email already exists, the account is updated to SUPER_ADMIN,
 * reactivated, and the password is replaced.
 */
import 'dotenv/config';
import { AccountType, StaffRole } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createScriptPrismaClient } from './backup-restore/lib/prisma-client';

const prisma = createScriptPrismaClient();

function readArg(name: string): string | undefined {
  const flag = `--${name}`;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${flag}`);
      }
      return value.trim();
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
  }
  return undefined;
}

function requireArg(name: string): string {
  const value = readArg(name);
  if (!value) {
    throw new Error(
      `Missing --${name}. Example: npm run staff:create-super-admin -- --email admin@admin.com --password password`,
    );
  }
  return value;
}

function defaultStaffId(email: string): string {
  const local = email.split('@')[0] ?? 'admin';
  const cleaned = local.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return (cleaned || 'admin').toUpperCase();
}

async function uniqueStaffId(preferred: string): Promise<string> {
  let candidate = preferred;
  let suffix = 2;
  while (
    await prisma.staff.findUnique({
      where: { staffId: candidate },
      select: { id: true },
    })
  ) {
    candidate = `${preferred}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function main() {
  const email = requireArg('email').toLowerCase();
  const passwordPlain = requireArg('password');
  const firstName = readArg('first-name') ?? 'Super';
  const lastName = readArg('last-name') ?? 'Admin';
  const phone = readArg('phone');
  const requestedStaffId = readArg('staff-id');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error(`Invalid email: ${email}`);
  }
  if (passwordPlain.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const password = await bcrypt.hash(passwordPlain, 10);
  const existing = await prisma.staff.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
  });

  if (existing) {
    if (requestedStaffId && requestedStaffId !== existing.staffId) {
      const taken = await prisma.staff.findUnique({
        where: { staffId: requestedStaffId },
        select: { id: true, email: true },
      });
      if (taken && taken.id !== existing.id) {
        throw new Error(
          `staff id ${requestedStaffId} is already used by ${taken.email ?? taken.id}.`,
        );
      }
    }

    const updated = await prisma.staff.update({
      where: { id: existing.id },
      data: {
        firstName,
        lastName,
        email,
        password,
        phone: phone ?? existing.phone,
        ...(requestedStaffId ? { staffId: requestedStaffId } : {}),
        accountType: AccountType.SUPER_ADMIN,
        staffRole: StaffRole.SUPER_ADMIN,
        isActive: true,
      },
    });
    console.log(
      `Updated SUPER_ADMIN ${updated.staffId} <${updated.email}>. Sign in with that email.`,
    );
    return;
  }

  const staffId = requestedStaffId
    ? requestedStaffId
    : await uniqueStaffId(defaultStaffId(email));

  if (requestedStaffId) {
    const taken = await prisma.staff.findUnique({
      where: { staffId: requestedStaffId },
      select: { email: true },
    });
    if (taken) {
      throw new Error(
        `staff id ${requestedStaffId} is already used by ${taken.email ?? 'another staff member'}.`,
      );
    }
  }

  const created = await prisma.staff.create({
    data: {
      staffId,
      firstName,
      lastName,
      email,
      phone,
      password,
      accountType: AccountType.SUPER_ADMIN,
      staffRole: StaffRole.SUPER_ADMIN,
      isActive: true,
    },
  });
  console.log(
    `Created SUPER_ADMIN ${created.staffId} <${created.email}>. Sign in with that email.`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : 'Failed to create super admin.',
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
