/**
 * `{@attach scrollable}` on a box that scrolls sideways: while its content is
 * wider than it, Tab stops on it, so the arrow keys can move it (WCAG 2.1.1).
 * Otherwise it is no stop at all.
 */
export function scrollable(box: HTMLElement): () => void {
  const measure = () => {
    if (box.scrollWidth > box.clientWidth) box.tabIndex = 0;
    else box.removeAttribute('tabindex');
  };
  const sizes = new ResizeObserver(measure);
  const observe = () => {
    sizes.disconnect();
    sizes.observe(box);
    for (const child of box.children) sizes.observe(child);
  };
  // The content may come after the box, or be another one later.
  const content = new MutationObserver(observe);
  content.observe(box, { childList: true });
  observe();
  return () => {
    sizes.disconnect();
    content.disconnect();
  };
}
