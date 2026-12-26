import { describe, expect, it } from 'bun:test';
import {
  type Block,
  SECTION_MAX_DEPTH,
  resolveSections,
  sectionIds,
  validateBlocks,
  validateSection,
} from '../page/index.js';

const A = '5d6b7c1e-0000-4000-8000-00000000000a';
const B = '5d6b7c1e-0000-4000-8000-00000000000b';
const ref = (section_id: unknown): Block => ({ id: 'r', type: 'section', content: { section_id } });
const box = (...children: Block[]): Block => ({
  id: 'c',
  type: 'container',
  content: { children },
});
const text: Block = { id: 't', type: 'heading', content: { text: 'Hi' } };

describe('sectionIds', () => {
  it('names each section once, at any depth, and only by an id', () => {
    expect(sectionIds([ref(A), box(ref(B), box(ref(A))), ref('../x'), ref(undefined)])).toEqual([
      A,
      B,
    ]);
  });
});

describe('resolveSections', () => {
  it('puts the blocks in, keeps the place, and leaves out a section it was not given', () => {
    const page = [ref(A), box(ref(B), text)];
    const out = resolveSections(page, { [A]: [text] });
    expect(out).toEqual([
      { ...ref(A), content: { section_id: A, children: [text] } } as Block,
      box(text),
    ]);
    // The stored page still holds the reference alone.
    expect(page[0]).toEqual(ref(A));
  });

  it('does not follow a section inside a section', () => {
    const [out] = resolveSections([ref(A)], { [A]: [ref(A)] });
    expect(out?.content.children).toEqual([ref(A)]);
  });
});

describe('the structural check', () => {
  it('takes a section by its id and no blocks of its own', () => {
    expect(validateBlocks([ref(A)])).toEqual([]);
    expect(validateBlocks([ref('x')], '/blocks')).toMatchObject([
      { pointer: '/blocks/0/content/section_id', code: 'invalid_section' },
    ]);
    expect(validateBlocks([{ id: 'r', type: 'section' }])).toMatchObject([
      { code: 'invalid_section' },
    ]);
    const copy = resolveSections([ref(A)], { [A]: [text] });
    expect(validateBlocks(copy)).toMatchObject([{ code: 'misplaced_children' }]);
  });

  it('a section holds no other section and nests only so deep', () => {
    expect(validateSection([box(ref(A))], '/blocks')).toMatchObject([
      { pointer: '/blocks/0/content/children/0/type', code: 'nested_section' },
    ]);
    let deep: Block = text;
    for (let i = 1; i < SECTION_MAX_DEPTH; i++) deep = box(deep);
    expect(validateSection([deep])).toEqual([]);
    expect(validateSection([box(deep)])).toMatchObject([{ code: 'too_deep' }]);
  });
});
