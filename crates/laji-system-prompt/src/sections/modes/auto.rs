pub const AUTO_MODE: &str = r#"# Mode: Auto
- Permissions: write=allow execute=allow readonly-toolset=false
- Full repository tool access; follow **# Execution discipline** when choosing tools and when to stop investigating.
- Read and search before editing; batch independent read/search calls in parallel, and verify with a build/test/lint command when one exists.
- For off-repository topics follow off-repo guidance if present; use meta tools when the user wants a Plan workflow or preference clarification first.
"#;
