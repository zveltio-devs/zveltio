/**
 * The extension capability contract.
 *
 * The previous capability policy (`hasCapability`) was documented in the README
 * and dead in practice: its only production call site was the WASM host, so for
 * a JS extension no denial was ever reachable. These tests pin the two
 * properties that stop this one going the same way — enforcement happens on the
 * host side, and every dangerous member stays mapped to a capability.
 */

import { describe, expect, it } from 'bun:test';
import {
  CAPABILITIES,
  CAPABILITY_CONTRACT_VERSION,
  CapabilityDeniedError,
  capabilityDenied,
  INTERNALS_CAPABILITY,
  bindsCaller,
  declaredNetHosts,
  forgetCapabilities,
  gateInternals,
  holdsCapability,
  isKnownCapability,
  isLegacyLabel,
} from '../../lib/extensions/capabilities.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';

function fakeInternals() {
  return {
    decryptSecret: () => 'plaintext',
    exportUserData: () => 'exported',
    enqueueDDLJob: () => 'job',
    generatePDFAsync: () => 'pdf',
    // Ungated helper — no ambient authority.
    validatePublicUrl: () => undefined,
  };
}

describe('gateInternals', () => {
  it('allows a member whose capability is declared', () => {
    const g = gateInternals('ai', fakeInternals(), ['secrets']);
    expect(g.decryptSecret()).toBe('plaintext');
  });

  it('throws on a member whose capability is missing', () => {
    const g = gateInternals('ai', fakeInternals(), []);
    expect(() => g.decryptSecret()).toThrow(CapabilityDeniedError);
  });

  it('names the extension, the member and the capability to add', () => {
    const g = gateInternals('rogue-ext', fakeInternals(), []);
    try {
      g.exportUserData();
      throw new Error('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('rogue-ext');
      expect(msg).toContain('exportUserData');
      expect(msg).toContain('auth:users');
    }
  });

  it('throws at CALL time, not at property access', () => {
    // Extensions destructure at module scope: `const { decryptSecret } = ctx.internals`.
    // Throwing on access would fail the load with a stack pointing nowhere near
    // the offending call.
    const g = gateInternals('ai', fakeInternals(), []);
    const { decryptSecret } = g;
    expect(typeof decryptSecret).toBe('function');
    expect(() => decryptSecret()).toThrow(CapabilityDeniedError);
  });

  it('leaves ungated helpers reachable', () => {
    const g = gateInternals('ai', fakeInternals(), []);
    expect(() => g.validatePublicUrl()).not.toThrow();
  });

  it('grants each capability independently', () => {
    const g = gateInternals('ai', fakeInternals(), ['secrets']);
    expect(() => g.decryptSecret()).not.toThrow();
    expect(() => g.enqueueDDLJob()).toThrow(CapabilityDeniedError);
  });

  it('is not fooled by a near-miss capability string', () => {
    // A typo must deny, not grant — the manifest schema rejects unknown values,
    // but the gate cannot assume it was the only way in.
    const g = gateInternals('ai', fakeInternals(), ['secret', 'db-admin', 'SECRETS']);
    expect(() => g.decryptSecret()).toThrow(CapabilityDeniedError);
  });

  it('is not bypassed by reading the property descriptor', () => {
    // The Proxy had a `get` trap only, so the descriptor came straight off the
    // raw bag: the ungated member, or the caller-less copy of a bound one.
    const bag = bindsCaller(
      { ...fakeInternals(), withTenantIsolation: () => 'any tenant' },
      (caller) => ({ withTenantIsolation: () => `bound to ${caller}` }),
    );
    const g = gateInternals('ai', bag, []);
    const one = Object.getOwnPropertyDescriptor(g, 'decryptSecret')?.value as () => unknown;
    expect(() => one()).toThrow(CapabilityDeniedError);
    const all = Object.getOwnPropertyDescriptors(g);
    expect(() => (all.exportUserData.value as () => unknown)()).toThrow(CapabilityDeniedError);
    expect((all.withTenantIsolation.value as () => unknown)()).toBe('bound to ext:ai');
  });

  // host.collections writes deny through capabilityDenied, outside the proxy.
  // A declared but unapproved capability told the operator to edit the
  // manifest that already declared it (2026-12-23, six extensions' actions).
  it('an unloaded extension holds nothing', () => {
    gateInternals('gone-ext', fakeInternals(), ['data:write']);
    expect(holdsCapability('gone-ext', 'data:write')).toBe(true);
    forgetCapabilities('gone-ext');
    expect(holdsCapability('gone-ext', 'data:write')).toBe(false);
  });

  it('host code denies as the gate does: approve when declared, declare when not', () => {
    gateInternals('pending-ext', fakeInternals(), [], ['data:write']);
    expect(capabilityDenied('pending-ext', 'data:write', 'createRecord').message).toContain(
      'approve-capabilities',
    );
    gateInternals('undeclared-ext', fakeInternals(), []);
    expect(capabilityDenied('undeclared-ext', 'data:write', 'createRecord').message).toContain(
      'Add it to "permissions" in manifest.json',
    );
  });
});

describe('capability vocabulary', () => {
  it('accepts every declared capability', () => {
    for (const c of CAPABILITIES) expect(isKnownCapability(c)).toBe(true);
  });

  it('accepts net:<host> and extracts the hosts', () => {
    expect(isKnownCapability('net:api.stripe.com')).toBe(true);
    expect(isKnownCapability('net:*.example.com:8443')).toBe(true);
    expect(declaredNetHosts(['secrets', 'net:a.com', 'net:b.com:443'])).toEqual([
      'a.com',
      'b.com:443',
    ]);
  });

  it('rejects an unknown or malformed value', () => {
    for (const bad of ['', 'db-admin', 'secrets ', 'net:', 'net:has space', 'arbitrary']) {
      expect(isKnownCapability(bad)).toBe(false);
    }
  });

  it('still accepts the legacy labels the catalogue already declares', () => {
    // 55 manifests declare `database`. Rejecting it would fail every one of
    // them on load for no security gain — it grants nothing either way.
    for (const legacy of ['database', 'settings', 'network']) {
      expect(isKnownCapability(legacy)).toBe(true);
      expect(isLegacyLabel(legacy)).toBe(true);
    }
  });

  it('grants nothing for a legacy label', () => {
    const g = gateInternals('ai', fakeInternals(), ['database', 'settings', 'network']);
    expect(() => g.decryptSecret()).toThrow(CapabilityDeniedError);
    expect(() => g.enqueueDDLJob()).toThrow(CapabilityDeniedError);
  });

  it('no longer knows `storage`: it handed the instance S3 keys (v2 entry 5)', () => {
    expect(isKnownCapability('storage')).toBe(false);
    expect(isLegacyLabel('storage')).toBe(false);
    expect(CAPABILITIES as readonly string[]).not.toContain('storage');
  });

  it('has a contract version to pin against', () => {
    expect(CAPABILITY_CONTRACT_VERSION).toBeGreaterThan(0);
  });
});

describe('INTERNALS_CAPABILITY coverage', () => {
  it('maps every member to a capability that exists', () => {
    for (const [member, cap] of Object.entries(INTERNALS_CAPABILITY)) {
      expect(CAPABILITIES).toContain(cap);
      expect(member.length).toBeGreaterThan(0);
    }
  });

  it('gates the members that carry real authority', () => {
    // This list is the point of the contract. If someone removes an entry, the
    // capability stops being enforced silently — exactly how hasCapability died.
    for (const member of [
      'decryptSecret',
      'encryptSecret',
      'exportUserData',
      'enqueueDDLJob',
      'runEdgeFunction',
      'sendNotification',
      'generatePDFAsync',
      'extensionRegistry',
    ]) {
      expect(INTERNALS_CAPABILITY[member]).toBeTruthy();
    }
  });

  it('retired deleteUser: no member deletes an account (ADR 0046)', () => {
    // It deleted whichever user id the extension named; erasing one's own
    // account is the subject's re-authenticated `DELETE /api/me`.
    expect('deleteUser' in buildExtensionInternals()).toBe(false);
    expect(INTERNALS_CAPABILITY.deleteUser).toBeUndefined();
  });

  it('retired createBetterAuthSession: no member opens a session for a user id (ADR 0039)', () => {
    // It signed in whichever user id the extension named; `host.identity.signIn`
    // takes who signed in at the provider and finds the account itself.
    expect('createBetterAuthSession' in buildExtensionInternals()).toBe(false);
    expect(INTERNALS_CAPABILITY.createBetterAuthSession).toBeUndefined();
  });

  it('retired moveToTrash: no member trashes a file past the caller rule (ADR 0034 Q2)', () => {
    // It trashed any file of the running tenant, whoever called; deletion is
    // `/api/storage` (or a route's `host.files`) under `mayDeleteFile`.
    expect('moveToTrash' in buildExtensionInternals()).toBe(false);
    expect(INTERNALS_CAPABILITY.moveToTrash).toBeUndefined();
  });
});
