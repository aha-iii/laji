//! 回归：recloud entity-reads MCP 工具 schema 经展平后须通过网关校验。

use std::fs;
use std::path::PathBuf;

use laji_core::{prepare_and_validate_mcp_tool_parameters_schema, validate_tool_parameters_schema};

fn fixture_path(relative: &str) -> Option<PathBuf> {
    let candidates = [
        PathBuf::from(relative),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn load_tool_schema(relative: &str) -> Option<serde_json::Value> {
    let path = fixture_path(relative)?;
    let raw = fs::read_to_string(path).ok()?;
    let tool: serde_json::Value = serde_json::from_str(&raw).ok()?;
    Some(tool["arguments"].clone())
}

#[test]
fn recloud_search_schema_prepares_for_llm_gateway() {
    let Some(schema) = load_tool_schema(
        "/mnt/c/Users/EDY/.cursor/projects/d-workspace-waf/mcps/user-recloud-mcp-entity-reads-s1crm/tools/search.json",
    ) else {
        eprintln!("recloud search.json fixture not found; skipping");
        return;
    };
    assert!(
        validate_tool_parameters_schema(&schema).is_err(),
        "raw MCP schema should still be invalid before prepare"
    );
    let prepared = prepare_and_validate_mcp_tool_parameters_schema(&schema)
        .expect("prepare recloud search schema");
    assert!(validate_tool_parameters_schema(&prepared).is_ok());
    assert!(prepared.get("$ref").is_none());
    assert!(prepared.get("$defs").is_none());
}

#[test]
fn recloud_salesone_retrieve_records_schema_prepares_for_llm_gateway() {
    let Some(schema) = load_tool_schema(
        "/mnt/c/Users/EDY/.cursor/projects/d-workspace-waf/mcps/user-recloud-mcp-entity-reads-salesone/tools/retrieveRecords.json",
    ) else {
        eprintln!("salesone retrieveRecords.json fixture not found; skipping");
        return;
    };
    let prepared = prepare_and_validate_mcp_tool_parameters_schema(&schema)
        .expect("prepare salesone retrieveRecords schema");
    assert!(validate_tool_parameters_schema(&prepared).is_ok());
}
