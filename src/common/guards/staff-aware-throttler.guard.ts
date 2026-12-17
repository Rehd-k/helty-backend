import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerStorage,
} from '@nestjs/throttler';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';

type ThrottleRequest = {
  ip?: string;
  headers?: Record<string, unknown>;
};

type JwtPayload = {
  sub?: unknown;
  staffId?: unknown;
  accountType?: unknown;
};

export function extractBearerToken(
  headers: Record<string, unknown> | undefined,
): string | null {
  if (!headers) return null;
  const raw = headers.authorization ?? headers.Authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export function throttleTrackerFromPayload(
  payload: JwtPayload,
  ip: string,
): string {
  const accountType = String(payload.accountType ?? '').toUpperCase();
  const sub =
    typeof payload.sub === 'string' && payload.sub.length > 0
      ? payload.sub
      : typeof payload.staffId === 'string' && payload.staffId.length > 0
        ? payload.staffId
        : null;
  if (!sub) return ip;
  if (accountType === 'PATIENT') return `patient:${sub}`;
  return `staff:${sub}`;
}

export async function resolveStaffAwareTracker(
  req: ThrottleRequest,
  verify: (token: string) => Promise<JwtPayload>,
): Promise<string> {
  const ip =
    typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : 'unknown';
  const token = extractBearerToken(req.headers);
  if (!token) return ip;
  try {
    const payload = await verify(token);
    return throttleTrackerFromPayload(payload, ip);
  } catch {
    return ip;
  }
}

/**
 * Tracks public / unauthenticated traffic by IP.
 * Valid staff or patient Bearer tokens track by account id.
 * Invalid tokens still fall back to IP; JwtAuthGuard fails them later.
 */
@Injectable()
export class StaffAwareThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly jwtService: JwtService,
  ) {
    super(options, storageService, reflector);
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    return resolveStaffAwareTracker(req, (token) =>
      this.jwtService.verifyAsync<JwtPayload>(token),
    );
  }
}
