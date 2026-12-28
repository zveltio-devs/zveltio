/**
 * hello-ext — the smallest extension that loads: an engine module with
 * nothing in it. The harness tests install it, or take its manifest and write
 * a module of their own beside it. `engine/index.js` is this file by hand.
 */
import type { ZveltioExtension } from '@zveltio/sdk/extension';

const extension: ZveltioExtension = {};

export default extension;
