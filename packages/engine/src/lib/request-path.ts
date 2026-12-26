import { problem } from './problem.js';

/**
 * A request path with its `%` escapes decoded. One that is malformed (`/%zz`) is
 * the caller's mistake: 400, not the 500 a bare `decodeURIComponent` ends in.
 */
export function decodeRequestPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    throw problem('bad_request', 400, 'The address has a malformed % escape.');
  }
}
