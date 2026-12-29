//! Remember observed applications across the rolling 12-action prompt window.
//! Only explicit app transitions count as requirements, never an app mentioned in body text.
use super::routing::target;

#[derive(Default)]
pub(super) struct Visits(Vec<&'static str>, Vec<&'static str>);

impl Visits {
    pub(super) fn new(goal: &str) -> Self {
        let mut apps = Vec::new();
        for (i, part) in goal.split(['，', ',', '。', '；', ';', '\n']).enumerate() {
            let lower = part.trim().to_ascii_lowercase();
            let mut step = super::routing::unnumbered(&lower);
            for prefix in ["然后", "之后", "最后", "接着", "再", "then ", "finally "] {
                step = step.strip_prefix(prefix).unwrap_or(step).trim_start();
            }
            if i > 0 && !["打开","切到","切换到","切回","转到","回到","返回","在","去","open ","switch to ","return to ","in "]
                .iter().any(|s|step.starts_with(s)) { continue; }
            let step = step.strip_prefix("返回").or_else(||step.strip_prefix("return to ")).unwrap_or(step).trim_start();
            if let Some(app) = target(step) {
                // A → B → A requires a fresh observation of the return visit.
                if apps.last() != Some(&app) { apps.push(app); }
            }
        }
        if apps.len() < 2 { apps.clear(); }
        Self(apps,Vec::new())
    }

    pub(super) fn observe(&mut self, app: &str) {
        let canonical = target(&app.to_ascii_lowercase());
        if self.pending().is_some_and(|name| name.eq_ignore_ascii_case(app) || Some(name) == canonical) {
            self.1.push(self.0.remove(0));
        }
    }

    pub(super) fn reads_editor(&self,goal:&str) -> bool {
        self.pending().is_some_and(is_editor) && self.0.len() > 1 &&
            goal.split(['，',',','。','；',';','\n']).next().is_some_and(|first|
                ["读取","查找","提取","查看","核对","read ","extract "].iter().any(|s|first.to_ascii_lowercase().contains(s)))
    }

    // Only lock an explicitly repeated destination after the full round trip.
    pub(super) fn final_return(&self,app:&str) -> bool {
        self.0.is_empty() && self.1.len() >= 3 && self.1.last().is_some_and(|last|
            same_app(last,app) && self.1[..self.1.len()-1].contains(last))
    }

    pub(super) fn replay(&self,app:&str,next:&str) -> bool {
        self.final_return(app) && !same_app(app,next) && self.1.iter().any(|s|same_app(s,next))
    }

    pub(super) fn pending(&self) -> Option<&'static str> { self.0.first().copied() }
}

pub(super) fn needs_user(summary:&str) -> bool {
    let lower = summary.to_ascii_lowercase();
    ["需用户确认","等待确认","等待用户","是否继续",
     "ask_user","waiting for confirmation","requires confirmation"]
        .iter().any(|s|lower.contains(s))
}

pub(super) fn partial(summary:&str) -> bool {
    let lower = summary.to_ascii_lowercase();
    needs_user(summary) || ["尚未完成","还未完成","无法完成","未执行完",
     "尚未点击","尚未发送","尚未提交","尚未保存","尚未确认","尚未打开",
     "未点击","未发送","未提交","未确认","未打开",
     "blocked ","not completed","not yet complete","not yet sent","not yet submitted",
     "not clicked","not sent","not submitted","unconfirmed"]
        .iter().any(|s|lower.contains(s))
}

// Negative evidence only. A write acknowledgement is necessary for a write goal,
// but the planner still has to verify the result on a subsequent observation.
pub(super) struct Requirements {
    pub create_document: bool,
    pub requested_document: bool,
    text_required: bool,
    draft_fields: usize,
    draft_writes: std::collections::HashSet<u64>,
    wrote_text: bool,
    multiline: bool,
    line_count: Option<u64>,
    typed_lines: usize,
    needs_bold: bool,
    bold_action: bool,
    tabs: usize,
    pages: std::collections::HashSet<String>,
    pending_page: Option<String>,
}

impl Requirements {
    pub fn new(goal:&str) -> Self {
        let compact = goal.split_whitespace().collect::<String>();
        let create_document = compact.split(['，',',','。','；',';']).any(|part| {
            let part = part.trim_start_matches(['请','再']);
            ["新建一个文档","新建文档","新建一个纯文本文档","新建空白文档","新建文稿"]
                .iter().any(|prefix| part.starts_with(prefix))
        }) && !["不要新建","禁止新建","无需新建"].iter().any(|s| compact.contains(s));
        let text_required = create_document && ["文本编辑","TextEdit","textedit","记事本","Notepad"].iter().any(|a|compact.contains(a)) && ["输入","写入","写一","填写"].iter().any(|s|compact.contains(s));
        let tabs = ["一","二","三","四","五","六","七","八","九"].iter().enumerate()
            .find_map(|(i,n)| [*n,&(i+1).to_string()].iter().any(|number|
                compact.contains(&format!("新建{number}个标签页"))).then_some(i+1)).unwrap_or(0);
        let multiline = text_required && ["每个部分","每部分","每行","多行","分段","清单","每项一行"].iter().any(|s|compact.contains(s));
        // A new draft with separate recipient, subject and body cannot be proven
        // by a single TYPE. Count distinct input payloads, never clicks or focus.
        let draft_fields = if compact.to_ascii_lowercase().contains("gmail")
            && ["新建","创建","新写"].iter().any(|w|compact.contains(w))
            && ["收件人","主题","正文"].iter().all(|w|compact.contains(w))
            && !["模拟","不要打开","不要创建","不要新建"].iter().any(|w|compact.contains(w))
        { 3 } else { 0 };
        Self {create_document, requested_document:false, text_required, wrote_text:false,
            draft_fields, draft_writes:Default::default(),
            multiline, line_count:None, typed_lines:0, needs_bold:text_required && compact.contains("加粗")
                && !compact.contains("不要加粗"), bold_action:false,
            tabs,pages:Default::default(),pending_page:None}
    }

    pub fn editor_frame(&mut self, frame:&super::FrameGeometry, data:&serde_json::Value) {
        if is_editor(&frame.app) && frame.frontmost {
            self.line_count = data["document_structure"]["nonempty_lines"].as_u64();
        }
    }

    pub fn observe(&mut self, frame:&super::FrameGeometry) {
        if self.tabs == 0 || !frame.frontmost { return; }
        let title = frame.window_title.trim();
        if title.is_empty() || ["新标签页","New Tab","about:blank","新标签","新建标签页"]
            .iter().any(|label| title.starts_with(label)) {return;}
        if !is_browser(&frame.app) { return; }
        if self.pending_page.as_ref().is_some_and(|before|before != title) {
            self.pages.insert(title.to_owned());
            self.pending_page = None;
        }
    }

    pub fn ack(&mut self, action:&super::StreamAction, frame:&super::FrameGeometry) {
        use super::StreamAction::*;
        match action {
            Type(text) | Append(text) | Fill{value:text,..} if is_editor(&frame.app) => {
                self.wrote_text = true;
                self.typed_lines += text.lines().filter(|l|!l.trim().is_empty()).count();
                self.line_count = None;
            }
            Key(key) if is_editor(&frame.app) && matches!(key.to_ascii_lowercase().as_str(),"cmd+b"|"command+b"|"ctrl+b") => self.bold_action=true,
            Type(text) | Append(text) | Fill{value:text,..} if self.protect_new_fields(frame) => {
                use std::hash::{BuildHasher, RandomState};
                static HASHER: std::sync::OnceLock<RandomState> = std::sync::OnceLock::new();
                if !text.trim().is_empty() {
                    self.draft_writes.insert(HASHER.get_or_init(RandomState::new).hash_one(text.trim()));
                }
            }
            Key(key) if key.eq_ignore_ascii_case("cmd+n") && is_editor(&frame.app) => self.requested_document = true,
            Navigate(_) | Open(_) | SwitchTab(_) | Click{..} if is_browser(&frame.app) =>
                self.pending_page = Some(frame.window_title.clone()),
            Key(key) if is_browser(&frame.app) && matches!(key.to_ascii_lowercase().as_str(),"return"|"enter") =>
                self.pending_page = Some(frame.window_title.clone()),
            _ => {}
        }
    }

    pub fn protect_new_fields(&self, frame: &super::FrameGeometry) -> bool {
        self.draft_fields > 0 && is_browser(&frame.app)
            && frame.window_title.to_ascii_lowercase().contains("gmail")
    }

    pub fn insufficient_draft(&self) -> bool {
        self.draft_writes.len() < self.draft_fields
    }

    pub fn missing(&self) -> Option<String> {
        if self.insufficient_draft() {
            return Some("新邮件需要分别核对收件人、主题和正文，只在已确认的新建空白写信窗口操作，不要补写或重试已有内容".into());
        }
        if self.text_required && !self.wrote_text {
            return Some("新文档还没有文字写入回执，请新建或定位刚才的新文档并完成写入，勿修改已有文档".into());
        }
        if self.multiline && self.line_count.unwrap_or(self.typed_lines as u64) < 2 {
            return Some(r"只有一行内容，正文未核实。定位到文末，用单条 TYPE 追加正文，换行写成字面量 \n，不要重写标题".into());
        }
        if self.needs_bold && !self.bold_action {
            return Some("缺少加粗快捷键回执。先核对标题，选中标题后仅在尚未加粗时使用加粗快捷键。已加粗则不要切换格式，请说明无法核验".into());
        }
        if self.pages.len() < self.tabs {
            return Some(format!("要求 {} 个标签页，只观察到 {} 个不同的页面标题。继续访问缺失的页面，使用新标签和 NAVIGATE，不要重复聚焦浏览器",self.tabs,self.pages.len()));
        }
        None
    }
}

pub(super) fn is_editor(app:&str) -> bool {
    matches!(app.to_ascii_lowercase().as_str(),"com.apple.textedit"|"textedit"|"文本编辑"|"文本编辑器"|"notepad"|"记事本")
}

pub(super) fn is_browser(app:&str) -> bool {
    matches!(app.to_ascii_lowercase().as_str(), "chrome"|"google chrome"|"谷歌浏览器"|"safari"|
        "msedge"|"edge"|"microsoft edge"|"firefox"|"mozilla firefox"|"arc"|"brave browser")
}

pub(super) fn same_app(left:&str,right:&str) -> bool {
    let canonical = |s:&str| target(&s.to_ascii_lowercase());
    left.eq_ignore_ascii_case(right)
        || canonical(left).unwrap_or(left).eq_ignore_ascii_case(canonical(right).unwrap_or(right))
}
