import { describe, expect, it } from 'vitest';
import { applyLayoutUpdate } from './layoutUpdate';
import type { LayoutPage, LayoutUpdate } from './types';

const page = (number: number) => ({ number, sectionId: 's', width: 10, height: 10,
  contentRect: { x: 0, y: 0, width: 10, height: 10 }, lines: [] }) as LayoutPage;
const outline = (id: number) => ({ id, fontId: 'f', glyphId: id, unitsPerEm: 1000, path: 'M0 0Z' });
function update(revision: string, baseRevision: string | null, pages: (LayoutPage | null)[],
  ids: number[], retainedOutlines = 0): LayoutUpdate {
  return { sessionId: 'a', documentId: 'd', revision, baseRevision, retainedOutlines,
    layout: { documentId: 'd', fontCatalogId: 'c', unitsPerPoint: 64, pages, outlines: ids.map(outline), diagnostics: [] } };
}

describe('applyLayoutUpdate', () => {
  const first = applyLayoutUpdate(undefined, update('1', null, [page(1), page(2)], [0, 1]));

  it('keeps the identity of unchanged pages and outlines', () => {
    const next = applyLayoutUpdate(first, update('2', '1', [null, page(2)], [], 2));
    expect(next.layout.pages[0]).toBe(first.layout.pages[0]);
    expect(next.layout.pages[1]).not.toBe(first.layout.pages[1]);
    expect(next.layout.outlines).toBe(first.layout.outlines);
  });

  it('adds outlines and follows added or removed pages', () => {
    const longer = applyLayoutUpdate(first, update('2', '1', [null, null, page(3)], [2], 2));
    expect(longer.layout.pages.map((value) => value.number)).toEqual([1, 2, 3]);
    expect(longer.layout.outlines.map((value) => value.id)).toEqual([0, 1, 2]);
    expect(applyLayoutUpdate(longer, update('3', '2', [null], [], 3)).layout.pages).toHaveLength(1);
  });

  it('refuses changes to a layout it does not hold', () => {
    expect(() => applyLayoutUpdate(undefined, update('2', '1', [null], [], 2))).toThrow();
    expect(() => applyLayoutUpdate(first, update('3', '2', [null], [], 2))).toThrow();
    expect(() => applyLayoutUpdate(first, update('2', '1', [null, null, null], [], 2))).toThrow();
  });
});
