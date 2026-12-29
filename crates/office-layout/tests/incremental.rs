//! A reused engine must be indistinguishable from a new one after any edit.
use office_core::{
    Block, CharacterFormat, Document, DocumentMetadata, HalfPoints, Id, ListKind, NamedStyle,
    Paragraph, ParagraphFormat, Section, TextRun, Twips,
};
use office_layout::{DocumentLayout, LayoutEngine, LayoutOptions, layout_document};

fn id(value: &str) -> Id {
    Id::new(value).unwrap()
}

fn paragraph(index: usize, text: &str) -> Paragraph {
    let mut run = TextRun::new(text);
    run.format.bold = Some(index.is_multiple_of(7));
    let paragraph = Paragraph::new(id(&format!("p{index}")), vec![run])
        .with_style(id("body"))
        .with_format(ParagraphFormat {
            keep_with_next: Some(index.is_multiple_of(9)),
            ..Default::default()
        });
    if index % 5 == 1 || index % 5 == 2 {
        paragraph.with_list(Some(ListKind::Numbered))
    } else {
        paragraph
    }
}

fn document(paragraphs: Vec<Paragraph>, size: u32) -> Document {
    let mut style = NamedStyle::new(id("body"), "Body");
    style.character_format = CharacterFormat {
        font_size: Some(HalfPoints(size)),
        // Not in the catalog, so every paragraph also reports a notice.
        font_family: Some("Missing Family".into()),
        ..Default::default()
    };
    Document::from_parts(
        id("incremental"),
        DocumentMetadata::default(),
        vec![Section::new(
            id("s"),
            paragraphs.into_iter().map(Block::Paragraph).collect(),
        )],
        vec![style],
    )
    .unwrap()
}

/// Everything except outline numbering, which sessions keep stable instead.
fn by_glyph(layout: &DocumentLayout) -> impl PartialEq + std::fmt::Debug {
    let mut pages = layout.pages.clone();
    let mut used = Vec::new();
    for glyph in pages
        .iter_mut()
        .flat_map(|page| &mut page.lines)
        .flat_map(|line| &mut line.glyphs)
    {
        let outline = &layout.outlines[glyph.outline_id as usize];
        assert_eq!(outline.id, glyph.outline_id);
        used.push((
            outline.font_id.clone(),
            outline.glyph_id,
            outline.path.clone(),
        ));
        glyph.outline_id = 0;
    }
    (pages, used, layout.diagnostics.clone())
}

#[test]
fn every_edit_matches_a_layout_computed_from_scratch() {
    let words = "Plain words that wrap over the end of a line, with Unicode e\u{301} and العربية. ";
    let mut paragraphs: Vec<_> = (0..160)
        .map(|index| paragraph(index, &words.repeat(1 + index % 4)))
        .collect();
    let mut size = 24;
    let mut options = LayoutOptions::default();
    let mut engine = LayoutEngine::new().unwrap();
    let mut session = LayoutEngine::new().unwrap();
    let mut previous: Option<DocumentLayout> = None;
    for step in 0..12 {
        match step {
            1 => paragraphs[3] = paragraph(3, "Zebra & quartz: 0123"),
            2 => drop(paragraphs.remove(1)),
            3 => paragraphs.insert(40, paragraph(500, "Inserted")),
            4 => paragraphs.swap(6, 90),
            5 => size = 30,
            6 => options.spacing_after = Twips(400),
            7 => options.page_margins.left = Twips(2_000),
            8 => options.font_family = "Tinos".into(),
            9 => paragraphs[159] = paragraph(159, "The end."),
            10 => paragraphs.truncate(20),
            11 => paragraphs.clear(),
            _ => {}
        }
        let document = document(paragraphs.clone(), size);
        let fresh = layout_document(&document, &options).unwrap();
        assert_eq!(
            engine.layout_document(&document, &options).unwrap(),
            fresh,
            "step {step}"
        );
        let current = session.layout_session(&document, &options).unwrap();
        assert!(by_glyph(&current) == by_glyph(&fresh), "step {step}");
        if let Some(previous) = &previous {
            assert!(current.outlines.starts_with(&previous.outlines));
        }
        previous = Some(current);
    }
}
