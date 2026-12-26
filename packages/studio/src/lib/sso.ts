/** `/api/admin/sso-providers`: its shapes, and what the form reads out of pasted text. */

export interface SsoProvider {
  id: string;
  name: string;
  protocol: 'saml' | 'oidc';
  domain: string;
  /** The SAML IdP's entity ID, or the OIDC issuer URL. */
  issuer: string;
  ssoUrl?: string;
  certificates?: string[];
  nameIdFormat?: string;
  clientId?: string;
  clientSecretSet?: boolean;
  authorizationUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
  userinfoUrl?: string;
  scopes?: string[];
  mapping?: { email?: string; name?: string };
  serviceProvider: {
    entityId?: string;
    acsUrl?: string;
    metadataUrl?: string;
    redirectUri?: string;
  };
  signInUrl: string;
  domainVerification: { record: string; token: string; verifiedAt: string | null };
}

/** Their own names, the same in every language. */
export const PROTOCOLS = { oidc: 'OpenID Connect', saml: 'SAML 2.0' } as const;

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Each PEM certificate in what was pasted. */
export const certificatesIn = (text: string): string[] => text.match(PEM) ?? [];

/** The page a person opens to sign in through the provider: the App's own, on the engine's address. */
export const signInLink = (p: Pick<SsoProvider, 'id' | 'signInUrl'>): string =>
  new URL(`/auth/login?sso=${p.id}`, p.signInUrl).href;

/**
 * What an identity provider's SAML metadata file says: its entity ID, the
 * address for the redirect binding (the one the engine uses) and its signing
 * certificates. Null when it is not such a file.
 */
export function readMetadata(
  xml: string,
): { issuer: string; ssoUrl: string; certificates: string[] } | null {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const all = (el: Document | Element, name: string) => [...el.getElementsByTagNameNS('*', name)];
  const idp = all(doc, 'IDPSSODescriptor')[0];
  const issuer = idp?.parentElement?.getAttribute('entityID');
  const ssoUrl = idp
    ? all(idp, 'SingleSignOnService')
        .find((s) => s.getAttribute('Binding')?.endsWith(':HTTP-Redirect'))
        ?.getAttribute('Location')
    : null;
  if (!idp || !issuer || !ssoUrl) return null;
  // A key with no `use` serves for signing too.
  const certificates = all(idp, 'KeyDescriptor')
    .filter((k) => k.getAttribute('use') !== 'encryption')
    .flatMap((k) => all(k, 'X509Certificate'))
    .map((c) => (c.textContent ?? '').replace(/\s+/g, ''))
    .filter(Boolean);
  return {
    issuer,
    ssoUrl,
    certificates: [...new Set(certificates)].map(
      (c) =>
        `-----BEGIN CERTIFICATE-----\n${c.replace(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----`,
    ),
  };
}
