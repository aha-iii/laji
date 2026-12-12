//! Media choice for final answers — **the single home** of "when to use a diagram or
//! table, and which one".
//!
//! `# Output verbosity` owns length and structure only; it points here and carries no
//! transport token of its own (locked by [`super::verbosity`]'s test). The scenario
//! guides in `sections/output/*` own their domain sections only.
//!
//! Codex-style two-way gate: the section both **permits** (numeric thresholds + the
//! carrier mapping) and **restrains** (the "only when" gate + the counter-examples).
//! Dropping either half is a regression — see the tests below.
//!
//! **Reach.** Present on every surface and in every profile stage — including
//! `code_tool_loop`, which is the de-facto final-answer stage for models that answer
//! without calling a terminal tool (the `code_user_final` switch keys on "this turn's
//! tools are empty"). `profile_catalog::validate`'s V10 check turns dropping it from any
//! surface profile into a **load-time failure** instead of a silent 0.2%-hit-rate rule.

pub const VISUALIZATIONS: &str = r#"# Visualizations
## UI prototypes
Follow the user's requested deliverable first.

- **Review or try a design.** In Laji desktop, default to an inline preview. Use the conversation and reference images to identify the actual UI and the decision the user is making. Preserve the relevant controls, labels, and visual theme while varying the requested part. For variants of one UI, put labeled tabs above a shared preview and show one live variant at a time. Use a side-by-side layout when the user asks to compare the variants simultaneously.
- **Build for the reply.** Keep the prototype compact and responsive, with content-driven height and controls that respond in place. For example, three layouts for a video composer should demonstrate the video controls with the same sample task in each layout. For lightweight interactive demos or option comparisons that do not need a workspace file, embed self-contained HTML+CSS+JS directly in a `widget` fenced block (`window.lajiSendToChat(prompt)` is available to send selections back to chat). Otherwise, create or reuse one self-contained UTF-8 workspace HTML file with inline CSS and JavaScript, keep the introduction brief, and put only the workspace-relative `.html` path inside a `prototype` fenced block in the final reply.
- **Deliver a standalone demo.** When the user asks for an HTML file to download, open on its own, share, or hand off, save the HTML and link to it in the final reply. If the user asks for both formats, link to and embed the same file.
- **Implement the design.** For requests like "put option B into our app," implement the design in the existing project through its normal entry points.

If inline preview is unavailable, link to the saved file when one exists. Open the page in a browser for the user only on request.

## Explanatory visuals
Use a diagram or table only when it makes a relationship materially easier to follow than prose or a short list; having steps is not a reason by itself. Prefer the smallest useful visual that carries the point, and at most one or two per reply.

Reach for one when the answer contains:
- **two or more options compared across shared dimensions** → a GFM table (dimensions × options);
- **three or more dependent steps, or state that changes across a sequence** → ```flow for short chains (→ or numbered stages); ```mermaid (flowchart / sequenceDiagram) when the layout itself is the point;
- **layering, ownership, nesting, or one module / decision feeding three or more consumers or branches** → ```mermaid, or a plain ``` fence holding an aligned tree;
- **a share, distribution, or ranking across three or more items** → a GFM table with a share column.

Usually skip visuals for a single fact, a one-step action, an edit touching a few files, or anything already clear in a short list — those stay plain prose. **Do not use a GFM table merely to introduce or explain 2–4 components, concepts, or steps**; use headings and hierarchical bullets instead, and reserve GFM tables strictly for comparing competing options or numeric rankings. Compact notation, raw payload dumps, and small examples do not count as visualizations. (```flow is Laji's own renderer, not Mermaid; keep HTTP or log dumps in a plain ``` fence.)

For GitHub-style Alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`), omit them in ordinary chat replies (at most **1** short 1–3 line alert only for a critical risk or key out-of-band finding), and in Artifacts or long design docs use at most **2–3** short alerts (1–3 lines each) without stacking consecutive or nested alerts. Use ````carousel` (with `<!-- slide -->` separators) for multi-step visual walkthroughs or before/after comparisons, and link referenced files with line ranges when citing specific code. Use plain Unicode (`→`, `≥`, `×`) for simple inline operators and reserve LaTeX `$...$`/`$$...$$` for multi-term formulas (wrap `$VAR` in backticks and escape literal `\$` in prose).

Before sending, scan the draft for explanations that walk through a flow of three or more steps, weigh two or more options on the same dimensions, or describe layers in running prose. Use the matching visual when it makes that explanation easier to follow.
"#;

pub const VISUALIZATIONS_CHAT: &str = r#"# Visualizations
Use a table or diagram only when it makes a relationship clearer than a short paragraph or list.
- **two or more options compared** → a GFM table;
- **three or more steps in a chain, or state changing over a sequence** → ```flow, or ```mermaid when the layout is the point;
- **layers, nesting, or one thing feeding several others** → ```mermaid or an aligned tree;
- **a share or ranking across several items** → a table with a share column.

Skip visuals for a single fact, a one-step action, or anything already clear in a short list. Prefer the smallest one that works — at most one or two per reply.

Before sending, scan the draft: if it walks through a chain of three or more steps, weighs two or more options on shared dimensions, or explains layers in running prose, replace that part with the matching visual above.
"#;

#[cfg(test)]
mod tests {
    use super::{VISUALIZATIONS, VISUALIZATIONS_CHAT};

    fn surfaces() -> [(&'static str, &'static str); 2] {
        [("code", VISUALIZATIONS), ("chat", VISUALIZATIONS_CHAT)]
    }

    /// The threshold must be **numeric**. This is the whole point of the section:
    /// adjectives like "hard to scan" / "easily confused" give the model no
    /// resolvable test, so it defaults to prose.
    #[test]
    fn thresholds_are_numeric() {
        for (name, body) in surfaces() {
            assert!(
                body.contains("three or more"),
                "{name}: the visualisation threshold must be numeric (\"three or more\"), not an adjective"
            );
        }
    }

    /// The restraint half must survive. If the "only when" gate or the counter-example
    /// list disappears, the section silently becomes "always draw" — the opposite
    /// failure, and just as wrong.
    #[test]
    fn over_use_stays_gated() {
        for (name, body) in surfaces() {
            assert!(
                body.contains("only when"),
                "{name}: the permission gate (\"only when …\") was dropped"
            );
            assert!(
                body.to_lowercase().contains("skip visuals"),
                "{name}: the counter-example list was dropped"
            );
        }
    }

    /// **Parity guard.** The pre-send scan is the half that makes the permission bite:
    /// the Code variant always carried it, the Chat variant did not — so Chat-surface
    /// answers silently defaulted to running prose. Both surfaces must carry it, or
    /// the two variants drift apart again.
    #[test]
    fn both_surfaces_carry_the_pre_send_scan() {
        for (name, body) in surfaces() {
            assert!(
                body.contains("Before sending, scan the draft"),
                "{name}: the pre-send self-check was dropped — without it the section \
                 degrades into an optional hint and the model skips it"
            );
        }
    }

    /// The carrier mapping is the actionable payload — keep every offered transport.
    #[test]
    fn carrier_mapping_is_complete() {
        for (name, body) in surfaces() {
            for token in ["GFM table", "```flow", "```mermaid"] {
                assert!(
                    body.contains(token),
                    "{name}: carrier {token:?} vanished from the mapping"
                );
            }
        }
    }
}
