//! `GetConfig` / `UpdateConfig` 的落地：白名单键的生效值读写。
//!
//! 为什么需要这一对：设置页的值此前只能走应用侧 settings 并随 `CreateRunRequest` 传参，
//! 于是「界面显示」与「daemon 生效」可能是两份不同的值（Claude Code #29026 同类缺陷）。
//! 这里的口径是：
//! - 读：只返回**白名单键**的当前生效值；密钥类字段（api_key 等）永不返回。
//! - 写：只接受白名单键 → 校验范围 → 用 `toml_edit` **保注释**改 `config.toml` → 原子替换 → 重载。
//! - 返回：重载后**重新读回**的值，不做乐观更新。
//!
//! 没进 [`WHITELIST`] 的键既读不到也写不了 —— 受保护路径、出厂硬拒这类安全清单
//! 由 daemon 持有，不开放写入（见 `docs/安全设置-业界对照与PRD.md` 的 TCC 两条启示）。

use std::collections::BTreeMap;
use std::path::Path;

use laji_core::config::{AgentConfigFile, APPROVAL_TIMEOUT_MAX_SECS};
use laji_protocol::v1::ConfigEntry;

/// 一个可读（可能可写）的配置键。
struct KeySpec {
    /// 点分键，与 `config.toml` 的表 / 字段一致。
    key: &'static str,
    /// `u32` | `bool` | `path_list`。
    kind: &'static str,
    /// 稳定单位码（文案由客户端 i18n 决定）；空 = 无单位。
    unit: &'static str,
    min: Option<u64>,
    max: Option<u64>,
    /// 只读键：读得到、写不了（安全类清单走这条路）。
    readonly: bool,
}

/// 白名单 = 设置页允许看到 / 改动的键。
const WHITELIST: &[KeySpec] = &[
    KeySpec {
        key: "runtime.approval_timeout_secs",
        kind: "u32",
        unit: "sec",
        min: Some(0),
        max: Some(APPROVAL_TIMEOUT_MAX_SECS as u64),
        readonly: false,
    },
    KeySpec {
        key: "runtime.sandbox_extra_writable",
        kind: "path_list",
        unit: "",
        min: None,
        max: None,
        readonly: false,
    },
];

/// `path_list` 值的行分隔符：界面一行一个路径。
///
/// 不用逗号：路径可以含逗号（`/Users/a, b/out`），分隔符一旦歧义就会把
/// 用户写的一条路径拆成两条。换行不会出现在合法路径里。
const PATH_LIST_SEP: char = '\n';

/// 当前生效值 → 协议条目（顺序与白名单一致，客户端不必再排）。
pub fn entries(cfg: &AgentConfigFile) -> Vec<ConfigEntry> {
    WHITELIST.iter().map(|spec| entry(cfg, spec)).collect()
}

/// 单个键的生效条目（`UpdateConfig` 回读时按 key 复用）。
pub fn entry_for(cfg: &AgentConfigFile, key: &str) -> Option<ConfigEntry> {
    WHITELIST
        .iter()
        .find(|s| s.key == key)
        .map(|spec| entry(cfg, spec))
}

fn entry(cfg: &AgentConfigFile, spec: &KeySpec) -> ConfigEntry {
    ConfigEntry {
        key: spec.key.to_string(),
        value: read_value(cfg, spec.key),
        kind: spec.kind.to_string(),
        unit: spec.unit.to_string(),
        min: spec.min.map(|v| v.to_string()).unwrap_or_default(),
        max: spec.max.map(|v| v.to_string()).unwrap_or_default(),
        readonly: spec.readonly,
    }
}

fn read_value(cfg: &AgentConfigFile, key: &str) -> String {
    match key {
        "runtime.approval_timeout_secs" => cfg.runtime.approval_timeout_secs.to_string(),
        "runtime.sandbox_extra_writable" => {
            let sep = PATH_LIST_SEP.to_string();
            cfg.runtime.sandbox_extra_writable.join(&sep)
        }
        _ => String::new(),
    }
}

/// 校验 `values`，并把它写进 `config.toml` 文本（保留注释与其它内容）。
///
/// 只改文本、不落盘 —— 落盘交给 [`write_atomic`]，单测因此可以直接断言结果文本。
pub fn apply(text: &str, values: &BTreeMap<String, String>) -> Result<String, String> {
    let mut doc: toml_edit::DocumentMut = text
        .parse()
        .map_err(|e| format!("config.toml 解析失败：{e}"))?;
    for (key, raw) in values {
        let spec = WHITELIST
            .iter()
            .find(|s| s.key == key)
            .ok_or_else(|| format!("`{key}` 不在可改白名单里"))?;
        if spec.readonly {
            return Err(format!("`{key}` 只读，不能改"));
        }
        let value = raw.trim();
        match spec.kind {
            "u32" => set_u32(&mut doc, key, spec, value)?,
            "path_list" => set_path_list(&mut doc, key, value)?,
            other => return Err(format!("`{key}` 的类型 {other} 暂不支持写入")),
        }
    }
    Ok(doc.to_string())
}

fn set_u32(
    doc: &mut toml_edit::DocumentMut,
    key: &str,
    spec: &KeySpec,
    raw: &str,
) -> Result<(), String> {
    let n: u64 = raw
        .parse()
        .map_err(|_| format!("`{key}` 需要整数，收到 `{raw}`"))?;
    if let Some(min) = spec.min {
        if n < min {
            return Err(format!("`{key}` 不能小于 {min}"));
        }
    }
    if let Some(max) = spec.max {
        if n > max {
            return Err(format!("`{key}` 不能大于 {max}（硬上限）"));
        }
    }
    let (table, field) = key
        .rsplit_once('.')
        .ok_or_else(|| format!("键 `{key}` 缺少表名前缀，如 `runtime.xxx`"))?;
    if doc.get(table).is_none() {
        doc.insert(table, toml_edit::Item::Table(toml_edit::Table::new()));
    }
    let t = doc
        .get_mut(table)
        .and_then(toml_edit::Item::as_table_mut)
        .ok_or_else(|| format!("`[{table}]` 在 config.toml 里不是表"))?;
    t[field] = toml_edit::value(n as i64);
    Ok(())
}

/// `path_list`：一行一个路径，写成 TOML 字符串数组。
///
/// 只接受绝对路径或以 `~/` 开头的路径 —— 与 `RuntimeSection::sandbox_extra_writable_paths`
/// 的解析口径一致。相对路径在这里就拒掉：它最终会被 `filter_map` 静默丢弃，
/// 而用户会以为已放行（“写进去没生效”比“写的时候报错”难查得多）。
fn set_path_list(
    doc: &mut toml_edit::DocumentMut,
    key: &str,
    raw: &str,
) -> Result<(), String> {
    let mut arr = toml_edit::Array::new();
    for line in raw.lines() {
        let s = line.trim();
        if s.is_empty() {
            continue;
        }
        let looks_abs = s == "~" || s.starts_with("~/") || std::path::Path::new(s).is_absolute();
        if !looks_abs {
            return Err(format!(
                "`{key}` 的 `{s}` 不是绝对路径（需 `/...`、`C:\\...` 或 `~/...`）"
            ));
        }
        arr.push(s);
    }
    let (table, field) = key
        .rsplit_once('.')
        .ok_or_else(|| format!("键 `{key}` 缺少表名前缀，如 `runtime.xxx`"))?;
    if doc.get(table).is_none() {
        doc.insert(table, toml_edit::Item::Table(toml_edit::Table::new()));
    }
    let t = doc
        .get_mut(table)
        .and_then(toml_edit::Item::as_table_mut)
        .ok_or_else(|| format!("`[{table}]` 在 config.toml 里不是表"))?;
    t[field] = toml_edit::value(arr);
    Ok(())
}

/// 原子替换：同目录临时文件 + `rename`，避免「写了一半被读到」。
pub fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.toml");
    let tmp = dir.join(format!(".{name}.tmp{}", std::process::id()));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    const SAMPLE: &str = "\
# 顶部注释：别删我\n[runtime]\n# 审批等待上限（秒）\napproval_timeout_secs = 300\ntool_timeout_secs = 120\n\n[model]\ndefault = \"x\"\n";

    #[test]
    fn apply_keeps_comments_and_other_keys() {
        let next = apply(SAMPLE, &values(&[("runtime.approval_timeout_secs", "60")])).unwrap();
        assert!(next.contains("# 顶部注释：别删我"), "{next}");
        assert!(next.contains("# 审批等待上限（秒）"), "{next}");
        assert!(next.contains("tool_timeout_secs = 120"), "{next}");
        assert!(next.contains("default = \"x\""), "{next}");
        assert!(next.contains("approval_timeout_secs = 60"), "{next}");
        assert!(!next.contains("approval_timeout_secs = 300"), "{next}");
    }

    #[test]
    fn apply_creates_missing_table() {
        let next = apply(
            "[model]\ndefault = \"x\"\n",
            &values(&[("runtime.approval_timeout_secs", "45")]),
        )
        .unwrap();
        assert!(next.contains("[runtime]"), "{next}");
        assert!(next.contains("approval_timeout_secs = 45"), "{next}");
    }

    #[test]
    fn apply_rejects_unknown_key_and_out_of_range() {
        let err = apply(SAMPLE, &values(&[("permissions.mode", "yolo")])).unwrap_err();
        assert!(err.contains("白名单"), "{err}");

        let err = apply(SAMPLE, &values(&[("runtime.approval_timeout_secs", "301")])).unwrap_err();
        assert!(err.contains("硬上限"), "{err}");

        let err = apply(SAMPLE, &values(&[("runtime.approval_timeout_secs", "abc")])).unwrap_err();
        assert!(err.contains("需要整数"), "{err}");

        // 0 = 只用本 Run 墙钟，仍然是合法值。
        assert!(apply(SAMPLE, &values(&[("runtime.approval_timeout_secs", "0")])).is_ok());
    }

    /// 设置加载机制的核心契约：写回 `config.toml` 的文本，必须能被 daemon 的配置解析器
    /// 读回同一套语义 —— 即 `UpdateConfig` 写的与 `load_config_file` 读的是同一份契约。
    ///
    /// 这条测试盯的是「写出去之后还能不能加载」：注释保留之外，值、范围、其它键都要对。
    #[test]
    fn written_text_reloads_into_effective_config() {
        let text = apply(SAMPLE, &values(&[("runtime.approval_timeout_secs", "45")])).unwrap();
        let cfg: AgentConfigFile = toml::from_str(&text).unwrap();
        assert_eq!(cfg.runtime.approval_timeout_secs, 45);
        // 回读口径与 `UpdateConfig` 的响应一致：值来自生效配置，不是请求里那个字符串。
        let entry = entry_for(&cfg, "runtime.approval_timeout_secs").unwrap();
        assert_eq!(entry.value, "45");
        assert_eq!(entry.max, "300");
        // 没动的键保持原值（不是整表重写）。
        assert_eq!(cfg.runtime.tool_timeout_secs, 120);
    }

    #[test]
    fn path_list_writes_array_and_reloads() {
        let text = apply(
            SAMPLE,
            &values(&[(
                "runtime.sandbox_extra_writable",
                "/opt/x\n~/out\t\n\n",
            )]),
        )
        .unwrap();
        // 空白行与首尾空白被清掉，其余按输入顺序保留。
        assert!(text.contains("sandbox_extra_writable = [\"/opt/x\", \"~/out\"]"), "{text}");
        let cfg: AgentConfigFile = toml::from_str(&text).unwrap();
        assert_eq!(cfg.runtime.sandbox_extra_writable, vec!["/opt/x", "~/out"]);
        // 回读回到界面时是一行一个路径（与写入口径对称）。
        let entry = entry_for(&cfg, "runtime.sandbox_extra_writable").unwrap();
        assert_eq!(entry.value, "/opt/x\n~/out");
        assert_eq!(entry.kind, "path_list");
        // 别的键不受影响。
        assert_eq!(cfg.runtime.tool_timeout_secs, 120);
    }

    #[test]
    fn path_list_rejects_relative_path() {
        let err = apply(
            SAMPLE,
            &values(&[("runtime.sandbox_extra_writable", "./rel")]),
        )
        .unwrap_err();
        assert!(err.contains("不是绝对路径"), "{err}");
    }

    #[test]
    fn path_list_empty_value_clears_the_list() {
        let text = apply(
            SAMPLE,
            &values(&[("runtime.sandbox_extra_writable", "")]),
        )
        .unwrap();
        let cfg: AgentConfigFile = toml::from_str(&text).unwrap();
        assert!(cfg.runtime.sandbox_extra_writable.is_empty());
    }

    #[test]
    fn entries_expose_effective_value_and_bounds() {
        let cfg = laji_core::config::AgentConfigFile::default();
        let list = entries(&cfg);
        assert_eq!(list.len(), WHITELIST.len());
        let e = &list[0];
        assert_eq!(e.key, "runtime.approval_timeout_secs");
        assert_eq!(e.value, APPROVAL_TIMEOUT_MAX_SECS.to_string());
        assert_eq!(e.kind, "u32");
        assert_eq!(e.unit, "sec");
        assert_eq!(e.min, "0");
        assert_eq!(e.max, "300");
        assert!(!e.readonly);
    }

    #[test]
    fn write_atomic_replaces_content_without_leftovers() {
        let dir = std::env::temp_dir().join(format!("laji-config-rpc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.toml");
        std::fs::write(&path, "old").unwrap();
        write_atomic(&path, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
