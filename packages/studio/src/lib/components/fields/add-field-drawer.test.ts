import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPERATOR_FIELD_PREFIX } from '@zveltio/sdk/extension';

/**
 * The drawer stays in the DOM when closed — it animates rather than unmounting.
 * `aria-hidden` alone hides it from a screen reader while leaving every input
 * in the tab order, which is the one combination the ARIA spec forbids: a
 * keyboard user tabs into a form nobody can see.
 */
import AddFieldDrawer from './AddFieldDrawer.svelte';

const props = (open: boolean) => ({
  open,
  fieldTypes: [{ type: 'text', label: 'Text', category: 'text' }],
  allCollections: [],
  collectionName: 'orders',
  onsave: vi.fn(),
});

afterEach(cleanup);

describe('AddFieldDrawer', () => {
  it('takes its controls out of the tab order while it is closed', () => {
    const { container } = render(AddFieldDrawer, { props: props(false) });
    const root = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(root.hasAttribute('inert')).toBe(true);
  });

  it('is reachable again once open', () => {
    const { container } = render(AddFieldDrawer, { props: props(true) });
    const root = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(root.hasAttribute('inert')).toBe(false);
  });
});

/**
 * Open, it says `aria-modal="true"`, so the keyboard has to treat it as one: it
 * had no Escape at all, left focus on the button behind the backdrop that opened
 * it, and carried no accessible name.
 */
describe('AddFieldDrawer as a modal dialog', () => {
  // Focusable filters drop elements with a null offsetParent, which jsdom
  // reports for everything — see Modal.test.ts.
  const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  beforeEach(() =>
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement;
      },
    }),
  );
  afterEach(() => {
    if (desc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', desc);
  });

  it('is named by its heading', () => {
    const { getByRole } = render(AddFieldDrawer, { props: props(true) });
    expect(getByRole('dialog')).toHaveAccessibleName(/add field/i);
  });

  it('moves focus into the drawer when open', async () => {
    const { getByRole } = render(AddFieldDrawer, { props: props(true) });
    const dialog = getByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it('closes on Escape', async () => {
    const { getByRole } = render(AddFieldDrawer, { props: props(true) });
    const dialog = getByRole('dialog');
    await fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(dialog).toHaveAttribute('aria-hidden', 'true'));
  });

  it('does not take Escape or focus while closed', async () => {
    const before = document.activeElement;
    render(AddFieldDrawer, { props: props(false) });
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(before);
  });
});

/**
 * A collection an extension owns takes only the operator's fields, named with
 * the prefix (ADR 0012 amendment 2). The drawer shows it fixed in front of the
 * name and sends it; the engine never adds it, so a client gets back its name.
 */
describe('AddFieldDrawer on an extension-owned collection', () => {
  it('shows the prefix fixed and sends it in front of the typed name', async () => {
    const onsave = vi.fn().mockResolvedValue(undefined);
    const { container, getByText } = render(AddFieldDrawer, {
      props: { ...props(true), ownerExtension: 'crm', onsave },
    });
    expect(getByText(OPERATOR_FIELD_PREFIX)).toBeTruthy();
    const input = container.querySelector('#afd_name') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'note' } });
    await fireEvent.click(container.querySelector('.btn-primary') as HTMLElement);
    await waitFor(() => expect(onsave).toHaveBeenCalled());
    expect(onsave.mock.calls[0]![0]).toMatchObject({ name: `${OPERATOR_FIELD_PREFIX}note` });
  });

  it('adds nothing in front on a collection nobody owns', async () => {
    const onsave = vi.fn().mockResolvedValue(undefined);
    const { container } = render(AddFieldDrawer, { props: { ...props(true), onsave } });
    const input = container.querySelector('#afd_name') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'note' } });
    await fireEvent.click(container.querySelector('.btn-primary') as HTMLElement);
    await waitFor(() => expect(onsave).toHaveBeenCalled());
    expect(onsave.mock.calls[0]![0]).toMatchObject({ name: 'note' });
  });
});

/** A vector column's size is fixed when it is created, so the form has to ask (ADR 0082). */
describe('AddFieldDrawer on a vector field', () => {
  const vector = { type: 'vector', label: 'Vector Embedding', category: 'special' };
  async function mount() {
    const onsave = vi.fn().mockResolvedValue(undefined);
    const base = props(true);
    const view = render(AddFieldDrawer, {
      props: { ...base, fieldTypes: [...base.fieldTypes, vector], onsave },
    });
    await fireEvent.input(view.getByLabelText(/Field name/), { target: { value: 'embedding' } });
    await fireEvent.click(view.getByText('Special'));
    const add = () => fireEvent.click(view.container.querySelector('.btn-primary') as HTMLElement);
    const size = (value: string) =>
      fireEvent.input(view.getByLabelText('Dimensions'), { target: { value } });
    return { ...view, onsave, add, size };
  }

  it('sends the size', async () => {
    const { onsave, add, size } = await mount();
    await size('768');
    await add();
    await waitFor(() => expect(onsave).toHaveBeenCalled());
    expect(onsave.mock.calls[0]![0]).toMatchObject({
      type: 'vector',
      options: { dimensions: 768 },
    });
  });

  it('leaves the default to the engine when empty', async () => {
    const { onsave, add } = await mount();
    await add();
    await waitFor(() => expect(onsave).toHaveBeenCalled());
    expect(onsave.mock.calls[0]![0].options).toBeUndefined();
  });

  it.each(['0', '1.5', '16001'])('refuses %s before asking the engine', async (value) => {
    const { onsave, add, size, findByText } = await mount();
    await size(value);
    await add();
    await findByText(/whole number from 1 to 16000/);
    expect(onsave).not.toHaveBeenCalled();
  });
});

/** ADR 0089: the formula is what the field is, and the engine works its value out. */
describe('AddFieldDrawer for a computed field', () => {
  it('asks for a formula and what it gives, and never for a required value', async () => {
    const onsave = vi.fn(async (_: Record<string, unknown>) => {});
    const { container, getByRole } = render(AddFieldDrawer, {
      props: {
        ...props(true),
        fieldTypes: [{ type: 'computed', label: 'Computed', category: 'text' }],
        onsave,
      },
    });
    const q = <T extends HTMLElement>(s: string) => container.querySelector(s) as T;
    await waitFor(() => expect(q('#afd_formula')).toBeTruthy());
    await fireEvent.input(q('#afd_name'), { target: { value: 'total' } });
    const add = getByRole('button', { name: /add field/i });
    await fireEvent.click(add);
    expect(onsave).not.toHaveBeenCalled();

    await fireEvent.input(q('#afd_formula'), { target: { value: ' qty * price ' } });
    await fireEvent.click(add);
    await waitFor(() => expect(onsave).toHaveBeenCalled());
    expect(onsave.mock.calls[0]?.[0]).toMatchObject({
      type: 'computed',
      required: false,
      options: { expression: 'qty * price', result: 'number' },
    });
    expect(q('.checkbox-error')).toBeNull();
  });
});
