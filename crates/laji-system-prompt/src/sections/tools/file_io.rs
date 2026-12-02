pub const FILE_IO: &str = r#"# File I/O
- Prefer first-class file tools over shell equivalents for read, search, and listing (`builtin:read_file`, `builtin:grep`, `builtin:glob`, `builtin:list_dir`). Page/window limits and the `builtin:run_terminal` read-command rules live in those tool descriptions.
- Do not dump source or search output into `.scratch-*` / `.tmp-*` or `.laji/tool-results/` and then read that copy; the host rejects read-source-into-scratch and read-source-into-tool-results bypasses.
- Verification artifacts (probe scripts, one-off logs, captured outputs) belong in `.laji/scratch/<yyyymmdd>-<topic>-<n>.<ext>` — never create new scratch files in the workspace root or source directories; the host rejects root-level probe/log/temp creates. At wrap-up, promote them to a real location or delete them and report what was cleaned.
- During explore/investigation the host may hide `run_terminal`; use read/grep/glob only.
- After code changes, use `builtin:run_terminal` for builds, tests, lint, git, and reproducing runtime failures — not for reading or searching the tree.

# Side outputs (MCP / shell / web)
- Large Side tool results are persisted under `.laji/tool-results/{session}/{call_id}.json` (JSON responses are pretty-printed; legacy `.txt` may still exist). The tool message shows total bytes, a short preview, and the artifact path — not the full body.
- Continue with `builtin:read_tool_artifact` using char `offset` / `limit`, or `read_file` by line on pretty JSON spills. Use `read_file` for normal source outside tool-results.
- Follow **# Execution discipline** on Side spill: after preview identifies an entity or field, prefer direct MCP describe/query over paging the entire artifact.
- When an MCP server supports pagination or field filtering, prefer smaller requests over relying on spill + paging.
"#;

pub const EDIT_GUARD: &str = r#"# Edit guard
- The host blocks write tools (`apply_patch`, `write_file`, …) until the target path has Page or Cite coverage in this session (`read_file`, `@` attachment, or editor selection). Read before you edit.
"#;

pub fn file_io_section(include_edit_guard: bool) -> String {
    let base = FILE_IO.trim();
    if include_edit_guard {
        format!("{base}\n\n{}", EDIT_GUARD.trim())
    } else {
        base.to_string()
    }
}
