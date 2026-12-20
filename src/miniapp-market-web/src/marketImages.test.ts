import { describe, expect, it } from 'vitest';
import { marketImageUrl } from './marketImages';

describe('market image URLs', () => {
  it('adds a versioned image variant without losing existing URL state', () => {
    expect(marketImageUrl('/miniapp/api/v1/screenshots/hash?token=one#focus', 'compact-v1'))
      .toBe('/miniapp/api/v1/screenshots/hash?token=one&variant=compact-v1#focus');
  });

  it('replaces an existing image variant', () => {
    const source = 'https://market.openbitfun.com/image?variant=old';
    expect(marketImageUrl(source, 'large-v1'))
      .toBe('https://market.openbitfun.com/image?variant=large-v1');
  });
});
