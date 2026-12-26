/** The kit's step-up dialog takes a code: the browser checks its pattern before the form is sent. */
import { render, screen } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import StepUpDialog from '@zveltio/ui/StepUpDialog.svelte';
import { stepUpLabels } from './step-up.svelte.js';

it('accepts six digits, and nothing shorter', async () => {
  render(StepUpDialog, {
    props: {
      stepUp: { pending: { action: 'a', method: 'totp', totp: true } },
      labels: stepUpLabels,
    } as never,
  });
  const code = screen.getByLabelText('Code from your authenticator app') as HTMLInputElement;
  expect(new RegExp(`^(?:${code.pattern})$`, 'v').test('123456')).toBe(true);
  expect(new RegExp(`^(?:${code.pattern})$`, 'v').test('1234')).toBe(false);
});
