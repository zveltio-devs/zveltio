/// <reference types="bun-types" />
/**
 * PDF worker: runs `renderPdf` in a thread of its own.
 *
 * Receives `{ type: 'generate', html, options }`; answers `{ type: 'result', buffer }`
 * or `{ type: 'error', message }`.
 *
 * `bun build --compile` does not bundle the file a `new Worker(url)` names, so in the
 * released binary the worker's path led nowhere and every PDF failed. A module reached
 * only through `import()` is a chunk of its own in a `--splitting` build, though, and
 * that chunk is a file a worker can start from: the pool imports this module for its
 * `url`, and starts its workers there. On the main thread it does nothing else, and
 * loads neither pdf-lib nor the fonts.
 */

export const url = import.meta.url;

if (!Bun.isMainThread) {
  self.onmessage = async (event: MessageEvent) => {
    const msg = event.data as { type: string; html: string; options?: Record<string, unknown> };
    if (msg.type !== 'generate') return;
    try {
      const { renderPdf } = await import('./pdf-render.js');
      const { buffer } = await renderPdf(msg.html, msg.options);
      self.postMessage({ type: 'result', buffer }, { transfer: [buffer] });
    } catch (err) {
      self.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : 'PDF generation failed',
      });
    }
  };
}
