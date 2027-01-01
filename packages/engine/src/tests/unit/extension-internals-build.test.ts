/**
 * What `buildExtensionInternals` has is what a host call uses. A member nobody
 * reaches is authority nobody reviews: about 25 had outlived the inline model.
 */
import { expect, it } from 'bun:test';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';

it('the bag has the six members host calls use, and no other', () => {
  expect(Object.keys(buildExtensionInternals()).sort()).toEqual([
    'createRecord',
    'deleteRecord',
    'enqueue',
    'listRecords',
    'readRecord',
    'updateRecord',
  ]);
});
