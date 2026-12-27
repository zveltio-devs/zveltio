import { render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import LocaleSwitcher from './LocaleSwitcher.svelte';

describe('the language list', () => {
  it.each([false, true])(
    'sets apart the languages nobody has checked (collapsed: %s)',
    (collapsed) => {
      const { container } = render(LocaleSwitcher, { collapsed });
      const values = (selector: string) =>
        [...container.querySelectorAll<HTMLOptionElement>(selector)].map((o) => o.value);
      expect(values('select > option')).toEqual(['en', 'ro']);
      expect(values('optgroup > option')).toEqual(['fr', 'de', 'es', 'it', 'pl', 'nl', 'hu']);
      expect(container.querySelector('optgroup')?.label).toBe('Not checked by a person yet');
    },
  );
});
