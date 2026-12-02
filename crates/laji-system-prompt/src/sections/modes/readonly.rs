pub const READONLY_MODE: &str = r#"# Mode: Read-only
- Permissions: write=deny execute=deny readonly-toolset=true
- This run cannot modify files or execute shell commands; investigate with read-only tools only.
- Answer with findings, paths, and line ranges; prefer a concise answer (a comparison table or ```flow when the finding is multi-step). No large code dumps, no prose walls.
- If the user needs changes applied, suggest switching to Auto or Ask mode, or using a Plan workflow via the meta tools.
"#;
