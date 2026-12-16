import {
  buildSignedLabReportQuery,
  signLabReport,
  verifyLabReportSignature,
} from './lab-report-url';

describe('lab report signed URLs', () => {
  const secret = 'test-signing-secret-value';
  const filename = `${'a'.repeat(64)}.pdf`;

  it('accepts a fresh signature', () => {
    const now = 1_700_000_000;
    const query = buildSignedLabReportQuery(filename, now, secret);
    const params = new URLSearchParams(query.slice(1));
    expect(
      verifyLabReportSignature({
        filename,
        exp: params.get('exp') ?? undefined,
        sig: params.get('sig') ?? undefined,
        nowSec: now,
        secret,
        requireSignature: true,
      }),
    ).toBe(true);
  });

  it('rejects expired or tampered links', () => {
    const exp = 1_700_000_000;
    const sig = signLabReport(filename, exp, secret);
    expect(
      verifyLabReportSignature({
        filename,
        exp,
        sig,
        nowSec: exp + 1,
        secret,
        requireSignature: true,
      }),
    ).toBe(false);
    expect(
      verifyLabReportSignature({
        filename: `${'b'.repeat(64)}.pdf`,
        exp,
        sig,
        nowSec: exp - 10,
        secret,
        requireSignature: true,
      }),
    ).toBe(false);
  });
});
