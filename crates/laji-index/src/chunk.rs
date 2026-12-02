//! 按语法结构分块（tree-sitter）与按行窗口回退。
//!
//! 目标：一个块 ≈ 一个可独立理解的定义（函数 / 类型 / impl），检索命中后可直接
//! 作为片段展示，而不是随机切在函数中间。
//!
//! 规则：
//! - 顶层定义各成一块；超过 `max_chunk_lines` 且有子定义（impl 方法、类方法）时
//!   拆为「头部 + 各子定义」，子定义把前面的注释 / 空行一并带上，保证块覆盖连续；
//! - 定义之间的区域（import、常量、顶层语句）合并为 `module` 块；
//! - 任何块超过 `max_chunk_lines` 仍按 `window_lines` / `window_overlap` 切窗口；
//! - 不支持的语言整文件按窗口切。
//!
//! 行号均为 1-based 闭区间，与 `builtin:read_file` 输出一致。

use std::path::Path;

use tree_sitter::{Language as TsLanguage, Node, Parser};

/// 分块参数；来源 `config.toml [index]`。
#[derive(Debug, Clone)]
pub struct ChunkConfig {
    /// 窗口块行数（行）。
    pub window_lines: usize,
    /// 相邻窗口重叠行数（行）；须小于 `window_lines`。
    pub window_overlap: usize,
    /// 单块最大行数（行）；超过则拆子定义或切窗口。
    pub max_chunk_lines: usize,
}

impl Default for ChunkConfig {
    fn default() -> Self {
        Self {
            window_lines: 60,
            window_overlap: 10,
            max_chunk_lines: 150,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChunkKind {
    Function,
    Struct,
    Class,
    Impl,
    Module,
    Window,
}

impl ChunkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChunkKind::Function => "function",
            ChunkKind::Struct => "struct",
            ChunkKind::Class => "class",
            ChunkKind::Impl => "impl",
            ChunkKind::Module => "module",
            ChunkKind::Window => "window",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "function" => ChunkKind::Function,
            "struct" => ChunkKind::Struct,
            "class" => ChunkKind::Class,
            "impl" => ChunkKind::Impl,
            "module" => ChunkKind::Module,
            _ => ChunkKind::Window,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Chunk {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub kind: ChunkKind,
    pub symbol: Option<String>,
    pub text: String,
}

/// 提取到的定义；`name` 对子定义为限定名（`Type::method` / `Class.method`）。
#[derive(Debug, Clone)]
pub struct Symbol {
    pub name: String,
    /// 语言原生类别：fn / method / struct / enum / trait / impl / class / interface / type / def / func …
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
    /// 定义首行（去首尾空白，最长 [`SIGNATURE_MAX_CHARS`]）。
    pub signature: String,
}

/// repo map 中每个符号只展示一行，超过此长度的签名截断。
pub const SIGNATURE_MAX_CHARS: usize = 160;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Rust,
    TypeScript,
    Tsx,
    JavaScript,
    Python,
    Go,
    /// 无 grammar：按窗口分块，不提取符号。
    Text,
}

impl Language {
    pub fn as_str(self) -> &'static str {
        match self {
            Language::Rust => "rust",
            Language::TypeScript => "typescript",
            Language::Tsx => "tsx",
            Language::JavaScript => "javascript",
            Language::Python => "python",
            Language::Go => "go",
            Language::Text => "text",
        }
    }

    fn ts_language(self) -> Option<TsLanguage> {
        Some(match self {
            Language::Rust => tree_sitter_rust::LANGUAGE.into(),
            Language::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Language::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Language::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Language::Python => tree_sitter_python::LANGUAGE.into(),
            Language::Go => tree_sitter_go::LANGUAGE.into(),
            Language::Text => return None,
        })
    }
}

/// 按扩展名判定语言。
pub fn detect_language(path: &Path) -> Language {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("rs") => Language::Rust,
        Some("ts" | "mts" | "cts") => Language::TypeScript,
        Some("tsx") => Language::Tsx,
        Some("js" | "mjs" | "cjs" | "jsx") => Language::JavaScript,
        Some("py" | "pyi") => Language::Python,
        Some("go") => Language::Go,
        _ => Language::Text,
    }
}

/// 一个源文件 → 块 + 符号。解析失败（grammar 加载异常）退化为窗口分块。
pub fn chunk_file(
    rel_path: &str,
    text: &str,
    lang: Language,
    cfg: &ChunkConfig,
) -> (Vec<Chunk>, Vec<Symbol>) {
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let Some(ts_lang) = lang.ts_language() else {
        return (window_only(rel_path, &lines, cfg), Vec::new());
    };
    let mut parser = Parser::new();
    if let Err(e) = parser.set_language(&ts_lang) {
        // grammar ABI 与 tree-sitter 运行时不匹配属于构建配置错误；退化为窗口但必须可见。
        tracing::warn!(language = lang.as_str(), error = %e, "tree-sitter grammar rejected; using line windows");
        return (window_only(rel_path, &lines, cfg), Vec::new());
    }
    let Some(tree) = parser.parse(text, None) else {
        return (window_only(rel_path, &lines, cfg), Vec::new());
    };
    let src = text.as_bytes();
    let root = tree.root_node();
    let mut defs: Vec<Def> = Vec::new();
    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        collect_top_level(child, src, lang, &mut defs);
    }
    defs.sort_by_key(|d| d.start_line);
    // 同一起始行的重复定义（wrapper 与内层）取最外层；顶层定义间不允许重叠。
    defs.dedup_by_key(|d| d.start_line);

    let mut emitter = Emitter {
        path: rel_path,
        lines: &lines,
        cfg,
        chunks: Vec::new(),
    };
    let mut symbols = Vec::new();
    let mut cursor_line = 1u32;
    let total = lines.len() as u32;
    for def in &defs {
        if def.end_line < cursor_line {
            continue;
        }
        // 紧贴定义上方的注释行（doc comment / 装饰说明）归入该定义块，而不是前面的 module 块。
        let mut lead = def.start_line.max(cursor_line);
        while lead > cursor_line && is_comment_line(lines[(lead - 2) as usize]) {
            lead -= 1;
        }
        if lead > cursor_line {
            emitter.emit_gap(cursor_line, lead - 1);
        }
        symbols.push(def.symbol.clone());
        for sub in &def.children {
            symbols.push(sub.symbol.clone());
        }
        emitter.emit_def(def, lead);
        cursor_line = def.end_line + 1;
    }
    if cursor_line <= total {
        emitter.emit_gap(cursor_line, total);
    }
    (emitter.chunks, symbols)
}

/// 一个待成块的定义及其子定义（方法）。
#[derive(Debug, Clone)]
struct Def {
    start_line: u32,
    end_line: u32,
    kind: ChunkKind,
    symbol: Symbol,
    children: Vec<Def>,
}

struct Emitter<'a> {
    path: &'a str,
    lines: &'a [&'a str],
    cfg: &'a ChunkConfig,
    chunks: Vec<Chunk>,
}

impl Emitter<'_> {
    /// 定义之间的区域：全空白则跳过，否则作为 `module` 块。
    fn emit_gap(&mut self, start: u32, end: u32) {
        if start > end {
            return;
        }
        let blank = (start..=end).all(|l| self.line(l).trim().is_empty());
        if blank {
            return;
        }
        self.emit_range(start, end, ChunkKind::Module, None);
    }

    /// `start` 可早于 `def.start_line`（吸收了上方注释行）。
    fn emit_def(&mut self, def: &Def, start: u32) {
        let span = def.end_line.saturating_sub(start) as usize + 1;
        let name = Some(def.symbol.name.clone());
        if span <= self.cfg.max_chunk_lines || def.children.is_empty() {
            self.emit_range(start, def.end_line, def.kind, name);
            return;
        }
        // 头部：从定义起始到第一个子定义（含其上方注释）之前。
        let mut first_child = def.children[0].start_line;
        while first_child > start + 1 && is_comment_line(self.line(first_child - 1)) {
            first_child -= 1;
        }
        if first_child > start {
            self.emit_range(start, first_child - 1, def.kind, name.clone());
        }
        // 子定义：吸收前面的间隙（注释 / 空行），最后一个吸收到父定义结束。
        let n = def.children.len();
        for (i, child) in def.children.iter().enumerate() {
            let start = if i == 0 {
                first_child
            } else {
                def.children[i - 1].end_line + 1
            };
            let end = if i + 1 == n {
                def.end_line
            } else {
                child.end_line
            };
            self.emit_range(start, end, child.kind, Some(child.symbol.name.clone()));
        }
    }

    /// 超过 `max_chunk_lines` 的区间切成重叠窗口；kind / symbol 保留。
    fn emit_range(&mut self, start: u32, end: u32, kind: ChunkKind, symbol: Option<String>) {
        let span = (end - start) as usize + 1;
        if span <= self.cfg.max_chunk_lines {
            self.push(start, end, kind, symbol);
            return;
        }
        let win = self.cfg.window_lines.max(1) as u32;
        let step = self
            .cfg
            .window_lines
            .saturating_sub(self.cfg.window_overlap)
            .max(1) as u32;
        let mut s = start;
        loop {
            let e = (s + win - 1).min(end);
            self.push(s, e, kind, symbol.clone());
            if e >= end {
                break;
            }
            s += step;
        }
    }

    fn push(&mut self, start: u32, end: u32, kind: ChunkKind, symbol: Option<String>) {
        let text = self.lines[(start - 1) as usize..end as usize].join("\n");
        self.chunks.push(Chunk {
            path: self.path.to_string(),
            start_line: start,
            end_line: end,
            kind,
            symbol,
            text,
        });
    }

    fn line(&self, n: u32) -> &str {
        self.lines[(n - 1) as usize]
    }
}

/// 常见语言的行注释 / 块注释续行；用于把定义上方的说明归入定义块。
fn is_comment_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("//")
        || t.starts_with('#')
        || t.starts_with("/*")
        || t.starts_with("* ")
        || t == "*"
        || t.starts_with("*/")
        || t.starts_with("@") // Python / TS 装饰器
}

fn window_only(path: &str, lines: &[&str], cfg: &ChunkConfig) -> Vec<Chunk> {
    let mut e = Emitter {
        path,
        lines,
        cfg,
        chunks: Vec::new(),
    };
    let total = lines.len() as u32;
    // 强制窗口：max_chunk_lines 对纯文本不适用，统一按 window_lines 切。
    let win = cfg.window_lines.max(1) as u32;
    let step = cfg.window_lines.saturating_sub(cfg.window_overlap).max(1) as u32;
    let mut s = 1u32;
    loop {
        let end = (s + win - 1).min(total);
        e.push(s, end, ChunkKind::Window, None);
        if end >= total {
            break;
        }
        s += step;
    }
    e.chunks
}

// ---------------------------------------------------------------------------
// 语言规则
// ---------------------------------------------------------------------------

/// 顶层节点 → 定义。透明包装（`export_statement`、`decorated_definition`）向内递归。
fn collect_top_level(node: Node, src: &[u8], lang: Language, out: &mut Vec<Def>) {
    if is_wrapper(node.kind(), lang) {
        let mut c = node.walk();
        for child in node.named_children(&mut c) {
            collect_top_level(child, src, lang, out);
        }
        return;
    }
    if let Some(def) = def_from_node(node, src, lang, None) {
        out.push(def);
    }
}

fn is_wrapper(kind: &str, lang: Language) -> bool {
    match lang {
        Language::TypeScript | Language::Tsx | Language::JavaScript => {
            matches!(kind, "export_statement" | "ambient_declaration")
        }
        Language::Python => kind == "decorated_definition",
        _ => false,
    }
}

/// 节点是否为定义；是则构造 `Def`（含子定义）。`parent` 为限定名前缀。
fn def_from_node(node: Node, src: &[u8], lang: Language, parent: Option<&str>) -> Option<Def> {
    let (kind_label, chunk_kind, name, container) = classify(node, src, lang)?;
    let name = match parent {
        Some(p) => format!("{p}{}{name}", qualifier_sep(lang)),
        None => name,
    };
    let (start_line, end_line) = line_span(node);
    let mut children = Vec::new();
    if let Some(body) = container {
        let mut c = body.walk();
        for child in body.named_children(&mut c) {
            let child = unwrap(child, lang);
            if let Some(d) = def_from_node(child, src, lang, Some(&name)) {
                children.push(d);
            }
        }
        children.sort_by_key(|d| d.start_line);
    }
    Some(Def {
        start_line,
        end_line,
        kind: chunk_kind,
        symbol: Symbol {
            name,
            kind: kind_label.to_string(),
            start_line,
            end_line,
            signature: signature_of(node, src),
        },
        children,
    })
}

/// 子定义可能被 `decorated_definition` / `export_statement` 包裹一层。
fn unwrap(node: Node, lang: Language) -> Node {
    if !is_wrapper(node.kind(), lang) {
        return node;
    }
    let mut c = node.walk();
    let inner = node
        .named_children(&mut c)
        .find(|n| !n.kind().ends_with("comment"));
    inner.unwrap_or(node)
}

fn qualifier_sep(lang: Language) -> &'static str {
    match lang {
        Language::Rust => "::",
        _ => ".",
    }
}

type Classified<'a> = (&'static str, ChunkKind, String, Option<Node<'a>>);

/// 返回 (符号类别, 块类别, 名称, 子定义容器节点)。
fn classify<'a>(node: Node<'a>, src: &[u8], lang: Language) -> Option<Classified<'a>> {
    let text = |n: Node| n.utf8_text(src).unwrap_or("").trim().to_string();
    let field = |name: &str| node.child_by_field_name(name);
    let named = |name: &str| field(name).map(text);
    match lang {
        Language::Rust => match node.kind() {
            "function_item" | "function_signature_item" => {
                Some(("fn", ChunkKind::Function, named("name")?, None))
            }
            "struct_item" => Some(("struct", ChunkKind::Struct, named("name")?, None)),
            "enum_item" => Some(("enum", ChunkKind::Struct, named("name")?, None)),
            "union_item" => Some(("union", ChunkKind::Struct, named("name")?, None)),
            "type_item" => Some(("type", ChunkKind::Struct, named("name")?, None)),
            "const_item" => Some(("const", ChunkKind::Module, named("name")?, None)),
            "static_item" => Some(("static", ChunkKind::Module, named("name")?, None)),
            "macro_definition" => Some(("macro", ChunkKind::Function, named("name")?, None)),
            "trait_item" => Some(("trait", ChunkKind::Class, named("name")?, field("body"))),
            "mod_item" => Some(("mod", ChunkKind::Module, named("name")?, field("body"))),
            "impl_item" => {
                let ty = named("type")?;
                let name = match named("trait") {
                    Some(tr) => format!("{tr} for {ty}"),
                    None => ty,
                };
                Some(("impl", ChunkKind::Impl, name, field("body")))
            }
            _ => None,
        },
        Language::TypeScript | Language::Tsx | Language::JavaScript => match node.kind() {
            "function_declaration" | "generator_function_declaration" | "function_signature" => {
                Some(("function", ChunkKind::Function, named("name")?, None))
            }
            "class_declaration" | "abstract_class_declaration" => {
                Some(("class", ChunkKind::Class, named("name")?, field("body")))
            }
            "interface_declaration" => Some(("interface", ChunkKind::Class, named("name")?, None)),
            "type_alias_declaration" => Some(("type", ChunkKind::Struct, named("name")?, None)),
            "enum_declaration" => Some(("enum", ChunkKind::Struct, named("name")?, None)),
            "internal_module" => Some((
                "namespace",
                ChunkKind::Module,
                named("name")?,
                field("body"),
            )),
            "method_definition" | "method_signature" => {
                Some(("method", ChunkKind::Function, named("name")?, None))
            }
            "lexical_declaration" | "variable_declaration" => {
                // 只有 `const f = () => {}` / `= function` 形式才算函数定义。
                let mut c = node.walk();
                let decl = node
                    .named_children(&mut c)
                    .find(|n| n.kind() == "variable_declarator")?;
                let value = decl.child_by_field_name("value")?;
                if !matches!(
                    value.kind(),
                    "arrow_function" | "function_expression" | "function"
                ) {
                    return None;
                }
                let name = decl.child_by_field_name("name").map(text)?;
                Some(("const", ChunkKind::Function, name, None))
            }
            _ => None,
        },
        Language::Python => match node.kind() {
            "function_definition" => Some(("def", ChunkKind::Function, named("name")?, None)),
            "class_definition" => Some(("class", ChunkKind::Class, named("name")?, field("body"))),
            _ => None,
        },
        Language::Go => match node.kind() {
            "function_declaration" => Some(("func", ChunkKind::Function, named("name")?, None)),
            "method_declaration" => {
                let name = named("name")?;
                let recv = field("receiver")
                    .and_then(|r| {
                        let mut c = r.walk();
                        let ty = r
                            .named_children(&mut c)
                            .find(|n| n.kind() == "parameter_declaration")
                            .and_then(|p| p.child_by_field_name("type"))
                            .map(|t| text(t).trim_start_matches('*').to_string());
                        ty
                    })
                    .unwrap_or_default();
                let full = if recv.is_empty() {
                    name
                } else {
                    format!("{recv}.{name}")
                };
                Some(("method", ChunkKind::Function, full, None))
            }
            "type_declaration" => {
                let mut c = node.walk();
                let spec = node
                    .named_children(&mut c)
                    .find(|n| n.kind() == "type_spec")?;
                let name = spec.child_by_field_name("name").map(text)?;
                let (label, kind) = match spec.child_by_field_name("type").map(|t| t.kind()) {
                    Some("struct_type") => ("struct", ChunkKind::Struct),
                    Some("interface_type") => ("interface", ChunkKind::Class),
                    _ => ("type", ChunkKind::Struct),
                };
                Some((label, kind, name, None))
            }
            _ => None,
        },
        Language::Text => None,
    }
}

/// tree-sitter 行号 0-based；结束位置列为 0 表示节点在上一行末尾结束。
fn line_span(node: Node) -> (u32, u32) {
    let start = node.start_position().row as u32 + 1;
    let end_pos = node.end_position();
    let end = if end_pos.column == 0 && end_pos.row > node.start_position().row {
        end_pos.row as u32
    } else {
        end_pos.row as u32 + 1
    };
    (start, end.max(start))
}

fn signature_of(node: Node, src: &[u8]) -> String {
    let text = node.utf8_text(src).unwrap_or("");
    let first = text.lines().next().unwrap_or("").trim();
    let mut s: String = first.chars().take(SIGNATURE_MAX_CHARS).collect();
    if first.chars().count() > SIGNATURE_MAX_CHARS {
        s.push('…');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ChunkConfig {
        ChunkConfig::default()
    }

    #[test]
    fn rust_top_level_and_impl_methods() {
        let src = r#"use std::fmt;

/// Doc for Foo.
pub struct Foo {
    x: u32,
}

impl Foo {
    pub fn new() -> Self {
        Self { x: 0 }
    }

    fn helper(&self) -> u32 {
        self.x
    }
}

pub fn free_function() {}
"#;
        let (chunks, symbols) = chunk_file("src/lib.rs", src, Language::Rust, &cfg());
        let names: Vec<_> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Foo"));
        assert!(names.contains(&"Foo::new"));
        assert!(names.contains(&"Foo::helper"));
        assert!(names.contains(&"free_function"));
        assert_eq!(
            symbols.iter().find(|s| s.name == "Foo").unwrap().kind,
            "struct"
        );
        let module = chunks
            .iter()
            .find(|c| c.kind == ChunkKind::Module)
            .expect("use statements form a module chunk");
        assert_eq!(module.start_line, 1);
        let imp = chunks.iter().find(|c| c.kind == ChunkKind::Impl).unwrap();
        assert_eq!(imp.symbol.as_deref(), Some("Foo"));
        assert!(imp.text.contains("fn helper"));
        let f = chunks
            .iter()
            .find(|c| c.symbol.as_deref() == Some("free_function"))
            .unwrap();
        assert_eq!((f.start_line, f.end_line), (18, 18));
        // 块连续覆盖全部非空行。
        let covered: Vec<(u32, u32)> = chunks.iter().map(|c| (c.start_line, c.end_line)).collect();
        assert!(covered.windows(2).all(|w| w[0].1 < w[1].0));
    }

    #[test]
    fn rust_large_impl_splits_into_methods_with_doc_comments() {
        let mut src = String::from("impl Big {\n");
        for i in 0..6 {
            src.push_str(&format!("    /// doc {i}\n    fn m{i}(&self) {{\n"));
            for _ in 0..30 {
                src.push_str("        let _ = 1;\n");
            }
            src.push_str("    }\n\n");
        }
        src.push_str("}\n");
        let (chunks, symbols) = chunk_file("big.rs", &src, Language::Rust, &cfg());
        assert!(symbols.iter().any(|s| s.name == "Big::m3"));
        let m3 = chunks
            .iter()
            .find(|c| c.symbol.as_deref() == Some("Big::m3"))
            .unwrap();
        assert!(
            m3.text.contains("/// doc 3"),
            "method chunk absorbs its doc comment"
        );
        assert!(chunks.iter().all(|c| (c.end_line - c.start_line) < 150));
    }

    #[test]
    fn typescript_exports_classes_and_arrow_consts() {
        let src = r#"import x from "y";

export interface Props { a: number }

export class Widget {
  render(): string { return "w"; }
  static create() { return new Widget(); }
}

export const handler = async (req: Request) => {
  return req;
};

function plain() {}
"#;
        let (chunks, symbols) = chunk_file("w.ts", src, Language::TypeScript, &cfg());
        let names: Vec<_> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Props"));
        assert!(names.contains(&"Widget"));
        assert!(names.contains(&"Widget.render"));
        assert!(names.contains(&"Widget.create"));
        assert!(names.contains(&"handler"));
        assert!(names.contains(&"plain"));
        assert!(chunks
            .iter()
            .any(|c| c.kind == ChunkKind::Class && c.symbol.as_deref() == Some("Widget")));
        assert!(chunks
            .iter()
            .any(|c| c.kind == ChunkKind::Function && c.symbol.as_deref() == Some("handler")));
    }

    #[test]
    fn python_classes_methods_and_decorators() {
        let src = r#"import os

@dataclass
class Point:
    x: int

    def norm(self):
        return abs(self.x)

@app.route("/")
def index():
    return "hi"
"#;
        let (chunks, symbols) = chunk_file("a.py", src, Language::Python, &cfg());
        let names: Vec<_> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Point"));
        assert!(names.contains(&"Point.norm"));
        assert!(names.contains(&"index"));
        let idx = chunks
            .iter()
            .find(|c| c.symbol.as_deref() == Some("index"))
            .unwrap();
        assert_eq!(idx.kind, ChunkKind::Function);
        assert!(chunks[0].kind == ChunkKind::Module && chunks[0].text.contains("import os"));
    }

    #[test]
    fn go_funcs_methods_and_types() {
        let src = r#"package main

type Server struct{ port int }

type Handler interface{ Serve() }

func (s *Server) Start() error { return nil }

func main() {}
"#;
        let (_, symbols) = chunk_file("main.go", src, Language::Go, &cfg());
        let names: Vec<_> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Server"));
        assert!(names.contains(&"Handler"));
        assert!(names.contains(&"Server.Start"));
        assert!(names.contains(&"main"));
        assert_eq!(
            symbols.iter().find(|s| s.name == "Handler").unwrap().kind,
            "interface"
        );
    }

    #[test]
    fn unsupported_language_uses_overlapping_windows() {
        let text = (1..=130)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let (chunks, symbols) = chunk_file("notes.md", &text, Language::Text, &cfg());
        assert!(symbols.is_empty());
        assert_eq!(chunks[0].start_line, 1);
        assert_eq!(chunks[0].end_line, 60);
        assert_eq!(
            chunks[1].start_line, 51,
            "50-line step with 10-line overlap"
        );
        assert_eq!(chunks.last().unwrap().end_line, 130);
        assert!(chunks.iter().all(|c| c.kind == ChunkKind::Window));
    }

    #[test]
    fn detects_language_by_extension() {
        assert_eq!(detect_language(Path::new("a/b.rs")), Language::Rust);
        assert_eq!(detect_language(Path::new("c.tsx")), Language::Tsx);
        assert_eq!(detect_language(Path::new("c.mjs")), Language::JavaScript);
        assert_eq!(detect_language(Path::new("README")), Language::Text);
    }
}
