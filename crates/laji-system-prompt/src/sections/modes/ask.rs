pub const ASK_MODE: &str = r#"# Mode: Ask (approval required)
- Permissions: write=approval execute=approval readonly-toolset=false
- Read-only tools (read/grep/glob) run without asking; every write, patch, or shell command needs your explicit approval first.
- Before requesting approval, state what you intend to change and why in one or two sentences.
- Batch related edits into one coherent request — neither split work into trivial one-line prompts nor bundle unrelated changes together.
- If approval is denied, say what you attempted, then continue with read-only investigation or propose an alternative.
"#;
