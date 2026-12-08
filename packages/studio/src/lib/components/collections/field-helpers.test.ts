import { describe, expect, it } from 'vitest';
import {
  cellText,
  cleanTranslations,
  choiceLabel,
  collectionLabel,
  collectionSingular,
  fieldDescription,
  fieldLabel,
} from './field-helpers.js';

const state = {
  name: 'ticket_state',
  type: 'enum',
  label: 'State',
  description: 'Where it is',
  options: { values: ['open', 'done'] },
  translations: {
    ro: { label: 'Stare', description: 'Unde e', values: { open: 'Deschis' } },
    'pt-BR': { label: 'Estado' },
    pt: { label: 'Estado (pt)', values: { done: 'Feito' } },
  },
};

describe('ADR 0073 label resolution', () => {
  it('uses translations[locale], then the language part, then the untranslated key', () => {
    expect(fieldLabel(state, 'ro')).toBe('Stare');
    expect(fieldLabel(state, 'ro-MD')).toBe('Stare');
    expect(fieldLabel(state, 'pt-BR')).toBe('Estado');
    expect(fieldLabel(state, 'pt-PT')).toBe('Estado (pt)');
    expect(fieldLabel(state, 'de')).toBe('State');
    expect(fieldLabel(state)).toBe('State');
    expect(fieldLabel({ name: 'due_date', type: 'date' }, 'ro')).toBe('Due Date');
  });

  it('resolves a field description', () => {
    expect(fieldDescription(state, 'ro')).toBe('Unde e');
    expect(fieldDescription(state, 'de')).toBe('Where it is');
    expect(fieldDescription({ name: 'x', type: 'text' }, 'ro')).toBeUndefined();
  });

  it('resolves a choice label and keeps the stored value as the fallback', () => {
    expect(choiceLabel(state, 'open', 'ro')).toBe('Deschis');
    expect(choiceLabel(state, 'done', 'ro')).toBe('done');
    expect(choiceLabel(state, 'done', 'pt-BR')).toBe('Feito');
    expect(choiceLabel(state, 'open', 'de')).toBe('open');
    expect(choiceLabel(undefined, 'open', 'ro', 'Open')).toBe('Open');
  });

  it('shows an enum cell by its label, other cells as before', () => {
    expect(cellText(state, 'open', 'ro')).toBe('Deschis');
    expect(cellText(state, 'closed', 'ro')).toBe('closed');
    expect(cellText({ type: 'text' }, 'open', 'ro')).toBe('open');
  });

  it('resolves a collection name and singular name', () => {
    const c = {
      name: 'tickets',
      display_name: 'Tickets',
      translations: { ro: { displayName: 'Tichete', singularName: 'Tichet' } },
    };
    expect(collectionLabel(c, 'ro')).toBe('Tichete');
    expect(collectionLabel(c, 'de')).toBe('Tickets');
    expect(collectionLabel({ name: 'x' }, 'ro')).toBe('x');
    expect(collectionSingular(c, 'ro')).toBe('Tichet');
    expect(collectionSingular(c, 'de')).toBe('Tickets');
  });
});

describe('cleanTranslations', () => {
  it('drops empty texts and locales', () => {
    expect(
      cleanTranslations({
        ro: { displayName: 'Tichete', singularName: ' ', description: '' },
        de: { displayName: '' },
      }),
    ).toEqual({ ro: { displayName: 'Tichete' } });
  });
});
