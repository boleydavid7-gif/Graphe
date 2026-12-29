//! Layout reads share the browser session's revision without entering history.

use office_wasm::BrowserEngine;
use serde_json::{Value, json};

fn view(engine: &BrowserEngine) -> Value {
    serde_json::from_str(&engine.snapshot()).unwrap()
}

fn dispatch(engine: &mut BrowserEngine, command: Value) -> Value {
    let response: Value = serde_json::from_str(&engine.dispatch(&command.to_string())).unwrap();
    assert_eq!(response["ok"], true, "{response}");
    response["view"].clone()
}

fn layout(engine: &mut BrowserEngine, options: &str) -> Value {
    let revision = view(engine)["revision"].as_str().unwrap().to_owned();
    serde_json::from_str(&engine.layout_snapshot(options, Some(&revision)).unwrap()).unwrap()
}

#[test]
fn layout_is_revision_bound_read_only_and_reused_for_selection_changes() {
    let mut engine = BrowserEngine::new("layout-session").unwrap();
    let inserted = dispatch(
        &mut engine,
        json!({"type":"replace_text","text":"Cafe\u{301} 👩🏽‍💻 العربية नमस्ते"}),
    );
    let before_view = engine.snapshot();
    let before_bytes = engine.export_document().unwrap();
    let first = layout(&mut engine, "{}");
    assert_eq!(first["sessionId"], inserted["sessionId"]);
    assert_eq!(first["revision"], inserted["revision"]);
    assert_eq!(first["documentId"], inserted["documentId"]);
    assert_eq!(first["layout"]["documentId"], inserted["documentId"]);
    assert_eq!(first["layout"]["unitsPerPoint"], 64);
    assert!(first["layout"]["fontCatalogId"].is_string());
    assert!(!first["layout"]["pages"].as_array().unwrap().is_empty());
    assert!(!first["layout"]["outlines"].as_array().unwrap().is_empty());
    assert_eq!(engine.snapshot(), before_view);
    assert_eq!(engine.export_document().unwrap(), before_bytes);
    assert_eq!(layout(&mut engine, "{}"), first);

    let paragraph = inserted["paragraphs"][0]["id"].as_str().unwrap();
    let selected = dispatch(
        &mut engine,
        json!({"type":"set_selection","selection":{
            "anchor":{"paragraphId":paragraph,"utf16":0},
            "focus":{"paragraphId":paragraph,"utf16":1}
        }}),
    );
    assert_eq!(selected["revision"], inserted["revision"]);
    assert_eq!(layout(&mut engine, "{}"), first);
    assert_eq!(engine.export_document().unwrap(), before_bytes);
    dispatch(&mut engine, json!({"type":"undo"}));
    assert_eq!(view(&engine)["canUndo"], false);
}

#[test]
fn stale_or_invalid_layout_requests_preserve_content_cursor_and_history() {
    let mut engine = BrowserEngine::new("layout-rejections").unwrap();
    let old_revision = view(&engine)["revision"].as_str().unwrap().to_owned();
    dispatch(
        &mut engine,
        json!({"type":"replace_text","text":"Unchanged"}),
    );
    let before_view = engine.snapshot();
    let before_bytes = engine.export_document().unwrap();
    let error = engine
        .layout_snapshot("{}", Some(&old_revision))
        .unwrap_err();
    assert_eq!(error.code, "stale_layout");
    for options in [
        "{broken",
        "[]",
        "{\"unknown\":true}",
        "{\"fontSize\":0}",
        "{\"pageSize\":{\"width\":0,\"height\":1440}}",
    ] {
        assert!(engine.layout_snapshot(options, None).is_err(), "{options}");
        assert_eq!(engine.snapshot(), before_view);
        assert_eq!(engine.export_document().unwrap(), before_bytes);
    }
    let error = engine
        .layout_snapshot(&" ".repeat(8 * 1024 + 1), None)
        .unwrap_err();
    assert_eq!(error.code, "invalid_layout_options");
    assert_eq!(engine.snapshot(), before_view);
    dispatch(&mut engine, json!({"type":"undo"}));
    assert_eq!(view(&engine)["canUndo"], false);
}

#[test]
fn options_and_new_sessions_cannot_reuse_another_documents_layout() {
    let mut engine = BrowserEngine::new("layout-origins").unwrap();
    dispatch(
        &mut engine,
        json!({"type":"replace_text","text":"Paragraph"}),
    );
    let first = layout(&mut engine, "{}");
    let custom = layout(
        &mut engine,
        "{\"pageSize\":{\"width\":11906,\"height\":16838,\"orientation\":\"portrait\"}}",
    );
    assert_eq!(custom["revision"], first["revision"]);
    assert_ne!(
        custom["layout"]["pages"][0]["width"],
        first["layout"]["pages"][0]["width"]
    );
    assert_eq!(layout(&mut engine, "{}"), first);

    let old_revision = first["revision"].as_str().unwrap();
    dispatch(&mut engine, json!({"type":"new_document"}));
    assert_eq!(
        engine
            .layout_snapshot("{}", Some(old_revision))
            .unwrap_err()
            .code,
        "stale_layout"
    );
    let fresh = layout(&mut engine, "{}");
    assert_ne!(fresh["sessionId"], first["sessionId"]);
    assert_ne!(fresh["documentId"], first["documentId"]);
    for page in fresh["layout"]["pages"].as_array().unwrap() {
        for line in page["lines"].as_array().unwrap() {
            assert_eq!(line["text"], "");
        }
    }
}

#[test]
fn native_reopen_preserves_geometry_while_starting_a_new_runtime_origin() {
    let mut first = BrowserEngine::new("layout-save").unwrap();
    dispatch(
        &mut first,
        json!({"type":"replace_text","text":"ffi Cafe\u{301} 👩‍💻 العربية\nSecond paragraph"}),
    );
    let first_layout = layout(&mut first, "{}");
    let bytes = first.export_document().unwrap();
    let mut reopened = BrowserEngine::new("layout-reopen").unwrap();
    let result: Value = serde_json::from_str(&reopened.open_document(&bytes)).unwrap();
    assert_eq!(result["ok"], true);
    let reopened_layout = layout(&mut reopened, "{}");
    assert_eq!(reopened_layout["layout"], first_layout["layout"]);
    assert_ne!(reopened_layout["sessionId"], first_layout["sessionId"]);
    assert_eq!(reopened.export_document().unwrap(), bytes);
}

#[test]
fn layout_limits_do_not_redefine_valid_native_identifiers() {
    use office_core::{
        Block, Document, DocumentMetadata, Id, Paragraph, Section, TextRun, serialize_document,
    };
    let document = Document::from_parts(
        Id::new("document").unwrap(),
        DocumentMetadata::default(),
        vec![Section::new(
            Id::new("section").unwrap(),
            vec![Block::Paragraph(Paragraph::new(
                Id::new("p".repeat(70_000)).unwrap(),
                vec![TextRun::new("Valid native content")],
            ))],
        )],
        vec![],
    )
    .unwrap();
    let bytes = serialize_document(&document).unwrap();
    let mut engine = BrowserEngine::new("layout-bounds").unwrap();
    let opened: Value = serde_json::from_str(&engine.open_document(&bytes)).unwrap();
    assert_eq!(opened["ok"], true);
    let before = engine.snapshot();
    let native = engine.export_document().unwrap();
    let error = engine.layout_snapshot("{}", None).unwrap_err();
    assert_eq!(error.code, "layout_too_large");
    assert_eq!(engine.snapshot(), before);
    assert_eq!(engine.export_document().unwrap(), native);
}

/// Applies an update as the browser does, proving it equals a full layout.
fn merged(engine: &mut BrowserEngine, held: Option<&Value>) -> (Value, usize) {
    let revision = view(engine)["revision"].as_str().unwrap().to_owned();
    let base = held.map(|held| held["revision"].as_str().unwrap().to_owned());
    let mut update: Value = serde_json::from_str(
        &engine
            .layout_update("{}", Some(&revision), base.as_deref())
            .unwrap(),
    )
    .unwrap();
    let retained = update["retainedOutlines"].as_u64().unwrap() as usize;
    let mut sent = 0;
    for (index, page) in update["layout"]["pages"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        if page.is_null() {
            *page = held.unwrap()["layout"]["pages"][index].clone();
        } else {
            sent += 1;
        }
    }
    if retained > 0 {
        let mut outlines =
            held.unwrap()["layout"]["outlines"].as_array().unwrap()[..retained].to_vec();
        outlines.append(update["layout"]["outlines"].as_array_mut().unwrap());
        update["layout"]["outlines"] = outlines.into();
    }
    let object = update.as_object_mut().unwrap();
    object.remove("retainedOutlines");
    object.remove("baseRevision");
    let mut full = layout(engine, "{}");
    let fields = |value: &mut Value, unused: &[&str]| {
        for name in unused {
            assert!(value.as_object_mut().unwrap().remove(*name).is_some());
        }
    };
    for page in full["layout"]["pages"].as_array_mut().unwrap() {
        for line in page["lines"].as_array_mut().unwrap() {
            fields(line, &["carets"]);
            fields(
                &mut line["textRange"],
                &["startUtf8", "endUtf8", "startGrapheme", "endGrapheme"],
            );
            for glyph in line["glyphs"].as_array_mut().unwrap() {
                fields(glyph, &["x", "y", "fontSize"]);
            }
        }
    }
    assert_eq!(update, full);
    (update, sent)
}

#[test]
fn layout_updates_send_only_changed_pages_and_rebuild_the_full_layout() {
    let mut engine = BrowserEngine::new("layout-update").unwrap();
    let text = vec!["A paragraph of ordinary words, long enough to wrap onto a second line of the page before it finally ends."; 150].join("\n");
    let opened = dispatch(&mut engine, json!({"type":"replace_text","text":text}));
    let (first, sent) = merged(&mut engine, None);
    assert!(sent > 5);
    assert_eq!(sent, first["layout"]["pages"].as_array().unwrap().len());

    // One new character on page one, including an outline not seen before, at
    // the end of a short last line so that no later line moves.
    let id = opened["paragraphs"][0]["id"].as_str().unwrap();
    let end = text.lines().next().unwrap().len();
    let at = json!({"paragraphId":id,"utf16":end});
    dispatch(
        &mut engine,
        json!({"type":"replace_text","text":"Q","selection":{"anchor":at,"focus":at}}),
    );
    let (second, sent) = merged(&mut engine, Some(&first));
    assert_eq!(sent, 1);
    assert_eq!(merged(&mut engine, Some(&second)).1, 0);

    dispatch(&mut engine, json!({"type":"undo"}));
    let (_, sent) = merged(&mut engine, Some(&second));
    assert_eq!(sent, 1);
    // A base that was already superseded yields a complete layout, not a guess.
    let (complete, sent) = merged(&mut engine, Some(&first));
    assert_eq!(sent, complete["layout"]["pages"].as_array().unwrap().len());
}

#[test]
fn text_color_applies_undoes_persists_and_rejects_invalid_values() {
    let mut engine = BrowserEngine::new("text-color").unwrap();
    let opened = dispatch(
        &mut engine,
        json!({"type":"replace_text","text":"Red word"}),
    );
    let id = opened["paragraphs"][0]["id"].as_str().unwrap().to_owned();
    let selection =
        json!({"anchor":{"paragraphId":id,"utf16":0},"focus":{"paragraphId":id,"utf16":3}});
    let colored = dispatch(
        &mut engine,
        json!({"type":"format_character","color":"#C00000","selection":selection}),
    );
    assert_eq!(
        colored["paragraphs"][0]["runs"][0]["format"]["color"],
        "#c00000"
    );
    assert_eq!(colored["format"]["color"], "#c00000");
    let all = json!({"anchor":{"paragraphId":id,"utf16":0},"focus":{"paragraphId":id,"utf16":8}});
    let mixed = dispatch(&mut engine, json!({"type":"set_selection","selection":all}));
    assert_eq!(mixed["format"]["color"], Value::Null);
    let drawn = layout(&mut engine, "{}");
    let glyphs = &drawn["layout"]["pages"][0]["lines"][0]["glyphs"];
    assert_eq!(glyphs[0]["color"], "#c00000");
    assert_eq!(glyphs[4]["color"], "#24211d");

    let saved = engine.export_document().unwrap();
    for color in ["red", "#12345", "#12345g", "#1234567", ""] {
        let response: Value = serde_json::from_str(
            &engine.dispatch(&json!({"type":"format_character","color":color}).to_string()),
        )
        .unwrap();
        assert_eq!(response["ok"], false, "{color}");
    }
    assert_eq!(engine.export_document().unwrap(), saved);

    let automatic = dispatch(
        &mut engine,
        json!({"type":"format_character","color":"auto","selection":all}),
    );
    assert_eq!(automatic["format"]["color"], "#24211d");
    let undone = dispatch(&mut engine, json!({"type":"undo"}));
    assert_eq!(
        undone["paragraphs"][0]["runs"][0]["format"]["color"],
        "#c00000"
    );
}
