import { describe, expect, it } from 'bun:test';
import { SHARED_MESSAGE_KEYS } from '@zveltio/sdk/validate';

describe('shared vocabulary', () => {
  it('carries the generic keys extensions actually reuse', () => {
    for (const k of ['common.save', 'common.cancel', 'common.col.status', 'ext.confirmDelete']) {
      expect(SHARED_MESSAGE_KEYS.has(k)).toBe(true);
    }
  });

  it('does not bless core page-specific keys', () => {
    // Borrowing `insights.title` couples an extension to a core page it does
    // not own; the validator should report it, not accept it.
    for (const k of ['insights.title', 'rls.allCollectionsOpt', 'nav.collections']) {
      expect(SHARED_MESSAGE_KEYS.has(k)).toBe(false);
    }
  });
});
