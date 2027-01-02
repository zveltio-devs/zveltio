/**
 * The name a collection gets from what a person calls it. "Lucrări" is `lucrari`,
 * not `lucrri`: a letter's accent goes, the letter stays.
 */
export const slugify = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[_0-9]+|_+$/g, '')
    .slice(0, 59);
