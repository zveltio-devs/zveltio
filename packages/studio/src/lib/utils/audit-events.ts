import { m } from '#lib/i18n.svelte.js';

// Audit rows are written with internal identifiers — `god_action`,
// `settings.changed`. Printed raw they read as "god action", which is a name
// from the codebase rather than anything an operator recognises. Keyed to the
// catalogue, not to English literals, so the label follows the interface
// language; a type without one falls back to a humanising pass.
const EVENT_LABELS: Record<string, () => string> = {
  god_action: m['audit.event.ownerOverride'],
  'god_mode.used': m['audit.event.ownerOverride'],
  'settings.changed': m['audit.event.settingsChanged'],
  'user.created': m['audit.event.userCreated'],
  'user.deleted': m['audit.event.userDeleted'],
  'user.profile_updated': m['audit.event.userUpdated'],
  'user.role_changed': m['audit.event.roleChanged'],
  'user.invited': m['audit.event.userInvited'],
  'user.banned': m['audit.event.userBlocked'],
  'user.address_confirmed': m['audit.event.userAddressConfirmed'],
  'user.recovered_by_mail': m['audit.event.userRecoveredByMail'],
  'user.unbanned': m['audit.event.userUnblocked'],
  'auth.login_success': m['audit.event.signedIn'],
  'auth.login_failed': m['audit.event.signInFailed'],
  'auth.logout': m['audit.event.signedOut'],
  'auth.factor_changed': m['audit.event.factorChanged'],
  'collection.created': m['audit.event.collectionCreated'],
  'collection.deleted': m['audit.event.collectionDeleted'],
  'permission.granted': m['audit.event.permissionGranted'],
  'permission.revoked': m['audit.event.permissionRevoked'],
  'api_key.created': m['audit.event.apiKeyCreated'],
  'api_key.revoked': m['audit.event.apiKeyRevoked'],
};

/** The types the event filter offers: the ones with a label, one per label. */
export const EVENT_TYPES = Object.keys(EVENT_LABELS).filter((t) => t !== 'god_mode.used');

export function eventLabel(type: string): string {
  const known = Object.hasOwn(EVENT_LABELS, type) ? EVENT_LABELS[type] : undefined;
  if (known) return known();
  const words = type.replace(/[._]/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
