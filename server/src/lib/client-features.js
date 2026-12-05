import { validVersion, isOlderVersion } from './update-version.js';

/** First client release that loads diagnostics and day sessions on demand. */
export const LEAN_CLIENT_VERSION = '1.2.25';

/**
 * Clients that ask for it (lean=1) or report a release at least as new as
 * LEAN_CLIENT_VERSION get the lean employee payload. Missing or older versions
 * keep receiving the legacy payload.
 */
export function isLeanClient(request) {
  if (new URL(request.url).searchParams.get('lean') === '1') return true;
  const version = request.headers.get('x-chronexa-version');
  return validVersion(version) && !isOlderVersion(version, LEAN_CLIENT_VERSION);
}

/** Query options for employeeDetail shared by the admin and self-history routes. */
export function detailOptions(request) {
  const query = new URL(request.url).searchParams;
  const lean = isLeanClient(request);
  const options = { month: query.get('month') || undefined };
  if (lean && query.get('day')) { options.day = query.get('day'); options.cursor = query.get('cursor') || 0; options.limit = query.get('limit') || 100; }
  else if (lean && query.get('summary') === '1') { options.summary = true; options.known = query.get('known') || null; }
  return { lean, options };
}
