import type { LayoutPage, LayoutUpdate, LayoutView } from './types';

/**
 * Rebuilds a complete layout from Rust's changes. Unchanged pages keep their
 * object identity, which lets React skip them without comparing geometry.
 */
export function applyLayoutUpdate(held: LayoutView | undefined, update: LayoutUpdate): LayoutView {
  const base = update.baseRevision === null ? undefined : held;
  if (update.baseRevision !== null && (!base || base.revision !== update.baseRevision
      || base.sessionId !== update.sessionId || base.documentId !== update.documentId)) {
    throw new Error('The page update does not match the pages on screen. Try again.');
  }
  const pages = update.layout.pages.map((page, index): LayoutPage => {
    const kept = page ?? base?.layout.pages[index];
    if (!kept) throw new Error('The page update is incomplete. Try again.');
    return kept;
  });
  const outlines = update.layout.outlines.length === 0 && base?.layout.outlines.length === update.retainedOutlines
    ? base.layout.outlines
    : [...(base?.layout.outlines.slice(0, update.retainedOutlines) ?? []), ...update.layout.outlines];
  return { sessionId: update.sessionId, revision: update.revision, documentId: update.documentId,
    layout: { ...update.layout, pages, outlines } };
}
