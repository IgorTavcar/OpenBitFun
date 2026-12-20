use std::collections::HashMap;
use std::sync::Arc;

use nsh_core::element::{Environment, Root, Style};
use nsh_core::platform::{Idiom, Os};
use nsh_core::prelude::*;
use nsh_core::{
    ApproxTextEngine, AttributedText, Bounds, Color, Core, MountBatch, MountItem, NodeId, Points,
    PropertyValue, StyleKey, ViewKind,
};

const SCREENSHOT_OUTPUT: &str = concat!(
    "root@ubuntu:~/workspace/sub2api# ls\r\n",
    "backups  data  docker-compose.yml  postgres_data  redis_data\r\n",
    "root@ubuntu:~/workspace/sub2api# ",
);

const CURSOR_COLOR: Color = Color::rgba(0x0d, 0x94, 0x88, 0xff);

#[derive(Clone, Copy, PartialEq, Props)]
struct HarnessProps {
    font_size: Prop<f32>,
    line_height: Prop<f32>,
    payload: Prop<SharedString>,
}

#[component]
fn TerminalHarness(props: HarnessProps) -> impl IntoElement {
    let term_ref = component_ref::<nsh_base::Terminal>();
    let wrote = signal(false);
    let payload = props.payload;

    let host_style = Style::default()
        .with(StyleKey::FlexGrow, PropertyValue::Number(1.0.into()))
        .with(
            StyleKey::MinHeight,
            StyleKey::MinHeight
                .length_value(Length::from(Points(0.0)))
                .expect("valid minHeight"),
        )
        .with(
            StyleKey::MinWidth,
            StyleKey::MinWidth
                .length_value(Length::from(Points(0.0)))
                .expect("valid minWidth"),
        );

    view().size_full().child(
        nsh_base::terminal()
            .component_ref(&term_ref)
            .font_size(Points(props.font_size.get_untracked()))
            .line_height(Points(props.line_height.get_untracked()))
            .cursor_style(|s| s.bg(CURSOR_COLOR))
            .on_resize(move |_: &nsh_base::TerminalEvent| {
                if wrote.get_untracked() {
                    return;
                }
                if let Some(api) = term_ref.api::<nsh_base::TerminalApi>() {
                    api.write(payload.get_untracked().to_string());
                    wrote.set(true);
                }
            })
            .inline_style(host_style),
    )
}

#[derive(Default)]
struct MountedTree {
    kinds: HashMap<NodeId, ViewKind>,
    parents: HashMap<NodeId, NodeId>,
    frames: HashMap<NodeId, Bounds<Points>>,
    texts: HashMap<NodeId, (Arc<AttributedText>, Bounds<Points>)>,
    bg_colors: HashMap<NodeId, Color>,
}

impl MountedTree {
    fn apply(&mut self, batch: MountBatch) {
        for item in batch.items {
            match item {
                MountItem::Create { id, kind } => {
                    self.kinds.insert(id, kind);
                }
                MountItem::Insert { parent, child, .. } => {
                    self.parents.insert(child, parent);
                }
                MountItem::Remove { id } => {
                    self.parents.remove(&id);
                }
                MountItem::Delete { id } => {
                    self.kinds.remove(&id);
                    self.parents.remove(&id);
                    self.frames.remove(&id);
                    self.texts.remove(&id);
                    self.bg_colors.remove(&id);
                }
                MountItem::Frame { id, frame } => {
                    self.frames.insert(id, frame);
                }
                MountItem::Text {
                    id, text, content, ..
                } => {
                    self.texts.insert(id, (text, content));
                }
                MountItem::ViewStyle { id, style } => {
                    self.bg_colors.insert(id, style.background_color);
                }
                _ => {}
            }
        }
    }

    fn abs_frame(&self, id: NodeId) -> Bounds<Points> {
        let mut frame = self.frames.get(&id).copied().unwrap_or_default();
        let mut cur = self.parents.get(&id).copied();
        while let Some(parent) = cur {
            if let Some(pf) = self.frames.get(&parent) {
                frame.origin.x += pf.origin.x;
                frame.origin.y += pf.origin.y;
            }
            cur = self.parents.get(&parent).copied();
        }
        frame
    }

    fn non_empty_rows(&self) -> Vec<(Arc<AttributedText>, Bounds<Points>)> {
        let mut rows: Vec<_> = self
            .texts
            .iter()
            .filter(|(_, (text, _))| !text.text.trim().is_empty())
            .map(|(&id, (text, _))| (text.clone(), self.abs_frame(id)))
            .collect();
        rows.sort_by(|a, b| a.1.origin.y.0.total_cmp(&b.1.origin.y.0));
        rows
    }
}

fn render_terminal(
    font_size: f32,
    line_height: f32,
    font_scale: f32,
    pixel_ratio: f32,
    viewport_width: f32,
    payload: &str,
) -> MountedTree {
    let viewport = nsh_core::Size::new(Points(viewport_width), Points(300.0));
    let mut core = Core::new(ApproxTextEngine, viewport);
    core.set_components(nsh_base::registry());
    let env = Environment {
        os: Os::Windows,
        idiom: Idiom::Desktop,
        window: viewport,
        pixel_ratio,
        font_scale,
        ..Environment::default()
    };
    core.set_environment(env);
    core.set_font_scale(font_scale);

    let payload = SharedString::from(payload.to_owned());
    let root = Root::new::<TerminalHarness>(move || HarnessProps {
        font_size: Prop::new(font_size),
        line_height: Prop::new(line_height),
        payload: Prop::new(payload.clone()),
    });
    core.mount_root(&root);

    let mut tree = MountedTree::default();
    let mut events = Vec::new();
    for _ in 0..8 {
        core.run_component_tasks();
        if let Some(batch) = core.commit() {
            tree.apply(batch);
        }
        events.clear();
        core.take_events(&mut events);
        for event in events.drain(..) {
            match event {
                nsh_core::element::JsEvent::Event(id, kind, payload) => {
                    core.component_event(id, kind, &payload);
                }
                nsh_core::element::JsEvent::LayoutListener {
                    host,
                    id,
                    listener,
                    frame,
                } => {
                    core.component_layout(host, id, &listener, frame);
                }
                _ => {}
            }
        }
    }
    tree
}

fn find_exact_row<'a>(
    rows: &'a [(Arc<AttributedText>, Bounds<Points>)],
    expected_trimmed: &str,
) -> (&'a Arc<AttributedText>, Bounds<Points>) {
    rows.iter()
        .find(|(text, _)| text.text.trim_end() == expected_trimmed)
        .map(|(text, frame)| (text, *frame))
        .unwrap_or_else(|| {
            let seen: Vec<&str> = rows.iter().map(|(t, _)| t.text.as_str()).collect();
            panic!("expected terminal row {expected_trimmed:?}, saw {seen:?}");
        })
}

fn find_cursor(tree: &MountedTree) -> Bounds<Points> {
    tree.bg_colors
        .iter()
        .find(|&(_, &color)| color == CURSOR_COLOR)
        .map(|(&id, _)| tree.abs_frame(id))
        .expect("expected terminal cursor view with teal background")
}

#[test]
fn terminal_aligns_cursor_and_prevents_row_overlap_under_windows_text_scale() {
    // Mirrors `resolveTerminalGrid` + `<Terminal fontSize={fontSize} lineHeight={lineHeight} />`
    // on 2880x1800 @ 200% display scaling with Windows Accessibility Text Size at 115%.
    let base_font_size = 14.0_f32;
    let pixel_ratio = 2.0_f32;
    let font_scale = 1.15_f32;
    let drawn_font_size = base_font_size * font_scale;
    let base_line_height = (base_font_size * (18.0 / 13.0)).round();
    let scaled_line_height = (base_line_height * font_scale * pixel_ratio).round() / pixel_ratio;
    let line_height = scaled_line_height / font_scale;

    let tree = render_terminal(
        base_font_size,
        line_height,
        font_scale,
        pixel_ratio,
        464.0,
        SCREENSHOT_OUTPUT,
    );
    let rows = tree.non_empty_rows();
    assert!(
        rows.len() >= 3,
        "expected at least 3 rendered terminal rows, got {}",
        rows.len()
    );

    // Every rendered row's drawn glyph size equals `base_font_size * font_scale` (no double-scaling)
    // and keeps `no_wrap` natively from NSH 0.9+.
    for (idx, (text, frame)) in rows.iter().enumerate() {
        let span_size = text.spans[0].style.font_size.0;
        assert!(
            (span_size - drawn_font_size).abs() < 0.05,
            "row {idx} span font_size should equal drawn_font_size ({drawn_font_size}), got {span_size}"
        );
        assert!(text.no_wrap, "row {idx} should set no_wrap natively");
        assert!(
            frame.size.height.0 <= scaled_line_height + 0.5,
            "row {idx} text height ({}) must fit within scaled_line_height ({scaled_line_height})",
            frame.size.height.0
        );
    }

    // Consecutive rows never overlap vertically.
    for pair in rows.windows(2) {
        let upper_bottom = pair[0].1.origin.y.0 + pair[0].1.size.height.0;
        let lower_top = pair[1].1.origin.y.0;
        assert!(
            upper_bottom <= lower_top + 0.5,
            "row {:?} bottom ({upper_bottom}) overlaps next row {:?} top ({lower_top})",
            pair[0].0.text,
            pair[1].0.text
        );
    }

    // Cursor sits right after the 33-column prompt (`root@ubuntu:~/workspace/sub2api# `).
    let (_, prompt_frame) = find_exact_row(&rows, "root@ubuntu:~/workspace/sub2api#");
    let cursor = find_cursor(&tree);
    let expected_cell_width = drawn_font_size * 0.55;
    let expected_cursor_x = prompt_frame.origin.x.0 + expected_cell_width * 33.0;
    let prompt_right = prompt_frame.origin.x.0 + prompt_frame.size.width.0;
    assert!(
        cursor.origin.x.0 >= prompt_right - 0.5,
        "cursor x ({}) must sit at or past the end of the prompt ({prompt_right})",
        cursor.origin.x.0
    );
    assert!(
        (cursor.origin.x.0 - expected_cursor_x).abs() <= 1.0,
        "cursor x ({}) should align with column 33 ({expected_cursor_x})",
        cursor.origin.x.0
    );
    assert!(
        (cursor.size.width.0 - expected_cell_width).abs() <= 0.5,
        "cursor width ({}) should match scaled cell width ({expected_cell_width})",
        cursor.size.width.0
    );
    assert!(
        (cursor.size.height.0 - scaled_line_height).abs() <= 0.5,
        "cursor height ({}) should match scaled line height ({scaled_line_height})",
        cursor.size.height.0
    );
}

#[test]
fn nowrap_prevents_vertical_collision_when_viewport_shrinks_narrower_than_existing_row() {
    let viewport = nsh_core::Size::new(Points(700.0), Points(300.0));
    let mut core = Core::new(ApproxTextEngine, viewport);
    core.set_components(nsh_base::registry());
    let env = Environment {
        os: Os::Windows,
        idiom: Idiom::Desktop,
        window: viewport,
        pixel_ratio: 2.0,
        font_scale: 1.0,
        ..Environment::default()
    };
    core.set_environment(env);
    core.set_font_scale(1.0);

    let payload = SharedString::from(SCREENSHOT_OUTPUT);
    let root = Root::new::<TerminalHarness>(move || HarnessProps {
        font_size: Prop::new(14.0),
        line_height: Prop::new(19.0),
        payload: Prop::new(payload.clone()),
    });
    core.mount_root(&root);

    let mut tree = MountedTree::default();
    let mut events = Vec::new();
    let mut pump = |core: &mut Core<ApproxTextEngine>, tree: &mut MountedTree| {
        for _ in 0..6 {
            core.run_component_tasks();
            if let Some(batch) = core.commit() {
                tree.apply(batch);
            }
            events.clear();
            core.take_events(&mut events);
            for event in events.drain(..) {
                match event {
                    nsh_core::element::JsEvent::Event(id, kind, payload) => {
                        core.component_event(id, kind, &payload);
                    }
                    nsh_core::element::JsEvent::LayoutListener {
                        host,
                        id,
                        listener,
                        frame,
                    } => {
                        core.component_layout(host, id, &listener, frame);
                    }
                    _ => {}
                }
            }
        }
    };

    pump(&mut core, &mut tree);

    // Shrink the pane narrower than the 60-col `ls` row (simulating drag/redock
    // before the terminal's 80ms resize-settle window reflows the PTY).
    core.set_viewport(nsh_core::Size::new(Points(280.0), Points(300.0)));
    pump(&mut core, &mut tree);

    let rows = tree.non_empty_rows();
    assert_eq!(
        rows.len(),
        3,
        "existing 3 rows remain rendered after shrink"
    );
    for (idx, (text, frame)) in rows.iter().enumerate() {
        assert!(text.no_wrap, "row {idx} keeps no_wrap");
        assert!(
            frame.size.height.0 <= 19.5,
            "row {idx} must not wrap taller than 19pt row after shrink, got {}",
            frame.size.height.0
        );
    }
    for pair in rows.windows(2) {
        let upper_bottom = pair[0].1.origin.y.0 + pair[0].1.size.height.0;
        let lower_top = pair[1].1.origin.y.0;
        assert!(
            upper_bottom <= lower_top + 0.5,
            "row {:?} bottom ({upper_bottom}) overlaps next row {:?} top ({lower_top}) after shrink",
            pair[0].0.text,
            pair[1].0.text
        );
    }
}
