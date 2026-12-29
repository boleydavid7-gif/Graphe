# Word-class editing and refinement plan

One order of work for the November–December requests: everyday Word features,
the six-part functional and visual refinement, larger files, and saving to the
person's cloud drives from ProairetOS. An item is "done" only when it is
implemented in Rust where it concerns the document, tested, and usable in the
app. Everything else is not supported yet and must not be presented as such.

## Rules for every step

- Rust stays authoritative for structure, formatting, editing, layout and pages.
- Each document feature ships complete: model and validation, native file
  version, undo/redo, layout, editor controls, PDF, DOCX and ODT, and a clear
  notice where a format cannot hold it. Content not understood is preserved.
- The existing PDF export stays until its replacement passes the same checks.
- Built on a branch, checked, and merged to `main` with the owner's approval,
  since a push to `main` publishes writer.proairetos.com.

## Order

1. **Large-document speed, first part — done on `feature/word-refinement-1`.**
   Unchanged paragraphs are not shaped again; the page receives only changed
   pages; documents over eight pages draw only pages near the viewport.
   Text color is available in the ribbon and formatting details.
2. **Save to OneDrive, Google Drive and Dropbox from ProairetOS — built on
   `feature/cloud-files`.** Inside ProairetOS, Save writes back to the file a
   document came from and asks where the first time; ProairetOS checks that the
   file has not changed and does the reading and writing, so this site never
   holds a drive's sign-in. The standalone site saves to the device and exports,
   as before. Files up to 10 MiB and pictures up to 8 MiB open.
3. **Everyday writing.** Highlight, strikethrough, superscript and subscript; tab
   stops; pasting with formatting; format painter; print.
4. **Navigator, formatting panel and workspace.** Headings, page thumbnails and
   search results on the left with the current position marked; Text, Paragraph,
   Page, Table and Image sections on the right; remembered sizes; bottom sheets
   on phones; rulers and margin guides; focus mode; status bar.
5. **Ribbon.** Grouped commands, overflow menus, contextual table and image
   tools, gliding tab indicator, tooltips with shortcuts, separate phone controls.
6. **Page furniture.** Headers, footers and page numbers; then footnotes and
   endnotes; then tables of contents.
7. **Styles and tables.** Create and change named paragraph and character
   styles; merged cells, repeated header rows, dragged row and column sizes;
   nested tables last.
8. **PDF with real text.** Embedded, subsetted fonts; selectable Unicode text;
   links, bookmarks and structure; checked in several independent PDF readers.
   No PDF/A or PDF/UA claim without independent verification.
9. **Large-document speed, second part.** Pagination that restarts at the edited
   paragraph; an input layer that does not hold the whole document; a layout
   response limit that no longer decides how long a document can be.
10. **Reviewing.** Comments, then tracked changes.

## Measurements for step 1

Release WASM in Node 22 on the development container, synthetic text, twelve
keys per case. "Key" is layout, transfer and JSON parsing after the edit itself;
it excludes React, drawing and the edit command. Compare within the table only.

| Pages | Typing at | Key p50 before | Key p50 after | First response before / after |
| --- | --- | --- | --- | --- |
| 10 | end | 127 ms | 13 ms | 6.1 / 3.0 MB |
| 42 | end | 446 ms | 44 ms | 21.3 / 10.5 MB |
| 42 | start | 453 ms | 46 ms | 21.3 / 10.5 MB |
| 69 | end | refused (over 32 MiB) | 71 ms | — / 16.7 MB |

The whole path in Chromium (`benchmark-editor.mjs --mode browser --paragraphs 315
--samples 10`, both builds on the same machine, 42 pages):

| | Before | After |
| --- | --- | --- |
| Key to updated page, p50 / p95 | 450 / 519 ms | 74 / 77 ms |
| Pasting the whole document | 2.5 s | 0.9 s |
| Browser page memory (embedder heap) | 374 MB | 31 MB |
| Page elements | 251,398 | 17,812 |

An edit that adds or removes a line moves every later line, so its pages are all
sent again: the slowest key was 114 ms at 42 pages and 266 ms at 69.

## Measurements for step 2

Release WASM in Node 22 on the development container, pictures of random noise
(the worst case for size):

| Document | Typing | Autosave bytes | Open Word file | Engine memory after |
| --- | --- | --- | --- | --- |
| One 12-megapixel, 4.4 MB picture | under 1 ms | 11.7 MB in 34 ms | 1.0 s | 292 MB |
| Three pictures, 9.3 MB Word file | 1 ms | 24.9 MB in 72 ms | 1.5 s | 414 MB |

Checking the size limit no longer encodes pictures on every edit. Above 4 MiB,
autosave waits four times longer (3 s after typing, 20 s at most); Save and
leaving the page do not wait. A phone's memory near these limits is not measured.

## Limits that remain

- All pictures in a document together: 16 megapixels and 16 MiB. Two photos
  straight from a phone's camera can exceed it.
- Google Drive offers no conditional write: a change made in the moment between
  the check and the save is not caught. OneDrive's check has not been tried
  against the live service. All three drives keep earlier versions.
- Closing a ProairetOS session window from its frame does not ask about changes
  not yet saved to the drive; the document stays in this device's library.

- 200,000 characters, 2,000 paragraphs, 20 undo steps, 10 MiB files, 8 MiB pictures.
- The hidden input layer still holds every paragraph, and pagination still runs
  over the whole document, so typing cost still grows with length.
- Page preview still draws every page.
