/**
 * Screens that need code (ADR 0042 decision 9): front-end packages Studio
 * ships, each drawn instead of one extension view, named by the view's `id`.
 *
 * The extension knows nothing of them: it ships its view, which every other
 * front end draws, and Studio draws the view too when no screen is listed for
 * it. A screen gets the view's parameters (`$param`) and nothing else; it
 * reaches data only through the SDK calls every view uses, as the user.
 */
import type { Component } from 'svelte';
import PagesBuilderScreen from '#lib/PagesBuilderScreen.svelte';
import TraceabilityScannerScreen from '#lib/TraceabilityScannerScreen.svelte';

export type CodeScreen = Component<{ params: Record<string, string> }>;

/** Keyed by extension and view id: a screen answers only its own extension's view. */
const SCREENS = new Map<string, CodeScreen>([
  // content/pages: the block canvas over `pages.blocks` (`@zveltio/page-builder`,
  // ADR 0077); its fallback is a form.
  ['content/pages pages.builder', PagesBuilderScreen],
  // operations/traceability: the floor scanner with the device's camera; its
  // fallback is a form per action.
  ['operations/traceability traceability.scanner', TraceabilityScannerScreen],
]);

/** The screen Studio draws instead of `viewId` of `extension`, if any. */
export function codeScreen(extension: string, viewId: string | undefined): CodeScreen | undefined {
  return viewId ? SCREENS.get(`${extension} ${viewId}`) : undefined;
}
