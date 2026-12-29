use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use office_core::{
    Alignment, Block, CharacterFormat, Document, GraphemeOffset, HalfPoints, ImageAlignment,
    LineSpacing, ListKind, PageMargins, PageSize, Paragraph, Table, TextColor, TextCoordinates,
    Twips, Underline,
};
use parley::{
    AlignmentOptions, FontContext, FontFamily, FontStyle, FontWeight, LayoutContext,
    PositionedLayoutItem, StyleProperty,
    fontique::{Collection, CollectionOptions},
};
use skrifa::{
    FontRef, MetadataProvider,
    instance::{LocationRef, NormalizedCoord, Size},
    outline::{DrawSettings, OutlinePen},
};

use crate::{
    Caret, CaretAffinity, Decoration, DocumentLayout, GlyphOutline, ImageLayout, LayoutDiagnostic,
    LayoutError, LayoutOptions, LineLayout, PageLayout, PositionedGlyph, Rect,
    ResolvedParagraphStyle, TableCellLayout, TextRange, UNITS_PER_POINT, overlay_character,
    resolve_paragraph_style,
};

const MAX_TEXT_BYTES: usize = 200_000;
const MAX_GLYPHS: usize = 200_000;
const MAX_LINES: usize = 20_000;
const MAX_PAGES: usize = 512;
const MAX_IMAGES: usize = 256;
const MAX_OUTLINES: usize = 20_000;
const MAX_PATH_BYTES: usize = 16 * 1024 * 1024;
const MAX_LABEL_BYTES: usize = 1024;
const MAX_FAMILY_BYTES: usize = 256;
const MAX_TWIPS: i32 = 144_000;
const MAX_HALF_POINTS: u32 = 1024;

struct ShapeSink<'a> {
    output: &'a mut DocumentLayout,
    cache: &'a mut OutlineCache,
    glyph_count: &'a mut usize,
}

struct TablePlacement<'a> {
    section_id: &'a str,
    page_width: i64,
    page_height: i64,
    area: Rect,
    cursor: &'a mut i64,
    previous_after: &'a mut i64,
    line_count: &'a mut usize,
}

/// A reusable native/WASM shaping context with an immutable pinned font catalog.
///
/// No host fonts or browser measurements are consulted. Requests have fixed
/// resource budgets; failures leave the source model and editing session intact.
pub struct LayoutEngine {
    fonts: Vec<crate::font_catalog::PinnedFont>,
    font_context: FontContext,
    layout_context: LayoutContext<usize>,
    shapes: HashMap<String, CachedShape>,
    generation: u64,
    session_outlines: OutlineCache,
}

/// Every input that can affect a paragraph's shaping, compared exactly.
///
/// Page height, margins and default paragraph spacing affect placement only and
/// are applied after shaping, so they are deliberately not part of this key.
#[derive(PartialEq)]
struct ShapeKey {
    paragraph: Paragraph,
    resolved: ResolvedParagraphStyle,
    area_width: i64,
    marker: Option<String>,
    font_family: String,
    font_size: HalfPoints,
    line_spacing: LineSpacing,
}

/// Paragraph-local lines, before placement, with the outlines they refer to.
struct CachedShape {
    key: ShapeKey,
    generation: u64,
    lines: Vec<LineLayout>,
    /// Referenced outlines in first-use order, with the ordinals used in `lines`.
    outlines: Vec<(u32, Arc<OutlineEntry>)>,
    diagnostics: Vec<LayoutDiagnostic>,
    glyphs: usize,
}

impl LayoutEngine {
    /// Uses the complete pinned catalog without filesystem or network I/O.
    ///
    /// Native targets retain their bundled catalog. WebAssembly requires the
    /// verified external catalog to be atomically installed first; no partial
    /// fonts or host fallback are used while initialization is incomplete.
    pub fn new() -> Result<Self, LayoutError> {
        Self::with_font_catalog(crate::font_catalog::default_catalog()?)
    }

    /// Creates the same shaping context from a complete verified external catalog.
    ///
    /// Font registration order, catalog identity and fallback remain identical
    /// to the native bundled constructor, regardless of arrival order.
    pub fn with_font_catalog(catalog: &crate::VerifiedFontCatalog) -> Result<Self, LayoutError> {
        let mut font_context = FontContext {
            collection: Collection::new(CollectionOptions {
                system_fonts: false,
                shared: false,
            }),
            source_cache: Default::default(),
        };
        let fonts = catalog.fonts.clone();
        for entry in &fonts {
            let registered = font_context
                .collection
                .register_fonts(entry.blob.clone(), None);
            if registered.is_empty() {
                return Err(font_error(
                    entry.id,
                    "font registration produced no usable family",
                ));
            }
        }
        Ok(Self {
            fonts,
            font_context,
            layout_context: LayoutContext::new(),
            shapes: HashMap::new(),
            generation: 0,
            session_outlines: OutlineCache::default(),
        })
    }

    /// Shapes and paginates an immutable model using fixed-point output geometry.
    ///
    /// Shaping of paragraphs unchanged since this engine's previous layout is
    /// reused. The result is identical to one from a newly created engine.
    pub fn layout_document(
        &mut self,
        document: &Document,
        options: &LayoutOptions,
    ) -> Result<DocumentLayout, LayoutError> {
        self.layout_with(document, options, OutlineCache::default())
            .map(|(layout, _)| layout)
    }

    /// Lays out successive revisions with outline ordinals that stay stable.
    ///
    /// Outlines found by earlier calls keep their ordinals and remain listed,
    /// even when no longer used, so pages an edit did not affect compare equal.
    /// Geometry is identical to [`Self::layout_document`]. Call
    /// [`Self::clear_session`] when switching documents.
    pub fn layout_session(
        &mut self,
        document: &Document,
        options: &LayoutOptions,
    ) -> Result<DocumentLayout, LayoutError> {
        let mut outlines = self.session_outlines.clone();
        // Retained but unused outlines must never exhaust a document's budget.
        if outlines.entries.len() > MAX_OUTLINES / 2
            || outlines.total_path_bytes > MAX_PATH_BYTES / 2
        {
            outlines = OutlineCache::default();
        }
        let (layout, outlines) = self.layout_with(document, options, outlines)?;
        self.session_outlines = outlines;
        Ok(layout)
    }

    /// Releases cached paragraph shaping and session outlines, keeping the fonts.
    pub fn clear_session(&mut self) {
        self.shapes = HashMap::new();
        self.session_outlines = OutlineCache::default();
    }

    fn layout_with(
        &mut self,
        document: &Document,
        options: &LayoutOptions,
        mut cache: OutlineCache,
    ) -> Result<(DocumentLayout, OutlineCache), LayoutError> {
        self.generation += 1;
        let result = self.paginate(document, options, &mut cache);
        // Deleted paragraphs leave the cache with the first layout without them.
        let generation = self.generation;
        self.shapes
            .retain(|_, shape| shape.generation == generation);
        let mut layout = result?;
        layout.outlines = cache
            .entries
            .iter()
            .enumerate()
            .map(|(id, entry)| GlyphOutline {
                id: id as u32,
                ..entry.outline.clone()
            })
            .collect();
        Ok((layout, cache))
    }

    fn paginate(
        &mut self,
        document: &Document,
        options: &LayoutOptions,
        cache: &mut OutlineCache,
    ) -> Result<DocumentLayout, LayoutError> {
        preflight(document, options)?;
        let mut output = DocumentLayout {
            document_id: document.id().as_str().into(),
            font_catalog_id: crate::font_catalog_id().into(),
            units_per_point: UNITS_PER_POINT,
            pages: Vec::new(),
            outlines: Vec::new(),
            diagnostics: Vec::new(),
        };
        let mut glyph_count = 0;
        let mut line_count = 0;
        if document.sections().is_empty() {
            let (width, height, area) = geometry(options.page_size, options.page_margins)?;
            output.pages.push(PageLayout {
                number: 1,
                section_id: String::new(),
                width,
                height,
                content_rect: area,
                lines: Vec::new(),
                table_cells: Vec::new(),
                images: Vec::new(),
            });
        }
        for section in document.sections() {
            let properties = section.properties();
            let size = properties
                .and_then(|p| p.page_size)
                .unwrap_or(options.page_size);
            let margins = properties
                .and_then(|p| p.page_margins)
                .unwrap_or(options.page_margins);
            let (page_width, page_height, area) = geometry(size, margins)?;
            push_page(
                &mut output.pages,
                section.id().as_str(),
                page_width,
                page_height,
                area,
            )?;
            let mut cursor = area.y;
            let mut previous_after = 0;
            let mut numbering = 0_usize;
            // Only a neighboring paragraph may be prefetched, so its shaping,
            // outlines and diagnostic budget are charged exactly once.
            let mut prefetched: Option<(String, Vec<LineLayout>)> = None;
            for (block_index, block) in section.blocks().iter().enumerate() {
                let paragraph = match block {
                    Block::Paragraph(paragraph) => paragraph,
                    Block::Image(image) => {
                        numbering = 0;
                        let width = twips(image.width())?;
                        let height = twips(image.height())?;
                        if width <= 0 || height <= 0 {
                            return Err(invalid("image dimensions must be positive"));
                        }
                        if width > area.width || height > area.height {
                            return Err(LayoutError::Unsupported {
                                feature: format!(
                                    "image {} exceeds the usable page area; resize it explicitly",
                                    image.id().as_str()
                                ),
                                paragraph_id: None,
                            });
                        }
                        if cursor + previous_after + height > area.y + area.height {
                            if previous_after > 0 {
                                let paragraph_id = output
                                    .pages
                                    .last()
                                    .and_then(|page| page.lines.last())
                                    .map(|line| line.paragraph_id.clone());
                                diagnostic_entry(
                                    &mut output,
                                    "page_spacing_suppressed",
                                    paragraph_id.as_deref(),
                                    "Paragraph spacing that does not fit before an image is suppressed at the page boundary.".into(),
                                );
                            }
                            if output.pages.last().is_some_and(page_has_content) {
                                push_page(
                                    &mut output.pages,
                                    section.id().as_str(),
                                    page_width,
                                    page_height,
                                    area,
                                )?;
                            }
                            cursor = area.y;
                        } else {
                            cursor += previous_after;
                        }
                        let x = area.x
                            + match image.alignment() {
                                ImageAlignment::Left => 0,
                                ImageAlignment::Center => (area.width - width) / 2,
                                ImageAlignment::Right => area.width - width,
                            };
                        output
                            .pages
                            .last_mut()
                            .expect("section page exists")
                            .images
                            .push(ImageLayout {
                                image_id: image.id().as_str().into(),
                                rect: Rect {
                                    x,
                                    y: cursor,
                                    width,
                                    height,
                                },
                            });
                        cursor += height;
                        // Images have no intrinsic paragraph spacing. Adjacent
                        // paragraph properties supply any requested gap.
                        previous_after = 0;
                        continue;
                    }
                    Block::Table(table) => {
                        numbering = 0;
                        self.place_table(
                            document,
                            table,
                            options,
                            TablePlacement {
                                section_id: section.id().as_str(),
                                page_width,
                                page_height,
                                area,
                                cursor: &mut cursor,
                                previous_after: &mut previous_after,
                                line_count: &mut line_count,
                            },
                            ShapeSink {
                                output: &mut output,
                                cache: &mut *cache,
                                glyph_count: &mut glyph_count,
                            },
                        )?;
                        continue;
                    }
                };
                let marker = match paragraph.list() {
                    Some(ListKind::Bullet) => {
                        numbering = 0;
                        Some("•".to_owned())
                    }
                    Some(ListKind::Numbered) => {
                        numbering += 1;
                        Some(format!("{numbering}."))
                    }
                    None => {
                        numbering = 0;
                        None
                    }
                };
                let resolved = resolve_paragraph_style(document, paragraph);
                let before = twips(resolved.paragraph.spacing_before.unwrap_or(Twips(0)))?;
                let after = twips(
                    resolved
                        .paragraph
                        .spacing_after
                        .unwrap_or(options.spacing_after),
                )?;
                if resolved.paragraph.page_break_before == Some(true)
                    && output.pages.last().is_some_and(page_has_content)
                {
                    push_page(
                        &mut output.pages,
                        section.id().as_str(),
                        page_width,
                        page_height,
                        area,
                    )?;
                    cursor = area.y;
                    previous_after = 0;
                }
                let mut gap = previous_after.max(before);
                let lines = match prefetched.take() {
                    Some((id, lines)) if id == paragraph.id().as_str() => lines,
                    _ => self.shape_paragraph(
                        document,
                        paragraph,
                        options,
                        area.width,
                        marker.as_deref(),
                        ShapeSink {
                            output: &mut output,
                            cache: &mut *cache,
                            glyph_count: &mut glyph_count,
                        },
                    )?,
                };
                let total_height = lines.iter().map(|line| line.height).sum::<i64>();
                // "Keep lines together" is best-effort: paragraphs taller than
                // a whole page follow the existing split-by-line policy.
                let keep_whole = resolved.paragraph.keep_together == Some(true);
                if keep_whole && total_height > area.height {
                    diagnostic(
                        &mut output,
                        "keep_together_too_tall",
                        paragraph,
                        "Paragraph is taller than a usable page; its lines must split.".into(),
                    );
                }
                // Default two-line widow/orphan protection applies to ordinary
                // body paragraphs. A two- or three-line paragraph that fits a
                // fresh page cannot be split without stranding one line.
                // For longer paragraphs, reserve the first two lines before
                // placing any text on the current page. The final two lines
                // are handled below when a continuation boundary is reached.
                let count = lines.len();
                let first_pair = lines.iter().take(2).map(|line| line.height).sum::<i64>();
                let last_pair = lines
                    .iter()
                    .rev()
                    .take(2)
                    .map(|line| line.height)
                    .sum::<i64>();
                let keep_short = (2..=3).contains(&count) && total_height <= area.height;
                let mut required = if (keep_whole || keep_short) && total_height <= area.height {
                    total_height
                } else if count >= 4 && first_pair <= area.height {
                    first_pair
                } else {
                    0
                };
                if resolved.paragraph.keep_with_next == Some(true)
                    && total_height <= area.height
                    && let Some(Block::Paragraph(next)) = section.blocks().get(block_index + 1)
                {
                    let next_resolved = resolve_paragraph_style(document, next);
                    if next_resolved.paragraph.page_break_before != Some(true) {
                        let next_marker = match next.list() {
                            Some(ListKind::Bullet) => Some("•".to_owned()),
                            Some(ListKind::Numbered) => Some(format!("{}.", numbering + 1)),
                            None => None,
                        };
                        let next_lines = self.shape_paragraph(
                            document,
                            next,
                            options,
                            area.width,
                            next_marker.as_deref(),
                            ShapeSink {
                                output: &mut output,
                                cache: &mut *cache,
                                glyph_count: &mut glyph_count,
                            },
                        )?;
                        if let Some(next_first) = next_lines.first() {
                            let next_before =
                                twips(next_resolved.paragraph.spacing_before.unwrap_or(Twips(0)))?;
                            let next_gap = after.max(next_before);
                            // A heading's "keep with next" must not put only
                            // one line of a multi-line body paragraph on its
                            // page. Reserve two following lines whenever that
                            // group can fit; single-line paragraphs need one.
                            let next_head = if next_lines.len() >= 2 {
                                next_lines
                                    .iter()
                                    .take(2)
                                    .map(|line| line.height)
                                    .sum::<i64>()
                            } else {
                                next_first.height
                            };
                            let needed = total_height + next_gap + next_head;
                            if needed <= area.height {
                                required = required.max(needed);
                            } else {
                                diagnostic(
                                    &mut output,
                                    "keep_with_next_too_tall",
                                    paragraph,
                                    "This paragraph and the next cannot fit together on one page."
                                        .into(),
                                );
                            }
                        }
                        prefetched = Some((next.id().as_str().to_owned(), next_lines));
                    }
                }
                // Apply forced moves before emitting any of the lines. Suppress
                // leading paragraph spacing at the new page top.
                if required > 0
                    && cursor + gap + required > area.y + area.height
                    && output.pages.last().is_some_and(page_has_content)
                {
                    push_page(
                        &mut output.pages,
                        section.id().as_str(),
                        page_width,
                        page_height,
                        area,
                    )?;
                    cursor = area.y;
                    gap = 0;
                }
                let mut placed_on_page = 0_usize;
                for (index, mut line) in lines.into_iter().enumerate() {
                    line_count += 1;
                    budget("lines", MAX_LINES, line_count)?;
                    if line.height > area.height {
                        return Err(LayoutError::Unsupported {
                            feature: "a line box is taller than the usable page area".into(),
                            paragraph_id: Some(paragraph.id().as_str().into()),
                        });
                    }
                    let line_gap = if index == 0 { gap } else { 0 };
                    // When the remaining two lines fit on a fresh page but
                    // not in the current space, move them together. Earlier
                    // lines must already occupy this page; a short or very
                    // tall paragraph may not admit any legal 2+2 split.
                    if count >= 4
                        && index + 2 == count
                        && placed_on_page >= 2
                        && last_pair <= area.height
                        && cursor + line_gap + last_pair > area.y + area.height
                        && output.pages.last().is_some_and(page_has_content)
                    {
                        push_page(
                            &mut output.pages,
                            section.id().as_str(),
                            page_width,
                            page_height,
                            area,
                        )?;
                        cursor = area.y;
                        placed_on_page = 0;
                    }
                    if cursor + line_gap + line.height > area.y + area.height {
                        if line_gap > 0 {
                            diagnostic(
                                &mut output,
                                "page_spacing_suppressed",
                                paragraph,
                                "Paragraph spacing that does not fit before the first line is suppressed at the page boundary.".into(),
                            );
                        }
                        if output.pages.last().is_some_and(page_has_content) {
                            push_page(
                                &mut output.pages,
                                section.id().as_str(),
                                page_width,
                                page_height,
                                area,
                            )?;
                        }
                        cursor = area.y;
                        placed_on_page = 0;
                    } else {
                        cursor += line_gap;
                    }
                    translate_line(&mut line, area.x, cursor);
                    cursor += line.height;
                    // A page was just created above, so this is an internal invariant.
                    if let Some(page) = output.pages.last_mut() {
                        page.lines.push(line);
                    }
                    placed_on_page += 1;
                }
                previous_after = after;
            }
        }
        Ok(output)
    }

    fn place_table(
        &mut self,
        document: &Document,
        table: &Table,
        options: &LayoutOptions,
        placement: TablePlacement<'_>,
        sink: ShapeSink<'_>,
    ) -> Result<(), LayoutError> {
        let TablePlacement {
            section_id,
            page_width,
            page_height,
            area,
            cursor,
            previous_after,
            line_count,
        } = placement;
        let ShapeSink {
            output,
            cache,
            glyph_count,
        } = sink;
        // Padding is a versioned first-profile layout policy, not model content.
        const PADDING: i64 = 4 * UNITS_PER_POINT;
        let columns = table.rows()[0].cells().len();
        let widths = if let Some(widths) = table.column_widths() {
            let widths = widths
                .iter()
                .map(|&width| twips(width))
                .collect::<Result<Vec<_>, _>>()?;
            if widths.iter().sum::<i64>() > area.width {
                return Err(invalid("table column widths exceed the usable page width"));
            }
            widths
        } else {
            let width = area.width / columns as i64;
            let mut widths = vec![width; columns];
            widths[columns - 1] += area.width - width * columns as i64;
            widths
        };
        if widths.iter().any(|&width| width <= 2 * PADDING) {
            return Err(invalid("table cell padding leaves no positive text width"));
        }
        for row in table.rows() {
            let mut cells = Vec::with_capacity(columns);
            let mut row_height = 0;
            for (cell, &width) in row.cells().iter().zip(&widths) {
                let mut cell_lines = Vec::new();
                let mut cell_cursor = PADDING;
                let mut after = 0;
                let mut numbering = 0_usize;
                for paragraph in cell.paragraphs() {
                    let resolved = resolve_paragraph_style(document, paragraph);
                    if resolved.paragraph.page_break_before == Some(true) {
                        return Err(LayoutError::Unsupported {
                            feature: "page breaks inside table cells require a future row-splitting policy".into(),
                            paragraph_id: Some(paragraph.id().as_str().into()),
                        });
                    }
                    let before = twips(resolved.paragraph.spacing_before.unwrap_or(Twips(0)))?;
                    cell_cursor += after.max(before);
                    after = twips(
                        resolved
                            .paragraph
                            .spacing_after
                            .unwrap_or(options.spacing_after),
                    )?;
                    let marker = match paragraph.list() {
                        Some(ListKind::Bullet) => {
                            numbering = 0;
                            Some("•".to_owned())
                        }
                        Some(ListKind::Numbered) => {
                            numbering += 1;
                            Some(format!("{numbering}."))
                        }
                        None => {
                            numbering = 0;
                            None
                        }
                    };
                    let lines = self.shape_paragraph(
                        document,
                        paragraph,
                        options,
                        width - 2 * PADDING,
                        marker.as_deref(),
                        ShapeSink {
                            output,
                            cache,
                            glyph_count,
                        },
                    )?;
                    for mut line in lines {
                        *line_count += 1;
                        budget("lines", MAX_LINES, *line_count)?;
                        translate_line(&mut line, PADDING, cell_cursor);
                        cell_cursor += line.height;
                        cell_lines.push(line);
                    }
                }
                let height = cell_cursor + after + PADDING;
                row_height = row_height.max(height);
                cells.push((cell, cell_lines));
            }
            if row_height > area.height {
                return Err(LayoutError::Unsupported {
                    feature: "a table row is taller than the usable page area; this profile keeps rows intact".into(),
                    paragraph_id: row.cells().first().and_then(|cell| cell.paragraphs().first())
                        .map(|paragraph| paragraph.id().as_str().into()),
                });
            }
            let gap = *previous_after;
            if *cursor + gap + row_height > area.y + area.height {
                if output.pages.last().is_some_and(page_has_content) {
                    push_page(&mut output.pages, section_id, page_width, page_height, area)?;
                }
                *cursor = area.y;
            } else {
                *cursor += gap;
            }
            let mut x = area.x;
            let page = output.pages.last_mut().expect("section page exists");
            for ((cell, lines), &width) in cells.into_iter().zip(&widths) {
                page.table_cells.push(TableCellLayout {
                    table_id: table.id().as_str().into(),
                    row_id: row.id().as_str().into(),
                    cell_id: cell.id().as_str().into(),
                    rect: Rect {
                        x,
                        y: *cursor,
                        width,
                        height: row_height,
                    },
                    paragraph_ids: cell
                        .paragraphs()
                        .iter()
                        .map(|paragraph| paragraph.id().as_str().into())
                        .collect(),
                });
                for mut line in lines {
                    translate_line(&mut line, x, *cursor);
                    page.lines.push(line);
                }
                x += width;
            }
            *cursor += row_height;
            *previous_after = 0;
        }
        Ok(())
    }

    /// Returns paragraph-local lines, reusing the previous layout's when no
    /// input changed. Budgets and diagnostics are charged either way.
    fn shape_paragraph(
        &mut self,
        document: &Document,
        paragraph: &Paragraph,
        options: &LayoutOptions,
        area_width: i64,
        marker: Option<&str>,
        sink: ShapeSink<'_>,
    ) -> Result<Vec<LineLayout>, LayoutError> {
        let ShapeSink {
            output,
            cache,
            glyph_count,
        } = sink;
        let key = ShapeKey {
            paragraph: paragraph.clone(),
            resolved: resolve_paragraph_style(document, paragraph),
            area_width,
            marker: marker.map(str::to_owned),
            font_family: options.font_family.clone(),
            font_size: options.font_size,
            line_spacing: options.line_spacing,
        };
        if let Some(shape) = self
            .shapes
            .get_mut(paragraph.id().as_str())
            .filter(|shape| shape.key == key)
        {
            shape.generation = self.generation;
            if *glyph_count + shape.glyphs > MAX_GLYPHS {
                budget("glyphs", MAX_GLYPHS, MAX_GLYPHS + 1)?;
            }
            *glyph_count += shape.glyphs;
            let mut ordinals = HashMap::with_capacity(shape.outlines.len());
            let mut moved = false;
            for (local, entry) in &shape.outlines {
                let id = cache.intern(entry)?;
                moved |= id != *local;
                ordinals.insert(*local, id);
            }
            for entry in &shape.diagnostics {
                diagnostic_entry(
                    output,
                    &entry.kind,
                    entry.paragraph_id.as_deref(),
                    entry.message.clone(),
                );
            }
            let mut lines = shape.lines.clone();
            if moved {
                for glyph in lines.iter_mut().flat_map(|line| &mut line.glyphs) {
                    glyph.outline_id = ordinals[&glyph.outline_id];
                }
            }
            return Ok(lines);
        }
        let before = *glyph_count;
        cache.trace.clear();
        // Shape against an empty report so all of this paragraph's own notices
        // are retained, then add them to the document's bounded report.
        let reported = std::mem::take(&mut output.diagnostics);
        let shaped = self.shape_paragraph_uncached(
            paragraph,
            &key.resolved,
            options,
            area_width,
            marker,
            ShapeSink {
                output,
                cache: &mut *cache,
                glyph_count,
            },
        );
        let diagnostics = std::mem::replace(&mut output.diagnostics, reported);
        for entry in &diagnostics {
            diagnostic_entry(
                output,
                &entry.kind,
                entry.paragraph_id.as_deref(),
                entry.message.clone(),
            );
        }
        let lines = shaped?;
        let mut seen = std::collections::HashSet::new();
        let outlines = cache
            .trace
            .iter()
            .filter(|id| seen.insert(**id))
            .map(|id| (*id, cache.entries[*id as usize].clone()))
            .collect();
        self.shapes.insert(
            paragraph.id().as_str().to_owned(),
            CachedShape {
                key,
                generation: self.generation,
                lines: lines.clone(),
                outlines,
                diagnostics,
                glyphs: *glyph_count - before,
            },
        );
        Ok(lines)
    }

    fn shape_paragraph_uncached(
        &mut self,
        paragraph: &Paragraph,
        resolved: &ResolvedParagraphStyle,
        options: &LayoutOptions,
        area_width: i64,
        marker: Option<&str>,
        sink: ShapeSink<'_>,
    ) -> Result<Vec<LineLayout>, LayoutError> {
        let ShapeSink {
            output,
            cache,
            glyph_count,
        } = sink;
        let coordinates = TextCoordinates::new(paragraph);
        let text = coordinates.text();
        let boundaries = BoundaryTable::new(&coordinates)?;
        if text.chars().any(|c| c == '\t') {
            return Err(LayoutError::Unsupported {
                feature: "tab stops are not yet implemented; source tabs are preserved".into(),
                paragraph_id: Some(paragraph.id().as_str().into()),
            });
        }
        if text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\r' | '\n'))
        {
            return Err(LayoutError::Unsupported {
                feature: "a native control character has no layout policy".into(),
                paragraph_id: Some(paragraph.id().as_str().into()),
            });
        }
        let indent = resolved.paragraph.indentation.clone().unwrap_or_default();
        // Marker space is part of Rust geometry and never enters document text.
        let list_indent = if marker.is_some() { quantize(38.)? } else { 0 };
        let left = twips(indent.left.unwrap_or(Twips(0)))? + list_indent;
        let right = twips(indent.right.unwrap_or(Twips(0)))?;
        let first = twips(indent.first_line.unwrap_or(Twips(0)))?;
        let width = area_width - left - right;
        if width <= 0 || width - first <= 0 {
            return Err(LayoutError::InvalidOptions {
                message: "paragraph indentation leaves no positive line width".into(),
            });
        }
        let mut formats = Vec::new();
        let mut ranges = Vec::new();
        let mut offset = 0;
        let mut base = resolved.character.clone();
        if base.font_family.is_none() {
            base.font_family = Some(options.font_family.clone());
        }
        if base.font_size.is_none() {
            base.font_size = Some(options.font_size);
        }
        formats.push(base.clone());
        for run in paragraph.runs() {
            let mut format = base.clone();
            overlay_character(&mut format, &run.format);
            if format.hyperlink.is_some() {
                if format.underline.is_none() {
                    format.underline = Some(Underline::Single);
                }
                if format.color.is_none() {
                    format.color = Some(TextColor::Rgb {
                        red: 23,
                        green: 98,
                        blue: 166,
                    });
                }
            }
            formats.push(format);
            ranges.push((offset..offset + run.text.len(), formats.len() - 1));
            offset += run.text.len();
        }
        let families: Vec<_> = formats
            .iter()
            .map(|format| resolved_family(format.font_family.as_deref().unwrap_or("Arimo")))
            .collect();
        for (format, family) in formats.iter().zip(&families) {
            let requested = format.font_family.as_deref().unwrap_or("Arimo");
            if !requested.eq_ignore_ascii_case(family) {
                diagnostic(
                    output,
                    "font_substitution",
                    paragraph,
                    format!("Requested font {requested:?} uses pinned {family}."),
                );
            }
        }
        let mut builder =
            self.layout_context
                .ranged_builder(&mut self.font_context, text, 1., false);
        builder.push_default(StyleProperty::FontFamily(FontFamily::Source(
            font_list(families[0]).into(),
        )));
        builder.push_default(StyleProperty::FontSize(
            formats[0].font_size.unwrap_or(options.font_size).0 as f32 / 2.,
        ));
        builder.push_default(StyleProperty::FontWeight(FontWeight::new(
            if formats[0].bold == Some(true) {
                700.
            } else {
                400.
            },
        )));
        builder.push_default(StyleProperty::FontStyle(
            if formats[0].italic == Some(true) {
                FontStyle::Italic
            } else {
                FontStyle::Normal
            },
        ));
        builder.push_default(StyleProperty::Brush(0));
        for (range, index) in ranges {
            let format = &formats[index];
            builder.push(
                StyleProperty::FontFamily(FontFamily::Source(font_list(families[index]).into())),
                range.clone(),
            );
            builder.push(
                StyleProperty::FontSize(
                    format.font_size.unwrap_or(options.font_size).0 as f32 / 2.,
                ),
                range.clone(),
            );
            builder.push(
                StyleProperty::FontWeight(FontWeight::new(if format.bold == Some(true) {
                    700.
                } else {
                    400.
                })),
                range.clone(),
            );
            builder.push(
                StyleProperty::FontStyle(if format.italic == Some(true) {
                    FontStyle::Italic
                } else {
                    FontStyle::Normal
                }),
                range.clone(),
            );
            builder.push(StyleProperty::Brush(index), range);
        }
        let mut layout = builder.build(text);
        layout.set_alignment(
            match resolved.paragraph.alignment.unwrap_or(Alignment::Left) {
                Alignment::Left => parley::Alignment::Left,
                Alignment::Center => parley::Alignment::Center,
                Alignment::Right => parley::Alignment::Right,
                Alignment::Justify => parley::Alignment::Justify,
            },
            AlignmentOptions::default(),
        );
        let mut breaker = layout.break_lines();
        // A hanging first line can legitimately be wider than subsequent lines.
        // Parley's global maximum must cover every per-line width; it is not a
        // substitute for the individual line's actual available width.
        breaker
            .state_mut()
            .set_layout_max_advance(points(width.max(width - first)));
        let mut index = 0;
        loop {
            breaker
                .state_mut()
                .set_line_x(points(left + if index == 0 { first } else { 0 }));
            breaker
                .state_mut()
                .set_line_max_advance(points(width - if index == 0 { first } else { 0 }));
            if breaker.break_next().is_none() {
                break;
            }
            index += 1;
            budget("paragraph_lines", MAX_LINES, index)?;
        }
        breaker.finish();
        let mut result = Vec::new();
        for (line_index, line) in layout.lines().enumerate() {
            let source = line.text_range();
            let start = boundaries.at(source.start)?;
            let end = boundaries.at(source.end)?;
            let metrics = line.metrics();
            let natural = metrics.block_max_coord - metrics.block_min_coord;
            let spacing = resolved
                .paragraph
                .line_spacing
                .unwrap_or(options.line_spacing);
            let height = match spacing {
                LineSpacing::Multiple { value } => natural * value as f32 / 240.,
                LineSpacing::Exact { height } => height.0 as f32 / 20.,
                LineSpacing::AtLeast { height } => natural.max(height.0 as f32 / 20.),
            };
            if matches!(spacing, LineSpacing::Exact { .. }) && height < natural {
                diagnostic(
                    output,
                    "exact_line_ink_overflow",
                    paragraph,
                    "Exact line spacing is smaller than natural font metrics; centered glyph ink can extend beyond the line box without clipping.".into(),
                );
            }
            let height = quantize(height)?;
            if height <= 0 {
                return Err(LayoutError::Unsupported {
                    feature: "line spacing is below the fixed-point layout resolution".into(),
                    paragraph_id: Some(paragraph.id().as_str().into()),
                });
            }
            let baseline = quantize(metrics.baseline - metrics.block_min_coord)?
                + (height - quantize(natural)?) / 2;
            let baseline_delta = baseline - quantize(metrics.baseline)?;
            let actual_advance = (line.runs().map(|run| run.advance()).sum::<f32>()
                - metrics.hanging_advance)
                .max(0.);
            let mut shaped = LineLayout {
                paragraph_id: paragraph.id().as_str().into(),
                line_index: line_index as u32,
                text: text
                    .get(source.clone())
                    .ok_or_else(|| bad_mapping(paragraph))?
                    .into(),
                text_range: TextRange {
                    start_utf8: start.byte,
                    end_utf8: end.byte,
                    start_utf16: start.utf16,
                    end_utf16: end.utf16,
                    start_grapheme: start.grapheme,
                    end_grapheme: end.grapheme,
                },
                x: quantize(metrics.inline_min_coord + metrics.offset)?,
                y: 0,
                width: quantize(actual_advance)?,
                height,
                baseline,
                glyphs: Vec::new(),
                carets: Vec::new(),
                decorations: Vec::new(),
            };
            if actual_advance > points(width - if line_index == 0 { first } else { 0 }) + 0.02 {
                diagnostic(
                    output,
                    "line_overflow",
                    paragraph,
                    "An unbreakable span extends beyond its available line width.".into(),
                );
            }
            let mut caret_candidates = BTreeMap::new();
            let mut cluster_x = metrics.inline_min_coord + metrics.offset;
            for run in line.runs() {
                for cluster in run.visual_clusters() {
                    let range = cluster.text_range();
                    let advance = cluster.advance();
                    for (byte, affinity, x) in [
                        (
                            range.start,
                            CaretAffinity::Leading,
                            cluster_x + if cluster.is_rtl() { advance } else { 0. },
                        ),
                        (
                            range.end,
                            CaretAffinity::Trailing,
                            cluster_x + if cluster.is_rtl() { 0. } else { advance },
                        ),
                    ] {
                        if let Some(boundary) = boundaries.get(byte) {
                            caret_candidates.insert(
                                (byte, affinity),
                                Caret {
                                    utf8: byte,
                                    utf16: boundary.utf16,
                                    grapheme: boundary.grapheme,
                                    x: quantize(x)?,
                                    y: 0,
                                    height,
                                    affinity,
                                },
                            );
                        }
                    }
                    cluster_x += advance;
                }
            }
            for (key, caret) in &caret_candidates {
                if key.1 == CaretAffinity::Trailing
                    && caret_candidates
                        .get(&(key.0, CaretAffinity::Leading))
                        .is_some_and(|other| other.x == caret.x)
                {
                    continue;
                }
                shaped.carets.push(caret.clone());
            }
            if shaped.carets.is_empty() && source.is_empty() {
                shaped.carets.push(Caret {
                    utf8: start.byte,
                    utf16: start.utf16,
                    grapheme: start.grapheme,
                    x: shaped.x,
                    y: 0,
                    height,
                    affinity: CaretAffinity::Leading,
                });
            }
            for item in line.items() {
                let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                    continue;
                };
                let run = glyph_run.run();
                let font_data = run.font();
                let pinned = self
                    .fonts
                    .iter()
                    .find(|entry| entry.blob.id() == font_data.data.id())
                    .ok_or_else(|| font_error("unknown", "font outside pinned catalog"))?;
                let format = &formats[glyph_run.style().brush];
                let color = color(format);
                let synthesis = run.synthesis();
                if synthesis.embolden() {
                    diagnostic(output, "style_unavailable", paragraph, "A fallback face has no genuine requested bold weight; faux emboldening is not applied.".into());
                }
                if synthesis.skew().is_some() {
                    diagnostic(
                        output,
                        "synthetic_italic",
                        paragraph,
                        "A fallback italic is explicitly synthesized from an upright pinned face."
                            .into(),
                    );
                }
                for glyph in glyph_run.positioned_glyphs() {
                    *glyph_count += 1;
                    budget("glyphs", MAX_GLYPHS, *glyph_count)?;
                    if glyph.id == 0 {
                        diagnostic(output, "missing_glyph", paragraph, "No pinned font covers part of this text; its missing-glyph outline is shown.".into());
                    }
                    let normalized: Vec<i16> = run
                        .normalized_coords()
                        .iter()
                        .map(|coordinate| coordinate.to_bits())
                        .collect();
                    let outline_id =
                        cache.outline(pinned, font_data.index, glyph.id, &normalized)?;
                    let units = cache.entries[outline_id as usize].outline.units_per_em;
                    let x = quantize(glyph.x)?;
                    let y = quantize(glyph.y)? + baseline_delta;
                    let size = quantize(run.font_size())?;
                    shaped.glyphs.push(PositionedGlyph {
                        outline_id,
                        x,
                        y,
                        font_size: size,
                        transform: glyph_transform(x, y, size, units, synthesis.skew()),
                        color: color.clone(),
                    });
                }
                if matches!(
                    format.underline,
                    Some(Underline::Single | Underline::Double)
                ) {
                    let font_metrics = run.font_metrics();
                    let thickness = quantize(font_metrics.underline_size)?.max(1);
                    // OpenType underline offsets use upward-positive font axes.
                    let y = quantize(glyph_run.baseline() - font_metrics.underline_offset)?
                        + baseline_delta;
                    let underline = Decoration {
                        x: quantize(glyph_run.offset())?,
                        y,
                        width: quantize(glyph_run.advance())?,
                        thickness,
                        color: color.clone(),
                    };
                    shaped.decorations.push(underline.clone());
                    if format.underline == Some(Underline::Double) {
                        shaped.decorations.push(Decoration {
                            y: y + thickness * 2,
                            ..underline
                        });
                    }
                }
            }
            result.push(shaped);
        }
        // Line geometry is fully owned before making the second pinned-font
        // layout for the decorative marker; native text offsets stay unchanged.
        if let Some(marker) = marker
            && let Some(first_line) = result.first_mut()
        {
            let size = formats[0].font_size.unwrap_or(options.font_size).0 as f32 / 2.;
            self.shape_list_marker(
                marker,
                first_line,
                size,
                paragraph,
                ShapeSink {
                    output,
                    cache,
                    glyph_count,
                },
            )?;
        }
        Ok(result)
    }

    /// Shapes decorative list markers into pinned-font SVG outlines without
    /// creating selectable text or shifting paragraph Unicode positions.
    fn shape_list_marker(
        &mut self,
        marker: &str,
        line: &mut LineLayout,
        font_size: f32,
        paragraph: &Paragraph,
        sink: ShapeSink<'_>,
    ) -> Result<(), LayoutError> {
        let ShapeSink {
            output,
            cache,
            glyph_count,
        } = sink;
        let mut builder =
            self.layout_context
                .ranged_builder(&mut self.font_context, marker, 1., false);
        builder.push_default(StyleProperty::FontFamily(FontFamily::Source(
            font_list("Arimo").into(),
        )));
        builder.push_default(StyleProperty::FontSize(font_size));
        builder.push_default(StyleProperty::Brush(0));
        let mut layout = builder.build(marker);
        let mut breaker = layout.break_lines();
        breaker.state_mut().set_layout_max_advance(1000.);
        while breaker.break_next().is_some() {}
        breaker.finish();
        let Some(mark_line) = layout.lines().next() else {
            return Ok(());
        };
        let advance = mark_line.runs().map(|run| run.advance()).sum::<f32>();
        let start_x = line.x - quantize(7.)? - quantize(advance)?;
        if start_x < 0 {
            return Err(LayoutError::InvalidOptions {
                message: "list marker exceeds the available paragraph indent".into(),
            });
        }
        for item in mark_line.items() {
            let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                continue;
            };
            let run = glyph_run.run();
            let font_data = run.font();
            let pinned = self
                .fonts
                .iter()
                .find(|entry| entry.blob.id() == font_data.data.id())
                .ok_or_else(|| font_error("unknown", "list marker outside pinned catalog"))?;
            let synthesis = run.synthesis();
            let normalized: Vec<i16> = run
                .normalized_coords()
                .iter()
                .map(|coordinate| coordinate.to_bits())
                .collect();
            let marker_baseline = quantize(glyph_run.baseline())?;
            for glyph in glyph_run.positioned_glyphs() {
                *glyph_count += 1;
                budget("glyphs", MAX_GLYPHS, *glyph_count)?;
                if glyph.id == 0 {
                    diagnostic(
                        output,
                        "missing_glyph",
                        paragraph,
                        "The pinned font has no glyph for the list marker.".into(),
                    );
                }
                let outline_id = cache.outline(pinned, font_data.index, glyph.id, &normalized)?;
                let units = cache.entries[outline_id as usize].outline.units_per_em;
                let x = start_x + quantize(glyph.x)?;
                let y = line.baseline - marker_baseline + quantize(glyph.y)?;
                let size = quantize(run.font_size())?;
                line.glyphs.push(PositionedGlyph {
                    outline_id,
                    x,
                    y,
                    font_size: size,
                    transform: glyph_transform(x, y, size, units, synthesis.skew()),
                    color: "#24211d".into(),
                });
            }
        }
        Ok(())
    }
}

/// Shapes and paginates once using the same pinned engine as native/WASM sessions.
pub fn layout_document(
    document: &Document,
    options: &LayoutOptions,
) -> Result<DocumentLayout, LayoutError> {
    LayoutEngine::new()?.layout_document(document, options)
}

fn preflight(document: &Document, options: &LayoutOptions) -> Result<(), LayoutError> {
    geometry(options.page_size, options.page_margins)?;
    validate_font(options.font_size.0, &options.font_family)?;
    validate_spacing(options.line_spacing)?;
    twips(options.spacing_after)?;
    if options.spacing_after.0 < 0 {
        return Err(invalid("negative default paragraph spacing"));
    }
    budget(
        "document_id_bytes",
        MAX_LABEL_BYTES,
        document.id().as_str().len(),
    )?;
    budget("sections", 2000, document.sections().len())?;
    budget("styles", 128, document.styles().len())?;
    let mut paragraphs = 0;
    let mut bytes = 0;
    let mut utf16 = 0;
    let mut runs = 0;
    let mut images = 0;
    for style in document.styles() {
        budget("style_id_bytes", MAX_LABEL_BYTES, style.id.as_str().len())?;
        if let Some(size) = style.character_format.font_size {
            validate_font(
                size.0,
                style
                    .character_format
                    .font_family
                    .as_deref()
                    .unwrap_or("Arimo"),
            )?;
        }
        if let Some(family) = &style.character_format.font_family {
            budget("font_family_bytes", MAX_FAMILY_BYTES, family.len())?;
        }
        let mut depth = 0;
        let mut next = style.based_on.as_ref();
        while let Some(id) = next {
            depth += 1;
            budget("style_depth", 32, depth)?;
            next = document
                .styles()
                .iter()
                .find(|style| style.id == *id)
                .and_then(|style| style.based_on.as_ref());
        }
    }
    for section in document.sections() {
        budget(
            "section_id_bytes",
            MAX_LABEL_BYTES,
            section.id().as_str().len(),
        )?;
        for block in section.blocks() {
            if let Block::Image(image) = block {
                images += 1;
                budget("images", MAX_IMAGES, images)?;
                budget("image_id_bytes", MAX_LABEL_BYTES, image.id().as_str().len())?;
                twips(image.width())?;
                twips(image.height())?;
            }
            if let Block::Table(table) = block {
                budget("table_id_bytes", MAX_LABEL_BYTES, table.id().as_str().len())?;
                for row in table.rows() {
                    budget("row_id_bytes", MAX_LABEL_BYTES, row.id().as_str().len())?;
                    for cell in row.cells() {
                        budget("cell_id_bytes", MAX_LABEL_BYTES, cell.id().as_str().len())?;
                    }
                }
            }
        }
        for paragraph in section.paragraphs() {
            paragraphs += 1;
            budget("paragraphs", 2000, paragraphs)?;
            budget(
                "paragraph_id_bytes",
                MAX_LABEL_BYTES,
                paragraph.id().as_str().len(),
            )?;
            let format = resolve_paragraph_style(document, paragraph);
            validate_font(
                format.character.font_size.unwrap_or(options.font_size).0,
                format
                    .character
                    .font_family
                    .as_deref()
                    .unwrap_or(&options.font_family),
            )?;
            if let Some(spacing) = format.paragraph.line_spacing {
                validate_spacing(spacing)?;
            }
            for value in [
                format.paragraph.spacing_before,
                format.paragraph.spacing_after,
            ]
            .into_iter()
            .flatten()
            {
                twips(value)?;
            }
            if let Some(indent) = &format.paragraph.indentation {
                for value in [indent.left, indent.right, indent.first_line]
                    .into_iter()
                    .flatten()
                {
                    twips(value)?;
                }
            }
            for run in paragraph.runs() {
                if let Some(family) = &run.format.font_family {
                    budget("font_family_bytes", MAX_FAMILY_BYTES, family.len())?;
                }
                runs += 1;
                budget("runs", 20_000, runs)?;
                bytes += run.text.len();
                budget("text_bytes", MAX_TEXT_BYTES, bytes)?;
                utf16 += run.text.encode_utf16().count();
                budget("utf16_units", 200_000, utf16)?;
                let mut effective = format.character.clone();
                overlay_character(&mut effective, &run.format);
                validate_font(
                    effective.font_size.unwrap_or(options.font_size).0,
                    effective
                        .font_family
                        .as_deref()
                        .unwrap_or(&options.font_family),
                )?;
            }
        }
    }
    document
        .validate()
        .map_err(|error| LayoutError::InvalidDocument {
            message: error.to_string(),
        })
}

fn geometry(size: PageSize, margins: PageMargins) -> Result<(i64, i64, Rect), LayoutError> {
    if size.width.0 <= 0 || size.height.0 <= 0 {
        return Err(invalid("page dimensions must be positive"));
    }
    for value in [
        margins.top,
        margins.right,
        margins.bottom,
        margins.left,
        margins.header,
        margins.footer,
        margins.gutter,
    ] {
        if value.0 < 0 {
            return Err(invalid("page margins must be nonnegative"));
        }
        twips(value)?;
    }
    let width = twips(size.width)?;
    let height = twips(size.height)?;
    let x = twips(margins.left)? + twips(margins.gutter)?;
    let y = twips(margins.top)?;
    let area = Rect {
        x,
        y,
        width: width - x - twips(margins.right)?,
        height: height - y - twips(margins.bottom)?,
    };
    if area.width <= 0 || area.height <= 0 {
        return Err(invalid("margins leave no positive page body area"));
    }
    Ok((width, height, area))
}

fn validate_font(size: u32, family: &str) -> Result<(), LayoutError> {
    if size == 0 || family.trim().is_empty() {
        return Err(invalid("font size/family must be positive/nonblank"));
    }
    budget("font_half_points", MAX_HALF_POINTS as usize, size as usize)?;
    budget("font_family_bytes", MAX_FAMILY_BYTES, family.len())
}

fn validate_spacing(spacing: LineSpacing) -> Result<(), LayoutError> {
    match spacing {
        LineSpacing::Multiple { value } => {
            if value == 0 {
                return Err(invalid("line spacing must be positive"));
            }
            budget("line_multiple_240", 4800, value as usize)
        }
        LineSpacing::Exact { height } | LineSpacing::AtLeast { height } => {
            if height.0 <= 0 {
                return Err(invalid("line height must be positive"));
            }
            twips(height).map(|_| ())
        }
    }
}

fn resolved_family(requested: &str) -> &'static str {
    match requested.to_ascii_lowercase().as_str() {
        // These compatibility names are retained in the document; only glyph
        // selection uses their pinned, freely redistributable substitutes.
        "arimo" | "arial" | "helvetica" | "sans-serif" => "Arimo",
        "tinos" | "times" | "times new roman" | "serif" => "Tinos",
        "caladea" | "cambria" => "Caladea",
        "carlito" | "calibri" => "Carlito",
        "source sans 3" | "source sans pro" => "Source Sans 3",
        "jetbrains mono" => "JetBrains Mono",
        "eb garamond" => "EB Garamond",
        "inter" => "Inter",
        "libre baskerville" => "Libre Baskerville",
        "playfair display" => "Playfair Display",
        "space grotesk" => "Space Grotesk",
        "lora" => "Lora",
        // Retired optional families preserve source names while using the pinned serif fallback.
        "bitter" | "crimson pro" | "fraunces" => "Tinos",
        "montserrat" => "Montserrat",
        "dm sans" => "DM Sans",
        "work sans" => "Work Sans",
        "roboto mono" => "Roboto Mono",
        "oswald" => "Oswald",
        "noto sans arabic" | "noto naskh arabic" => "Noto Sans Arabic",
        "noto sans devanagari" => "Noto Sans Devanagari",
        "noto sans hebrew" => "Noto Sans Hebrew",
        "noto emoji" => "Noto Emoji",
        _ => "Arimo",
    }
}

fn font_list(primary: &str) -> String {
    format!(
        "{primary}, Arimo, Tinos, Noto Sans Arabic, Noto Sans Devanagari, Noto Sans Hebrew, Noto Emoji"
    )
}

fn color(format: &CharacterFormat) -> String {
    match format.color {
        Some(TextColor::Rgb { red, green, blue }) => format!("#{red:02x}{green:02x}{blue:02x}"),
        _ => "#24211d".into(),
    }
}

fn push_page(
    pages: &mut Vec<PageLayout>,
    section: &str,
    width: i64,
    height: i64,
    content_rect: Rect,
) -> Result<(), LayoutError> {
    budget("pages", MAX_PAGES, pages.len() + 1)?;
    pages.push(PageLayout {
        number: pages.len() as u32 + 1,
        section_id: section.into(),
        width,
        height,
        content_rect,
        lines: Vec::new(),
        table_cells: Vec::new(),
        images: Vec::new(),
    });
    Ok(())
}

fn page_has_content(page: &PageLayout) -> bool {
    !page.lines.is_empty() || !page.images.is_empty()
}

fn translate_line(line: &mut LineLayout, x: i64, y: i64) {
    line.x += x;
    line.y += y;
    line.baseline += y;
    for caret in &mut line.carets {
        caret.x += x;
        caret.y += y;
    }
    for decoration in &mut line.decorations {
        decoration.x += x;
        decoration.y += y;
    }
    // Prefixing an existing transform keeps the outline's scale/skew unchanged.
    for glyph in &mut line.glyphs {
        glyph.x += x;
        glyph.y += y;
        glyph.transform = format!("translate({x} {y}) {}", glyph.transform);
    }
}

fn glyph_transform(x: i64, y: i64, size: i64, units: u16, skew: Option<f32>) -> String {
    let scale = size as f64 / f64::from(units);
    let skew = skew
        .map(|angle| format!(" skewX({angle:.3})"))
        .unwrap_or_default();
    format!("translate({x} {y}) scale({scale:.9} -{scale:.9}){skew}")
}

fn twips(value: Twips) -> Result<i64, LayoutError> {
    let magnitude = i64::from(value.0).unsigned_abs();
    if magnitude > MAX_TWIPS as u64 {
        return Err(LayoutError::LimitExceeded {
            resource: "absolute_twips",
            limit: MAX_TWIPS as usize,
            actual: magnitude as usize,
        });
    }
    Ok((i64::from(value.0) * UNITS_PER_POINT + if value.0 >= 0 { 10 } else { -10 }) / 20)
}

fn points(value: i64) -> f32 {
    value as f32 / UNITS_PER_POINT as f32
}

fn quantize(value: f32) -> Result<i64, LayoutError> {
    if !value.is_finite() || value.abs() > 1_000_000_000. {
        return Err(invalid("nonfinite or excessive geometry"));
    }
    Ok(libm::round(f64::from(value) * UNITS_PER_POINT as f64) as i64)
}

fn invalid(message: &str) -> LayoutError {
    LayoutError::InvalidOptions {
        message: message.into(),
    }
}
fn font_error(font_id: &str, message: impl std::fmt::Display) -> LayoutError {
    LayoutError::Font {
        font_id: font_id.into(),
        message: message.to_string(),
    }
}
fn bad_mapping(paragraph: &Paragraph) -> LayoutError {
    LayoutError::Unsupported {
        feature: "a shaped line boundary differs from the core grapheme boundary".into(),
        paragraph_id: Some(paragraph.id().as_str().into()),
    }
}
fn budget(resource: &'static str, limit: usize, actual: usize) -> Result<(), LayoutError> {
    if actual > limit {
        Err(LayoutError::LimitExceeded {
            resource,
            limit,
            actual,
        })
    } else {
        Ok(())
    }
}

fn diagnostic(output: &mut DocumentLayout, kind: &str, paragraph: &Paragraph, message: String) {
    diagnostic_entry(output, kind, Some(paragraph.id().as_str()), message);
}

fn diagnostic_entry(
    output: &mut DocumentLayout,
    kind: &str,
    paragraph_id: Option<&str>,
    message: String,
) {
    if output.diagnostics.iter().any(|entry| {
        entry.kind == kind
            && entry.paragraph_id.as_deref() == paragraph_id
            && entry.message == message
    }) {
        return;
    }
    if output.diagnostics.len() >= 127 {
        if output.diagnostics.len() == 127 {
            output.diagnostics.push(LayoutDiagnostic {
                kind: "diagnostics_truncated".into(),
                paragraph_id: None,
                message: "Additional layout fidelity diagnostics were omitted after the fixed report limit.".into(),
            });
        }
        return;
    }
    output.diagnostics.push(LayoutDiagnostic {
        kind: kind.into(),
        paragraph_id: paragraph_id.map(str::to_owned),
        message,
    });
}

struct Boundary {
    byte: usize,
    utf16: usize,
    grapheme: usize,
}
struct BoundaryTable(Vec<Boundary>);
impl BoundaryTable {
    fn new(coordinates: &TextCoordinates) -> Result<Self, LayoutError> {
        let offsets: Vec<_> = (0..=coordinates.grapheme_len().get())
            .map(|index| {
                coordinates
                    .grapheme_to_utf8(GraphemeOffset::new(index))
                    .map(|value| value.get())
            })
            .collect::<Result<_, _>>()
            .map_err(|error| invalid(&error.to_string()))?;
        let mut boundaries = Vec::with_capacity(offsets.len());
        let mut next = 0;
        let mut utf16 = 0;
        for (byte, character) in coordinates.text().char_indices() {
            if offsets.get(next) == Some(&byte) {
                boundaries.push(Boundary {
                    byte,
                    utf16,
                    grapheme: next,
                });
                next += 1;
            }
            utf16 += character.len_utf16();
        }
        boundaries.push(Boundary {
            byte: coordinates.text().len(),
            utf16,
            grapheme: next,
        });
        Ok(Self(boundaries))
    }
    fn get(&self, byte: usize) -> Option<&Boundary> {
        self.0
            .binary_search_by_key(&byte, |entry| entry.byte)
            .ok()
            .map(|index| &self.0[index])
    }
    fn at(&self, byte: usize) -> Result<&Boundary, LayoutError> {
        self.get(byte)
            .ok_or_else(|| invalid("Parley line split is not a core grapheme boundary"))
    }
}

struct OutlineEntry {
    key: String,
    outline: GlyphOutline,
}

/// Outlines of one layout in ordinal order, shared with cached paragraphs.
#[derive(Default, Clone)]
struct OutlineCache {
    indices: BTreeMap<String, u32>,
    entries: Vec<Arc<OutlineEntry>>,
    total_path_bytes: usize,
    /// Every ordinal requested while the current paragraph is shaped.
    trace: Vec<u32>,
}
impl OutlineCache {
    /// Adds a known outline within the same budgets as a newly drawn one.
    fn intern(&mut self, entry: &Arc<OutlineEntry>) -> Result<u32, LayoutError> {
        if let Some(index) = self.indices.get(&entry.key) {
            return Ok(*index);
        }
        budget("outlines", MAX_OUTLINES, self.entries.len() + 1)?;
        self.total_path_bytes += entry.outline.path.len();
        budget("outline_path_bytes", MAX_PATH_BYTES, self.total_path_bytes)?;
        let id = self.entries.len() as u32;
        self.indices.insert(entry.key.clone(), id);
        self.entries.push(entry.clone());
        Ok(id)
    }

    fn outline(
        &mut self,
        pinned: &crate::font_catalog::PinnedFont,
        face: u32,
        glyph: u32,
        coordinates: &[i16],
    ) -> Result<u32, LayoutError> {
        let key = format!("{}:{face}:{glyph}:{coordinates:?}", pinned.id);
        if let Some(index) = self.indices.get(&key) {
            self.trace.push(*index);
            return Ok(*index);
        }
        budget("outlines", MAX_OUTLINES, self.entries.len() + 1)?;
        let font = FontRef::from_index(pinned.blob.as_ref(), face)
            .map_err(|error| font_error(pinned.id, error))?;
        let location: Vec<_> = coordinates
            .iter()
            .map(|coordinate| NormalizedCoord::from_bits(*coordinate))
            .collect();
        let location = LocationRef::new(&location);
        let units = font.metrics(Size::unscaled(), location).units_per_em;
        let mut pen = SvgPen::default();
        if let Some(outline) = font.outline_glyphs().get(skrifa::GlyphId::new(glyph)) {
            outline
                .draw(DrawSettings::unhinted(Size::unscaled(), location), &mut pen)
                .map_err(|error| font_error(pinned.id, error))?;
        }
        let id = self.intern(&Arc::new(OutlineEntry {
            key,
            outline: GlyphOutline {
                id: 0,
                font_id: pinned.id.into(),
                glyph_id: glyph,
                units_per_em: units,
                path: pen.0,
            },
        }))?;
        self.trace.push(id);
        Ok(id)
    }
}

#[derive(Default)]
struct SvgPen(String);
fn coordinate(value: f32) -> String {
    let rounded = libm::round(f64::from(value) * 1000.) / 1000.;
    let mut text = format!("{rounded:.3}");
    while text.ends_with('0') {
        text.pop();
    }
    if text.ends_with('.') {
        text.pop();
    }
    if text == "-0" { "0".into() } else { text }
}
impl OutlinePen for SvgPen {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0
            .push_str(&format!("M{} {}", coordinate(x), coordinate(y)));
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0
            .push_str(&format!("L{} {}", coordinate(x), coordinate(y)));
    }
    fn quad_to(&mut self, x: f32, y: f32, x1: f32, y1: f32) {
        self.0.push_str(&format!(
            "Q{} {} {} {}",
            coordinate(x),
            coordinate(y),
            coordinate(x1),
            coordinate(y1)
        ));
    }
    fn curve_to(&mut self, x: f32, y: f32, x1: f32, y1: f32, x2: f32, y2: f32) {
        self.0.push_str(&format!(
            "C{} {} {} {} {} {}",
            coordinate(x),
            coordinate(y),
            coordinate(x1),
            coordinate(y1),
            coordinate(x2),
            coordinate(y2)
        ));
    }
    fn close(&mut self) {
        self.0.push('Z');
    }
}
