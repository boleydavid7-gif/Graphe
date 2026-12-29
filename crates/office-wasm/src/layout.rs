//! Revision-bound layout transport and a single cache outside document history.

use std::{
    io::{self, Write},
    rc::Rc,
};

use office_core::{Document, GraphemeOffset, Id, TextCoordinates, Utf8Offset};
use office_layout::{
    CaretAffinity, CaretGeometry, Decoration, DocumentLayout, GlyphOutline, ImageLayout,
    LayoutDiagnostic, LayoutEngine, LayoutOptions, LayoutPosition, NavigationDirection, PageLayout,
    Rect, SelectionGeometry, TableCellLayout,
};
use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;

use crate::{
    BrowserEngine, Command, EngineError,
    wire::{BrowserSelection, Point},
};

const MAX_LAYOUT_REQUEST_BYTES: usize = 8 * 1024;
const MAX_LAYOUT_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct LayoutState {
    engine: Option<LayoutEngine>,
    cached: Option<CachedLayout>,
    delivered: Option<DeliveredLayout>,
    visual: Option<VisualSelection>,
}

struct CachedLayout {
    revision: String,
    options: String,
    json: Option<String>,
    layout: Rc<DocumentLayout>,
}

/// The layout the browser holds from its last update, used only to compare.
struct DeliveredLayout {
    revision: String,
    options: String,
    layout: Rc<DocumentLayout>,
}

struct VisualSelection {
    selection: BrowserSelection,
    anchor: CaretAffinity,
    focus: CaretAffinity,
    preferred_x: Option<i64>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum LayoutAction {
    Hit {
        page_number: u32,
        x: i64,
        y: i64,
        #[serde(default)]
        extend: bool,
    },
    SelectWord {
        page_number: u32,
        x: i64,
        y: i64,
    },
    DragEndpoint {
        endpoint: SelectionEndpoint,
        page_number: u32,
        x: i64,
        y: i64,
    },
    Move {
        direction: NavigationDirection,
        #[serde(default)]
        extend: bool,
    },
    SelectAll {},
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SelectionEndpoint {
    Anchor,
    Focus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GeometryView<'a> {
    session_id: &'a str,
    revision: String,
    document_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    view: Option<crate::View>,
    geometry: Option<SelectionGeometry>,
    preferred_x: Option<i64>,
}

impl LayoutState {
    pub(crate) fn reset_visual(&mut self) {
        self.visual = None;
    }

    /// Drops geometry that an edit, undo or redo made stale. Unchanged
    /// paragraphs and the browser's last update stay available for reuse.
    pub(crate) fn invalidate(&mut self) {
        self.cached = None;
        self.visual = None;
    }

    /// Releases everything belonging to a replaced document, keeping the
    /// immutable font catalog and shaping context.
    pub(crate) fn reset(&mut self) {
        self.invalidate();
        self.delivered = None;
        if let Some(engine) = &mut self.engine {
            engine.clear_session();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LayoutView<'a> {
    session_id: &'a str,
    revision: &'a str,
    document_id: &'a str,
    layout: &'a DocumentLayout,
}

/// Changes since a layout the browser already holds, or a complete layout.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LayoutUpdate<'a> {
    session_id: &'a str,
    revision: &'a str,
    document_id: &'a str,
    /// The layout these changes apply to; absent for a complete layout.
    base_revision: Option<&'a str>,
    /// How many leading outlines are kept from the base layout.
    retained_outlines: usize,
    layout: LayoutChanges<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LayoutChanges<'a> {
    document_id: &'a str,
    font_catalog_id: &'a str,
    units_per_point: i64,
    /// One entry per page; null keeps the base layout's page at that index.
    pages: Vec<Option<PageView<'a>>>,
    outlines: &'a [GlyphOutline],
    diagnostics: &'a [LayoutDiagnostic],
}

/// The part of a page a renderer draws. Carets, raw glyph positions and the
/// other text coordinate systems stay in Rust, which answers every hit test
/// and navigation request from them; they are over half of a full page's JSON.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PageView<'a> {
    number: u32,
    section_id: &'a str,
    width: i64,
    height: i64,
    content_rect: Rect,
    lines: Vec<LineView<'a>>,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    table_cells: &'a [TableCellLayout],
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    images: &'a [ImageLayout],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LineView<'a> {
    paragraph_id: &'a str,
    line_index: u32,
    text: &'a str,
    text_range: Utf16Range,
    x: i64,
    y: i64,
    width: i64,
    height: i64,
    baseline: i64,
    glyphs: Vec<GlyphView<'a>>,
    decorations: &'a [Decoration],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Utf16Range {
    start_utf16: usize,
    end_utf16: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GlyphView<'a> {
    outline_id: u32,
    transform: &'a str,
    color: &'a str,
}

fn page_view(page: &PageLayout) -> PageView<'_> {
    PageView {
        number: page.number,
        section_id: &page.section_id,
        width: page.width,
        height: page.height,
        content_rect: page.content_rect,
        lines: page
            .lines
            .iter()
            .map(|line| LineView {
                paragraph_id: &line.paragraph_id,
                line_index: line.line_index,
                text: &line.text,
                text_range: Utf16Range {
                    start_utf16: line.text_range.start_utf16,
                    end_utf16: line.text_range.end_utf16,
                },
                x: line.x,
                y: line.y,
                width: line.width,
                height: line.height,
                baseline: line.baseline,
                glyphs: line
                    .glyphs
                    .iter()
                    .map(|glyph| GlyphView {
                        outline_id: glyph.outline_id,
                        transform: &glyph.transform,
                        color: &glyph.color,
                    })
                    .collect(),
                decorations: &line.decorations,
            })
            .collect(),
        table_cells: &page.table_cells,
        images: &page.images,
    }
}

fn bounded_json(value: &impl Serialize) -> Result<String, EngineError> {
    let mut output = LayoutOutput::default();
    serde_json::to_writer(&mut output, value).map_err(|error| {
        if output.exceeded {
            EngineError::new(
                "layout_too_large",
                "The computed layout exceeds the 32 MiB response limit.",
            )
        } else {
            EngineError::new("layout_failed", error.to_string())
        }
    })?;
    Ok(String::from_utf8(output.bytes).expect("the JSON serializer produces valid UTF-8"))
}

impl BrowserEngine {
    /// Returns bounded page, line, glyph and cursor geometry computed in Rust.
    ///
    /// Options are a strict JSON object; `{}` selects the pinned layout profile.
    /// If supplied, the revision must match this live session. The response is
    /// always bound to its session, document and current opaque revision token.
    /// Reading layout never creates an edit/history entry or changes selection.
    /// The font catalog initializes once on demand and survives document changes;
    /// one response is cached by revision and normalized options. Selection-only
    /// commands reuse that geometry and ordinary presentation snapshots contain
    /// no glyph outlines.
    pub fn layout_snapshot(
        &mut self,
        options_json: &str,
        expected_revision: Option<&str>,
    ) -> Result<String, EngineError> {
        self.ensure_layout(options_json, expected_revision)?;
        let document_id = self.session.document().id().as_str();
        let cached = self
            .layout_state
            .cached
            .as_mut()
            .expect("layout prepared above");
        if cached.json.is_none() {
            cached.json = Some(bounded_json(&LayoutView {
                session_id: &self.session_id,
                revision: &cached.revision,
                document_id,
                layout: &cached.layout,
            })?);
        }
        Ok(cached.json.clone().expect("serialized above"))
    }

    /// Returns the current layout as changes to the one the browser holds.
    ///
    /// `base_revision` names the layout the caller kept from this method's last
    /// result. Pages equal to the base are null and only added outlines are
    /// listed. Pages carry what a renderer draws, a subset of
    /// [`Self::layout_snapshot`]. Any other base, options or document yields a complete layout, so
    /// a caller can always recover by passing no base.
    pub fn layout_update(
        &mut self,
        options_json: &str,
        expected_revision: Option<&str>,
        base_revision: Option<&str>,
    ) -> Result<String, EngineError> {
        self.ensure_layout(options_json, expected_revision)?;
        let cached = self
            .layout_state
            .cached
            .as_ref()
            .expect("layout prepared above");
        let layout = &cached.layout;
        let base = self.layout_state.delivered.as_ref().filter(|delivered| {
            base_revision == Some(delivered.revision.as_str())
                && delivered.options == cached.options
                && layout.outlines.starts_with(&delivered.layout.outlines)
        });
        let retained = base.map_or(0, |base| base.layout.outlines.len());
        let json = bounded_json(&LayoutUpdate {
            session_id: &self.session_id,
            revision: &cached.revision,
            document_id: self.session.document().id().as_str(),
            base_revision: base.map(|base| base.revision.as_str()),
            retained_outlines: retained,
            layout: LayoutChanges {
                document_id: &layout.document_id,
                font_catalog_id: &layout.font_catalog_id,
                units_per_point: layout.units_per_point,
                pages: layout
                    .pages
                    .iter()
                    .enumerate()
                    .map(|(index, page)| {
                        let kept = base.and_then(|base| base.layout.pages.get(index));
                        (kept != Some(page)).then(|| page_view(page))
                    })
                    .collect(),
                outlines: &layout.outlines[retained..],
                diagnostics: &layout.diagnostics,
            },
        })?;
        self.layout_state.delivered = Some(DeliveredLayout {
            revision: cached.revision.clone(),
            options: cached.options.clone(),
            layout: Rc::clone(layout),
        });
        Ok(json)
    }

    fn ensure_layout(
        &mut self,
        options_json: &str,
        expected_revision: Option<&str>,
    ) -> Result<(), EngineError> {
        let revision = self.revision();
        if expected_revision.is_some_and(|expected| expected != revision) {
            return Err(EngineError::new(
                "stale_layout",
                "The requested layout revision no longer identifies the active document.",
            ));
        }
        if options_json.len() > MAX_LAYOUT_REQUEST_BYTES {
            return Err(EngineError::new(
                "invalid_layout_options",
                "Layout options exceed the 8 KiB request limit.",
            ));
        }
        if !options_json.trim_start().starts_with('{') {
            return Err(EngineError::new(
                "invalid_layout_options",
                "Layout options must be a JSON object.",
            ));
        }
        let options: LayoutOptions = serde_json::from_str(options_json)
            .map_err(|error| EngineError::new("invalid_layout_options", error.to_string()))?;
        let normalized = serde_json::to_string(&options)
            .map_err(|error| EngineError::new("invalid_layout_options", error.to_string()))?;
        if let Some(cached) = &self.layout_state.cached
            && cached.revision == revision
            && cached.options == normalized
        {
            return Ok(());
        }

        if self.layout_state.engine.is_none() {
            self.layout_state.engine = Some(
                LayoutEngine::new()
                    .map_err(|error| EngineError::new(error.code(), error.to_string()))?,
            );
        }
        let engine = self
            .layout_state
            .engine
            .as_mut()
            .expect("the layout engine was initialized above");
        let layout = engine
            .layout_session(self.session.document(), &options)
            .map_err(|error| EngineError::new(error.code(), error.to_string()))?;
        self.layout_state.cached = Some(CachedLayout {
            revision,
            options: normalized,
            json: None,
            layout: Rc::new(layout),
        });
        Ok(())
    }

    /// Returns native caret and selection geometry without changing selection.
    ///
    /// The immutable layout is reused without parsing its serialized glyph data.
    /// Ordinary selection updates default to leading/downstream affinity; visual
    /// actions retain explicit affinity and vertical preferred x outside history.
    pub fn selection_geometry(
        &mut self,
        options_json: &str,
        expected_revision: Option<&str>,
    ) -> Result<String, EngineError> {
        self.ensure_layout(options_json, expected_revision)?;
        self.geometry_response(false)
    }

    /// Applies a revision-bound pointer or keyboard selection intention in Rust.
    ///
    /// Pointer actions use one-based pages and integer 1/64-point coordinates.
    /// `select_word` expands the touched shaper cell using pinned Unicode word
    /// boundaries; nonword cells select one whole grapheme. `drag_endpoint`
    /// moves the named logical endpoint without swapping it when handles cross.
    /// `move` addresses visual graphemes/lines; `select_all` spans all paragraphs.
    /// These actions do not edit content, advance revisions, or add undo entries.
    pub fn layout_action(
        &mut self,
        options_json: &str,
        action_json: &str,
        expected_revision: Option<&str>,
    ) -> Result<String, EngineError> {
        if action_json.len() > MAX_LAYOUT_REQUEST_BYTES
            || !action_json.trim_start().starts_with('{')
        {
            return Err(EngineError::new(
                "invalid_layout_action",
                "Layout action must be a JSON object within 8 KiB.",
            ));
        }
        let action: LayoutAction = serde_json::from_str(action_json)
            .map_err(|error| EngineError::new("invalid_layout_action", error.to_string()))?;
        self.ensure_layout(options_json, expected_revision)?;
        let layout = &self
            .layout_state
            .cached
            .as_ref()
            .expect("layout prepared above")
            .layout;
        let visual = self
            .layout_state
            .visual
            .as_ref()
            .filter(|visual| Some(&visual.selection) == self.selection.as_ref());
        let anchor_affinity = visual.map_or(CaretAffinity::Leading, |visual| visual.anchor);
        let focus_affinity = visual.map_or(CaretAffinity::Leading, |visual| visual.focus);
        let preferred = visual.and_then(|visual| visual.preferred_x);
        let initial = self.selection.clone().or_else(|| first_selection(layout));
        let mut selected = initial.clone();
        let mut anchor = anchor_affinity;
        let mut focus = focus_affinity;
        let mut preferred_x = None;
        let mut target_found = false;
        match action {
            LayoutAction::Hit {
                page_number,
                x,
                y,
                extend,
            } => {
                if let Some(target) = layout.hit_test(page_number, x, y).map_err(layout_error)? {
                    target_found = true;
                    selected = Some(selection_at(initial.as_ref(), &target, extend));
                    focus = target.position.affinity;
                    if !extend || initial.is_none() {
                        anchor = focus;
                    }
                }
            }
            LayoutAction::SelectWord { page_number, x, y } => {
                if let Some(target) = layout.hit_test(page_number, x, y).map_err(layout_error)? {
                    target_found = true;
                    selected = Some(word_selection(self.session.document(), layout, &target, x)?);
                    anchor = CaretAffinity::Leading;
                    focus = CaretAffinity::Trailing;
                }
            }
            LayoutAction::DragEndpoint {
                endpoint: moving,
                page_number,
                x,
                y,
            } => {
                if self.selected_image.is_some() {
                    return Err(EngineError::new(
                        "image_selected",
                        "Select text before dragging a text endpoint.",
                    ));
                }
                let mut selection = self.selection.clone().ok_or_else(|| {
                    EngineError::new(
                        "invalid_selection",
                        "Select text before dragging a selection endpoint.",
                    )
                })?;
                if let Some(target) = layout.hit_test(page_number, x, y).map_err(layout_error)? {
                    let point = Point {
                        paragraph_id: target.position.paragraph_id,
                        utf16: target.position.utf16,
                    };
                    match moving {
                        SelectionEndpoint::Anchor => {
                            selection.anchor = point;
                            anchor = target.position.affinity;
                        }
                        SelectionEndpoint::Focus => {
                            selection.focus = point;
                            focus = target.position.affinity;
                        }
                    }
                    selected = Some(selection);
                }
            }
            LayoutAction::Move { direction, extend } => {
                if self.selected_image.is_some() {
                    return Err(EngineError::new(
                        "image_selected",
                        "Use the image cursor command to return to text.",
                    ));
                }
                target_found = true;
                if let Some(current) = &initial {
                    let mut point = endpoint(&current.focus, focus);
                    let collapsed = current.anchor == current.focus;
                    let horizontal = matches!(
                        direction,
                        NavigationDirection::Left | NavigationDirection::Right
                    );
                    let target = if !extend && !collapsed && horizontal {
                        let first = layout
                            .caret_geometry(&endpoint(&current.anchor, anchor))
                            .map_err(layout_error)?;
                        let last = layout.caret_geometry(&point).map_err(layout_error)?;
                        let first_is_left = (first.page_number, first.rect.y, first.rect.x)
                            <= (last.page_number, last.rect.y, last.rect.x);
                        if first_is_left == (direction == NavigationDirection::Left) {
                            first
                        } else {
                            last
                        }
                    } else {
                        let moved = layout
                            .move_caret(&point, direction, preferred)
                            .map_err(layout_error)?;
                        preferred_x = moved.preferred_x;
                        moved.caret
                    };
                    point.affinity = target.position.affinity;
                    selected = Some(selection_at(Some(current), &target, extend));
                    focus = point.affinity;
                    if !extend {
                        anchor = focus;
                    }
                }
            }
            LayoutAction::SelectAll {} => {
                target_found = true;
                if let (Some(first), Some(last)) = (
                    layout.pages.iter().flat_map(|page| &page.lines).next(),
                    layout.pages.iter().flat_map(|page| &page.lines).last(),
                ) {
                    selected = Some(BrowserSelection {
                        anchor: Point {
                            paragraph_id: first.paragraph_id.clone(),
                            utf16: first.text_range.start_utf16,
                        },
                        focus: Point {
                            paragraph_id: last.paragraph_id.clone(),
                            utf16: last.text_range.end_utf16,
                        },
                    });
                    anchor = CaretAffinity::Leading;
                    focus = CaretAffinity::Trailing;
                }
            }
        }
        if self.selected_image.is_some() && !target_found {
            return self.geometry_response(true);
        }
        // Check all geometry before committing even a selection-only update.
        if let Some(selection) = &selected {
            layout
                .selection_geometry(
                    &endpoint(&selection.anchor, anchor),
                    &endpoint(&selection.focus, focus),
                )
                .map_err(layout_error)?;
        }
        let previous_selection = self.selection.clone();
        let previous_image = self.selected_image.clone();
        let previous_typing = self.typing.clone();
        let previous_visual = self.layout_state.visual.take();
        let result = self.execute(Command::SetSelection {
            selection: selected.clone(),
            affinity: None,
            expected_revision: None,
        });
        if let Err(error) = result {
            self.selection = previous_selection;
            self.selected_image = previous_image;
            self.typing = previous_typing;
            self.layout_state.visual = previous_visual;
            return Err(error);
        }
        self.layout_state.visual = selected.map(|selection| VisualSelection {
            selection,
            anchor,
            focus,
            preferred_x,
        });
        let response = self.geometry_response(true);
        if response.is_err() {
            // A bounded transport failure is still a failed intention. Retain
            // the previous input format, selection, and visual runtime state.
            self.selection = previous_selection;
            self.selected_image = previous_image;
            self.typing = previous_typing;
            self.layout_state.visual = previous_visual;
        }
        response
    }

    fn geometry_response(&self, include_view: bool) -> Result<String, EngineError> {
        let layout = &self
            .layout_state
            .cached
            .as_ref()
            .expect("layout prepared above")
            .layout;
        let visual = self
            .layout_state
            .visual
            .as_ref()
            .filter(|visual| Some(&visual.selection) == self.selection.as_ref());
        let geometry = self
            .selection
            .as_ref()
            .filter(|_| self.selected_image.is_none())
            .map(|selection| {
                layout
                    .selection_geometry(
                        &endpoint(
                            &selection.anchor,
                            visual.map_or(CaretAffinity::Leading, |visual| visual.anchor),
                        ),
                        &endpoint(
                            &selection.focus,
                            visual.map_or(CaretAffinity::Leading, |visual| visual.focus),
                        ),
                    )
                    .map_err(layout_error)
            })
            .transpose()?;
        let response = GeometryView {
            session_id: &self.session_id,
            revision: self.revision(),
            document_id: self.session.document().id().as_str(),
            view: include_view.then(|| self.make_view()),
            geometry,
            preferred_x: visual.and_then(|visual| visual.preferred_x),
        };
        let mut output = LayoutOutput::default();
        serde_json::to_writer(&mut output, &response).map_err(|error| {
            EngineError::new(
                if output.exceeded {
                    "layout_too_large"
                } else {
                    "layout_failed"
                },
                error.to_string(),
            )
        })?;
        String::from_utf8(output.bytes)
            .map_err(|error| EngineError::new("layout_failed", error.to_string()))
    }
}

fn layout_error(error: office_layout::LayoutError) -> EngineError {
    EngineError::new(error.code(), error.to_string())
}

fn endpoint(point: &Point, affinity: CaretAffinity) -> LayoutPosition {
    LayoutPosition {
        paragraph_id: point.paragraph_id.clone(),
        utf16: point.utf16,
        affinity,
    }
}

fn selection_at(
    current: Option<&BrowserSelection>,
    target: &CaretGeometry,
    extend: bool,
) -> BrowserSelection {
    let focus = Point {
        paragraph_id: target.position.paragraph_id.clone(),
        utf16: target.position.utf16,
    };
    let anchor = current
        .filter(|_| extend)
        .map_or_else(|| focus.clone(), |selection| selection.anchor.clone());
    BrowserSelection { anchor, focus }
}

/// Select a UAX #29 word from the complete paragraph, including across runs.
///
/// Geometry chooses a whole grapheme cell before word segmentation, so the right
/// half of a word's final glyph does not accidentally select following space.
/// Emoji, punctuation and whitespace outside Unicode words select one whole
/// extended grapheme. A blank paragraph stays collapsed. No text is normalized.
fn word_selection(
    document: &Document,
    layout: &DocumentLayout,
    target: &CaretGeometry,
    x: i64,
) -> Result<BrowserSelection, EngineError> {
    let coordinates = document.text_coordinates(&Id::new(&target.position.paragraph_id)?)?;
    let count = coordinates.grapheme_len().get();
    let boundary = coordinates
        .utf8_to_grapheme(Utf8Offset::new(target.position.utf8))?
        .get();
    let selected = if count == 0 {
        (0, 0)
    } else {
        let index = touched_grapheme(layout, target, &coordinates, boundary, x);
        let start = coordinates
            .grapheme_to_utf8(GraphemeOffset::new(index))?
            .get();
        let end = coordinates
            .grapheme_to_utf8(GraphemeOffset::new(index + 1))?
            .get();
        let (start, end) = coordinates
            .text()
            .unicode_word_indices()
            .find(|(word_start, word)| *word_start <= start && start < word_start + word.len())
            .map_or((start, end), |(start, word)| (start, start + word.len()));
        enclosing_graphemes(&coordinates, start, end)?
    };
    let point = |index| -> Result<Point, EngineError> {
        Ok(Point {
            paragraph_id: target.position.paragraph_id.clone(),
            utf16: coordinates
                .grapheme_to_utf16(GraphemeOffset::new(index))?
                .get(),
        })
    };
    Ok(BrowserSelection {
        anchor: point(selected.0)?,
        focus: point(selected.1)?,
    })
}

/// Pick between the two logical grapheme cells adjoining the nearest caret.
/// Both sides use existing Rust leading/trailing geometry, including bidi.
/// Only a cell on the actual hit line/page can contain this pointer position.
fn touched_grapheme(
    layout: &DocumentLayout,
    target: &CaretGeometry,
    coordinates: &TextCoordinates,
    boundary: usize,
    x: i64,
) -> usize {
    let count = coordinates.grapheme_len().get();
    let fallback = if target.position.affinity == CaretAffinity::Trailing || boundary == count {
        boundary.saturating_sub(1)
    } else {
        boundary
    };
    [
        boundary.checked_sub(1),
        (boundary < count).then_some(boundary),
    ]
    .into_iter()
    .flatten()
    .filter_map(|index| {
        let position = |index, affinity| {
            Some(LayoutPosition {
                paragraph_id: target.position.paragraph_id.clone(),
                utf16: coordinates
                    .grapheme_to_utf16(GraphemeOffset::new(index))
                    .ok()?
                    .get(),
                affinity,
            })
        };
        let start = layout
            .caret_geometry(&position(index, CaretAffinity::Leading)?)
            .ok()?;
        let end = layout
            .caret_geometry(&position(index + 1, CaretAffinity::Trailing)?)
            .ok()?;
        if start.page_number != target.page_number
            || end.page_number != target.page_number
            || start.line_index != target.line_index
            || end.line_index != target.line_index
        {
            return None;
        }
        let left = start.rect.x.min(end.rect.x);
        let right = start.rect.x.max(end.rect.x);
        if x < left || x > right {
            return None;
        }
        let center_distance = (i128::from(x) * 2 - i128::from(left) - i128::from(right)).abs();
        Some((center_distance, index != fallback, index))
    })
    .min()
    .map_or(fallback, |(_, _, index)| index)
}

/// UAX word spans expand outward if they meet an extended grapheme interior.
/// This is a selection rule, never a repair or modification of source text.
fn enclosing_graphemes(
    coordinates: &TextCoordinates,
    start: usize,
    end: usize,
) -> Result<(usize, usize), EngineError> {
    let mut first = 0;
    for index in 0..=coordinates.grapheme_len().get() {
        let byte = coordinates
            .grapheme_to_utf8(GraphemeOffset::new(index))?
            .get();
        if byte <= start {
            first = index;
        }
        if byte >= end {
            return Ok((first, index));
        }
    }
    unreachable!("word segmentation spans cannot exceed the source paragraph")
}

fn first_selection(layout: &DocumentLayout) -> Option<BrowserSelection> {
    let first = layout.pages.iter().flat_map(|page| &page.lines).next()?;
    let point = Point {
        paragraph_id: first.paragraph_id.clone(),
        utf16: first.text_range.start_utf16,
    };
    Some(BrowserSelection {
        anchor: point.clone(),
        focus: point,
    })
}

#[derive(Default)]
struct LayoutOutput {
    bytes: Vec<u8>,
    exceeded: bool,
}

impl Write for LayoutOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.bytes.len().saturating_add(bytes.len()) > MAX_LAYOUT_RESPONSE_BYTES {
            self.exceeded = true;
            return Err(io::Error::other("layout response byte budget exceeded"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
