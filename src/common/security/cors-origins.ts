/** Comma-separated CORS_ORIGIN list. Empty in production means deny browser origins. */
export function parseCorsOrigins(
  raw: string | undefined = process.env.CORS_ORIGIN,
): string[] {
  return (raw ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function corsOriginOption(
  origins: string[] = parseCorsOrigins(),
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
): boolean | string[] {
  if (origins.length > 0) return origins;
  // Mobile apps do not send Origin. Open CORS only outside production.
  return nodeEnv !== 'production';
}

export function isSwaggerEnabled(
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
  flag: string | undefined = process.env.SWAGGER_ENABLED,
): boolean {
  const trimmed = (flag ?? '').trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true;
  if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return false;
  return nodeEnv !== 'production';
}
