import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('#lib/api.js', () => ({ api: { get, post, patch: vi.fn(), delete: vi.fn() } }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { readMetadata, signInLink } from '#lib/sso.js';
import Page from './+page.svelte';

const provider = {
  id: 'p1',
  name: 'Okta',
  protocol: 'oidc',
  domain: 'example.com',
  issuer: 'https://idp.example.com',
  serviceProvider: { redirectUri: 'https://app.example.com/api/auth/sso/callback/p1' },
  signInUrl: 'https://app.example.com/api/auth/sign-in/sso',
  domainVerification: {
    record: '_zveltio-sso.example.com',
    token: 'zveltio-sso=t',
    verifiedAt: null,
  },
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const type = (id: string, value: string) =>
  fireEvent.input(document.getElementById(id)!, { target: { value } });

it('says how single sign-on is turned on while the engine has it off', async () => {
  get.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
  render(Page);
  expect(await screen.findByText('ZVELTIO_SSO_ENABLED=1')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Add provider/ })).toBeNull();
});

it('adds an OpenID Connect provider and shows what to enter, publish and send', async () => {
  get.mockResolvedValue({ providers: [] });
  post.mockResolvedValueOnce(provider);
  render(Page);
  await fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }));
  await waitFor(() => expect(document.getElementById('sso-name')).toBeTruthy());
  await type('sso-name', 'Okta');
  await type('sso-domain', 'example.com');
  await type('sso-issuer', 'https://idp.example.com');
  await type('sso-clientId', 'zv');
  await type('sso-secret', 's3');
  await fireEvent.submit(document.getElementById('sso-name')!.closest('form')!);

  await screen.findByText('https://app.example.com/auth/login?sso=p1');
  expect(post).toHaveBeenCalledWith(
    '/api/admin/sso-providers',
    expect.objectContaining({ protocol: 'oidc', clientId: 'zv', clientSecret: 's3' }),
  );
  screen.getByText(provider.serviceProvider.redirectUri);
  screen.getByText('_zveltio-sso.example.com');

  post.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'domain_not_verified' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Check the record' }));
  await screen.findByText(/not visible yet/);

  post.mockResolvedValueOnce({
    ...provider,
    domainVerification: { ...provider.domainVerification, verifiedAt: '2026-12-26T07:00:00Z' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Check the record' }));
  await screen.findByText('Proven');
});

it('the sign-in link is on the address the engine answers at', () => {
  expect(signInLink(provider)).toBe('https://app.example.com/auth/login?sso=p1');
});

const metadata = (services: string, keys: string) =>
  `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="http://idp/trust"><md:IDPSSODescriptor>${keys}${services}</md:IDPSSODescriptor></md:EntityDescriptor>`;
const service = (binding: string) =>
  `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:${binding}" Location="https://idp/${binding}"/>`;
const key = (use: string, cert: string) =>
  `<md:KeyDescriptor use="${use}"><ds:X509Certificate>${cert}</ds:X509Certificate></md:KeyDescriptor>`;

it('metadata gives the redirect address and the signing certificates only', () => {
  const xml = metadata(
    service('HTTP-POST') + service('HTTP-Redirect'),
    key('signing', 'QUJD') + key('encryption', 'REVG'),
  );
  expect(readMetadata(xml)).toEqual({
    issuer: 'http://idp/trust',
    ssoUrl: 'https://idp/HTTP-Redirect',
    certificates: ['-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----'],
  });
  expect(readMetadata(metadata(service('HTTP-POST'), ''))).toBeNull();
  expect(readMetadata('not xml')).toBeNull();
});
