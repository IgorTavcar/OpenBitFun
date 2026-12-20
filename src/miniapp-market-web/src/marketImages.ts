export type MarketImageVariant = 'compact-v1' | 'large-v1';

export function marketImageUrl(source: string, variant: MarketImageVariant): string {
  if (!source) return source;

  const hashIndex = source.indexOf('#');
  const hash = hashIndex >= 0 ? source.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? source.slice(0, hashIndex) : source;
  const queryIndex = withoutHash.indexOf('?');
  const path = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const params = new URLSearchParams(queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '');
  params.set('variant', variant);
  return `${path}?${params.toString()}${hash}`;
}
