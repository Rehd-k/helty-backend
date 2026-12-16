import { createHmac, timingSafeEqual } from 'crypto';

export const LAB_REPORT_URL_TTL_SEC = 7 * 24 * 60 * 60;

function signingSecret(): string {
  return (
    process.env.LAB_REPORT_SIGNING_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    ''
  );
}

export function signLabReport(
  filename: string,
  exp: number,
  secret: string = signingSecret(),
): string {
  return createHmac('sha256', secret)
    .update(`${filename}:${exp}`)
    .digest('hex');
}

export function buildSignedLabReportQuery(
  filename: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  secret: string = signingSecret(),
): string {
  if (!secret) return '';
  const exp = nowSec + LAB_REPORT_URL_TTL_SEC;
  const sig = signLabReport(filename, exp, secret);
  return `?exp=${exp}&sig=${sig}`;
}

export function verifyLabReportSignature(input: {
  filename: string;
  exp?: string | number;
  sig?: string;
  nowSec?: number;
  secret?: string;
  requireSignature?: boolean;
}): boolean {
  const secret = input.secret ?? signingSecret();
  const requireSignature =
    input.requireSignature ??
    ((process.env.NODE_ENV ?? 'development') === 'production' || Boolean(secret));

  if (!secret) return !requireSignature;

  const exp = Number(input.exp);
  const sig = (input.sig ?? '').trim().toLowerCase();
  if (!Number.isFinite(exp) || !/^[a-f0-9]{64}$/.test(sig)) return false;

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (exp < nowSec) return false;

  const expected = signLabReport(input.filename, exp, secret);
  const left = Buffer.from(sig, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
