import { expect, it } from 'bun:test';
import { renderTree } from './tenant.js';

it('indents each tenant under its parent; an unlisted parent makes a root', () => {
  const t = (id: string, parent_id: string | null) => ({
    id,
    slug: id,
    name: id.toUpperCase(),
    parent_id,
  });
  expect(
    renderTree([t('b', 'nat'), t('nat', null), t('a', 'nat'), t('a1', 'a'), t('orphan', 'gone')]),
  ).toEqual([
    'nat  NAT  nat',
    '  a  A  a',
    '    a1  A1  a1',
    '  b  B  b',
    'orphan  ORPHAN  orphan',
  ]);
});
