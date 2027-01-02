/** Draws a read view on the server with `@zveltio/vue`, for the proof in `sdk-react/scripts`. */
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import type { Loaded, ViewHost } from '@zveltio/sdk/view/reader';
import { ViewRenderer } from '../src/view.tsx';

export const drawWithVue = (node: Loaded, host: ViewHost): Promise<string> =>
  renderToString(createSSRApp(() => h(ViewRenderer, { node, host })));
