// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHost } from './identityHost';

function mockFetch(config: (path: string) => Response) {
  const fetch = vi.fn(async (path: string) => config(path));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  window.history.replaceState(null, '', '/miniapp/auth/sign-in?locale=zh-TW#ticket=device-ticket');
  sessionStorage.clear();
});

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
});

it('reuses a desktop ticket across reload and remembers the exact native callback only', async () => {
  const fetch = mockFetch(() => Response.json({ emailAuthConfigured: true, githubAuthConfigured: true }));
  const host = createHost({ hostEvent() {} });
  window.history.replaceState(null, '', '/miniapp/auth/sign-in?returnTo=openbitfun%3A%2F%2Fauth%2Fcallback#ticket=device-ticket');
  expect(await host.call('identity.begin')).toEqual({ data: { ticket: 'device-ticket', emailEnabled: true, githubEnabled: true } });
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/miniapp/api/v1/config', expect.objectContaining({ credentials: 'include' }));
  expect(sessionStorage.getItem('openbitfun.auth.returnTo')).toBe('openbitfun://auth/callback');
  expect(location.hash).toBe('#ticket=device-ticket');

  window.history.replaceState(null, '', '/miniapp/auth/sign-in?returnTo=https%3A%2F%2Fexample.net%2F#ticket=device-ticket');
  await createHost({ hostEvent() {} }).call('identity.begin');
  expect(sessionStorage.getItem('openbitfun.auth.returnTo')).toBeNull();
});

it('keeps the selected language and existing CSRF contract when requesting a code', async () => {
  const fetch = mockFetch(() => Response.json({ error: { code: 'email_delivery_failed', message: 'internal failure' } }, { status: 502 }));
  document.cookie = 'openbitfun_market_csrf=csrf-fixture';
  const host = createHost({ hostEvent() {} });
  expect(await host.call('identity.send', { ticket: 'device-ticket', locale: 'zh-TW', email: 'alice@example.com' }))
    .toEqual({ error: 'emailDeliveryFailed' });
  const [path, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(path).toBe('/miniapp/api/v1/auth/email/send');
  expect(JSON.parse(String(options.body))).toEqual({ ticket: 'device-ticket', locale: 'zh-TW', email: 'alice@example.com' });
  expect((options.headers as Headers).get('x-csrf-token')).toBe('csrf-fixture');
  document.cookie = 'openbitfun_market_csrf=;max-age=0';
});
