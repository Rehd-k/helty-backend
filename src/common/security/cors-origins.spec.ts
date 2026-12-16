import { corsOriginOption, isSwaggerEnabled, parseCorsOrigins } from './cors-origins';

describe('cors origins', () => {
  it('parses comma-separated origins', () => {
    expect(parseCorsOrigins('https://imsh.ng, https://www.imsh.ng')).toEqual([
      'https://imsh.ng',
      'https://www.imsh.ng',
    ]);
  });

  it('denies unspecified origins in production', () => {
    expect(corsOriginOption([], 'production')).toBe(false);
    expect(corsOriginOption([], 'development')).toBe(true);
    expect(corsOriginOption(['https://imsh.ng'], 'production')).toEqual([
      'https://imsh.ng',
    ]);
  });

  it('hides swagger in production unless enabled', () => {
    expect(isSwaggerEnabled('production', undefined)).toBe(false);
    expect(isSwaggerEnabled('production', 'true')).toBe(true);
    expect(isSwaggerEnabled('development', undefined)).toBe(true);
  });
});
