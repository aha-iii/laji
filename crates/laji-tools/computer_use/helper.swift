import ImageIO
// laji-cu —— Laji 的桌面手：macOS 无障碍树 + 输入事件的常驻驱动。
//
// 为什么是常驻进程：`AXUIElementCreateApplication` 之后每次读树都是跨进程调用，
// 一次 read 要 300–900ms。但如果每次动作都重新冷启动一个 helper，光进程起来就要
// 100ms+，而且 AX 观察者、快照、元素句柄全部作废。所以这里常驻，用 JSONL 收请求。
//
// 协议（一行一个 JSON，stdin 进、stdout 出）：
//   {"id":1,"op":"status"}
//   -> {"id":1,"ok":true,"data":{...}}
//
// 元素编号：read 返回 `[3] Button "保存"`，那个 3 只在**这一次 read 的快照**里有效。
// 快照里存的是真实 AXUIElement，所以 write 不需要重新定位、也不会点错行——界面变了
// 就重新 read，旧编号会报 stale。

import Foundation
import AppKit
import ApplicationServices

let VERSION = "0.1.0"

/// 带时间戳的 stderr 日志：驱动退出 / 信号 / 未捕获异常都走这里，避免无声消失。
func cuLog(_ message: String) {
    let ts = ISO8601DateFormatter().string(from: Date())
    let line = "\(ts) laji-cu[\(getpid())] \(message)\n"
    FileHandle.standardError.write(line.data(using: .utf8)!)
}

let MAX_NODES = 900
let MAX_CHARS = 9_000
let MAX_DEPTH = 18
let KEEP_SNAPSHOTS = 4
let VALUE_CLIP = 80

// ---------------------------------------------------------------------------
// AX 基础
// ---------------------------------------------------------------------------

func axCopy(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    guard let v = axCopy(el, attr) else { return nil }
    if CFGetTypeID(v) == CFStringGetTypeID() { return (v as! String) }
    if CFGetTypeID(v) == CFNumberGetTypeID() { return "\(v as! NSNumber)" }
    if CFGetTypeID(v) == CFBooleanGetTypeID() {
        return ((v as! NSNumber).boolValue) ? "true" : "false"
    }
    return nil
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    guard let v = axCopy(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func axSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
    guard let v = axCopy(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    if let v = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement], !v.isEmpty {
        return v
    }
    if let v = axCopy(el, "AXVisibleChildren") as? [AXUIElement] {
        return v
    }
    return []
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let list = names as? [String] else { return [] }
    return list
}

let INTERACTIVE: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXComboBox", "AXMenuItem", "AXMenuBarItem", "AXLink",
    "AXTab", "AXRow", "AXCell", "AXSlider", "AXSwitch", "AXSearchField",
    "AXDisclosureTriangle", "AXIncrementor", "AXColorWell", "AXSegmentedControl",
]

func shortRole(_ role: String) -> String {
    role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
}

func clip(_ s: String, _ n: Int = VALUE_CLIP) -> String {
    let flat = s.replacingOccurrences(of: "\n", with: "⏎")
        .replacingOccurrences(of: "\t", with: " ")
    return flat.count <= n ? flat : String(flat.prefix(n)) + "…"
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

struct ObservedControl {
    let element: AXUIElement
    let parent: AXUIElement?
    let childIndex: Int
    let inWebArea: Bool
    let role: String
    let name: String
    let value: String?
}

final class Snapshot {
    let id: String
    let pid: pid_t
    let window: Int
    let windowElement: AXUIElement
    let title: String?
    let document: String?
    let wasFrontmost: Bool
    var valueLimit = VALUE_CLIP
    var invalidated = false
    var elements: [ObservedControl] = []
    var rows: [String] = []

    init(id: String, pid: pid_t, window: Int, windowElement: AXUIElement) {
        self.id = id
        self.pid = pid
        self.window = window
        self.windowElement = windowElement
        title = axString(windowElement,"AXTitle")
        document = axString(windowElement,"AXDocument")
        wasFrontmost = isFrontmost(pid)
    }
}

var snapshots: [String: Snapshot] = [:]
var snapshotOrder: [String] = []
private let snapshotEpoch = UUID().uuidString
func snapshotToken(_ epoch:String, _ seq:Int) -> String { "s\(epoch)-\(seq)" }
var snapshotSeq = 0
var lastSnapshotId: String?

func newSnapshot(pid: pid_t, window: Int, windowElement: AXUIElement) -> Snapshot {
    snapshotSeq += 1
    let id = snapshotToken(snapshotEpoch,snapshotSeq)
    let snap = Snapshot(id: id, pid: pid, window: window, windowElement: windowElement)
    snapshots[id] = snap
    snapshotOrder.append(id)
    while snapshotOrder.count > KEEP_SNAPSHOTS {
        let old = snapshotOrder.removeFirst()
        snapshots.removeValue(forKey: old)
    }
    lastSnapshotId = id
    return snap
}

// ---------------------------------------------------------------------------
// 应用与窗口
// ---------------------------------------------------------------------------

func runningApps() -> [NSRunningApplication] {
    // 只挡 prohibited（纯后台 agent / 守护进程），不再按 bundleIdentifier 过滤：
    // shell 直起的无 bundle GUI 进程（测试靶、命令行小工具）也得能被枚举和定位。
    NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy != .prohibited }
}

func appInfo(_ app: NSRunningApplication, active: pid_t) -> [String: Any] {
    var d: [String: Any] = [
        "pid": Int(app.processIdentifier),
        "name": app.localizedName ?? "",
        "bundle": app.bundleIdentifier ?? "",
        "active": app.processIdentifier == active,
    ]
    if let url = app.bundleURL { d["path"] = url.path }
    return d
}

private func exactInstances(_ query: String, _ apps: [NSRunningApplication]) -> Set<pid_t> {
    matchingInstances(query, canonical: canonicalAppQuery(query), apps: apps.filter { !$0.isTerminated }
        .map { ($0.processIdentifier, $0.localizedName ?? "", $0.bundleIdentifier ?? "") })
}

private func requireUnambiguousApp(_ query: String) throws {
    if exactInstances(query, runningApps()).count > 1 {
        throw DriverError("多个应用实例匹配，请指定目标 PID。",code:"E_AMBIGUOUS_WINDOW")
    }
}

func findApp(_ query: String?) -> NSRunningApplication? {
    let apps = runningApps()
    let active = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    guard let q = query, !q.isEmpty else {
        return apps.first { $0.processIdentifier == active }
    }
    if let pid = pid_t(q) {
        if let hit = apps.first(where: { $0.processIdentifier == pid }) { return hit }
        // pid 直通：不在 NSWorkspace 列表里的活着进程（无 bundle 进程）也接得住。
        if let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated { return app }
        return nil
    }
    let lower = q.lowercased()
    if exactInstances(q, apps).count > 1 { return nil }
    if let hit = apps.first(where: { ($0.bundleIdentifier ?? "").lowercased() == lower }) {
        return hit
    }
    // A bundle identifier must never resolve to a helper process or window title.
    if lower.hasPrefix("com.") && lower.split(separator: ".").count >= 3 { return nil }
    if let hit = apps.first(where: { ($0.localizedName ?? "").lowercased() == lower }) {
        return hit
    }
    // 窗口标题精确匹配优先于进程名子串匹配：
    // 例如开发态 Laji 主窗口进程叫 Electron、窗口标题叫 "Laji"，避免搜 "laji" 时误匹配到 "LajiPet"。
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] {
        let titleHits = list.compactMap { w -> (pid: pid_t, area: CGFloat)? in
            guard let name = w[kCGWindowName as String] as? String,
                  name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == lower,
                  let pid = w[kCGWindowOwnerPID as String] as? pid_t,
                  let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return nil }
            let area = (b["Width"] ?? 0) * (b["Height"] ?? 0)
            return area > 40_000 ? (pid, area) : nil
        }.sorted { $0.area > $1.area }
        if let best = titleHits.first,
           let hit = apps.first(where: { $0.processIdentifier == best.pid }) {
            return hit
        }
    }
    // 如果 /Applications 或 ~/Applications 下存在精确同名的 .app（例如 Laji.app），
    // 且上面未在运行进程/窗口里精确命中，则不要用子串模糊匹配去冒充（例如把 LajiPet 当成 Laji），
    // 返回 nil 让上层自动走 op=open 启动真正的目标应用。
    let appDirs = [
        URL(fileURLWithPath: "/Applications", isDirectory: true),
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications", isDirectory: true),
    ]
    for dir in appDirs {
        if let items = try? FileManager.default.contentsOfDirectory(atPath: dir.path) {
            if items.contains(where: {
                $0.lowercased().hasSuffix(".app")
                    && String($0.dropLast(4)).lowercased() == lower
            }) {
                return nil
            }
        }
    }
    // 顺序有讲究：先匹配「正在前台的那个」，避免 Chrome 有 5 个 helper 进程时选错。
    let partial = apps.filter {
        ($0.localizedName ?? "").lowercased().contains(lower)
            || ($0.bundleIdentifier ?? "").lowercased().contains(lower)
    }
    if let front = partial.first(where: { $0.processIdentifier == active }) { return front }
    return partial.first
}

// ---------------------------------------------------------------------------
// 统一目标解析（R2）
//
// 所有动作（write 全动作 + read + screenshot + get_app）都走这里：
// 优先级 显式 pid（int / 字符串）> app（名字 / bundle / pid 字符串）> 缺省退前台。
// 给了 pid / app 却找不到时直接报错，错误里写清查的是谁、pid 是否还活着，
// 绝不静默退化成「当前前台应用」——那是 R1 把字打到错应用的根因。
// ---------------------------------------------------------------------------

/// 从请求里解析 pid 参数（int 或数字字符串）。
func asDouble(_ v: Any?) -> Double? {
    if let d = v as? Double { return d }
    if let n = v as? Int { return Double(n) }
    if let s = v as? String { return Double(s) }
    return nil
}

func parsePid(_ args: [String: Any]) -> pid_t? {
    if let n = args["pid"] as? Int { return pid_t(n) }
    if let s = args["pid"] as? String, let v = pid_t(s) { return v }
    return nil
}

func pidAlive(_ pid: pid_t) -> Bool { kill(pid, 0) == 0 }

struct ResolvedTarget {
    let pid: pid_t
    let app: NSRunningApplication?   // 无 bundle 进程可能为 nil
    let name: String
    /// "pid" / "app-pid" / "app" / "frontmost"
    let source: String
}

func resolveTarget(pidArg: pid_t?, appQuery: String?, allowFrontmost: Bool) throws -> ResolvedTarget {
    if let pid = pidArg {
        guard pid > 0 else { throw DriverError("PID 必须是正整数。按应用名定位时请省略 pid。",code:"E_INVALID_PID") }
        guard pidAlive(pid) else {
            throw DriverError("目标 pid \(pid) 已不在运行（kill(pid,0) 失败）。先用 list_apps / get_app 核对当前 pid。",
                               code: "target_not_found")
        }
        let app = NSRunningApplication(processIdentifier: pid)
        let name = app?.localizedName ?? app?.bundleIdentifier ?? "pid \(pid)"
        return ResolvedTarget(pid: pid, app: app, name: name, source: "pid")
    }
    if let q = appQuery, !q.isEmpty {
        // 纯数字字符串按 pid 直通。
        if let v = pid_t(q) {
            guard v > 0, pidAlive(v) else {
                throw DriverError("查询 \(q) 被当作 pid，但进程 \(v) 已不在运行。", code: "target_not_found")
            }
            let app = NSRunningApplication(processIdentifier: v)
            return ResolvedTarget(pid: v, app: app,
                                  name: app?.localizedName ?? "pid \(v)", source: "app-pid")
        }
        try requireUnambiguousApp(q)
        guard let app = findApp(q) ?? findApp(canonicalAppQuery(q)) else {
            throw DriverError("没找到 \(q)。按名字 / bundle 查「\(q)」在运行进程里无匹配；先用 list_apps 核对，或直接给 pid。",
                               code: "target_not_found")
        }
        if let bundle = app.bundleIdentifier {
            try requireUnambiguousApp(bundle)
        }
        return ResolvedTarget(pid: app.processIdentifier, app: app,
                              name: app.localizedName ?? q, source: "app")
    }
    guard allowFrontmost, let front = NSWorkspace.shared.frontmostApplication else {
        throw DriverError("要指定 pid 或 app；当前也读不到前台应用。", code: "target_not_found")
    }
    return ResolvedTarget(pid: front.processIdentifier, app: front,
                          name: front.localizedName ?? "frontmost", source: "frontmost")
}

func isFrontmost(_ pid: pid_t) -> Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
}

/// 读元素当前 AXValue；元素句柄缺失时返回 nil（不算回读失败，只是没东西可比对）。
func readElementValue(_ el: AXUIElement?) -> String? {
    guard let el else { return nil }
    if let value = axString(el,kAXValueAttribute as String) { return value }
    // Some native rich text views expose a range API instead of AXValue.
    guard axString(el,"AXRole") == "AXTextArea", axString(el,"AXSubrole") != "AXSecureTextField",
          let count = (axCopy(el,"AXNumberOfCharacters") as? NSNumber)?.intValue,
          (1...65536).contains(count) else { return nil }
    var range = CFRange(location:0,length:count)
    var raw: CFTypeRef?
    guard let param = AXValueCreate(.cfRange,&range),
          AXUIElementCopyParameterizedAttributeValue(el,"AXStringForRange" as CFString,param,&raw) == .success,
          let text = raw as? String, text.utf16.count == count else { return nil }
    return text
}

/// 读目标应用当前聚焦元素的 AXValue，用于没有 index/name 句柄时的回读校验。
func validNavigationURL(_ text: String) -> Bool {
    guard text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
          let url = URL(string: text), let scheme = url.scheme?.lowercased(),
          ["http", "https"].contains(scheme), url.host?.isEmpty == false,
          url.user == nil, url.password == nil else { return false }
    return true
}

func chromeAddressField(_ pid: pid_t) -> AXUIElement? {
    guard let raw = axCopy(axApp(pid), kAXFocusedUIElementAttribute as String) else { return nil }
    let field = raw as! AXUIElement
    guard axString(field, "AXRole") == "AXTextField" else { return nil }
    var node = field
    for _ in 0..<20 {
        let role = axString(node, "AXRole")
        if role == "AXWebArea" { return nil }
        if role == "AXToolbar" { return field }
        guard let parent = axCopy(node, "AXParent") else { return nil }
        node = parent as! AXUIElement
    }
    return nil
}

private let chromiumAXApps: Set<String> = [
    "com.google.Chrome","com.microsoft.edgemac","org.chromium.Chromium","com.brave.Browser"
]

func focusedInput(_ pid: pid_t) -> AXUIElement? {
    guard let raw = axCopy(axApp(pid), kAXFocusedUIElementAttribute as String),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return (raw as! AXUIElement)
}

// A different value alone can be a focus transition or an unrelated page update.
func pendingInsertion(_ before:String?, selection:TextInsertion?, text:String) -> String? {
    // An empty field has exactly one insertion point, even if the app omits
    // AXSelectedTextRange. A missing value cannot establish this precondition.
    guard let before, !text.isEmpty,
          let expected = selection?.expected(text) ?? (before.isEmpty ? text : nil),
          expected != before, expected.utf16.count <= 65536 else { return nil }
    return expected
}

func confirmedInsertion(_ before: String?, _ after: String?, _ text: String) -> Bool {
    guard let after, !text.isEmpty, after != before else { return false }
    guard let before else { return after == text }
    func normalize(_ s: String) -> String {
        s.replacingOccurrences(of:"\r\n",with:"\n").replacingOccurrences(of:"\r",with:"\n")
            .replacingOccurrences(of:"\u{2029}",with:"\n")
    }
    let expected = normalize(text)
    let result = normalize(after)
    guard result.contains(expected) else { return false }
    if result == expected { return true }
    let original = normalize(before)
    return result.components(separatedBy: expected).count > original.components(separatedBy: expected).count
}

func uniqueMatch(_ names: [String], query: String) throws -> Int? {
    let exact = names.indices.filter { names[$0] == query && !query.isEmpty }
    if exact.isEmpty && (1...2).contains(query.count) { return nil }
    let matches = exact.isEmpty ? names.indices.filter { query.isEmpty || names[$0].contains(query) } : exact
    if matches.count > 1 {
        throw DriverError("匹配到多个控件，未点击。请先 read 再指定 snapshot 和 index。", code: "ambiguous_control")
    }
    return matches.first
}

/// A system overlay can cover the entire screen in CG even when transparent.
/// Prefer the actual AX hit for overlays. Never click through an unverified panel.
private func pointOwner(at point: CGPoint, expectedWindow: Int?) throws -> pid_t {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else {
        throw PointOwnerError.owner
    }
    return try resolvePointOwner(list, at: point, excluding: ProcessInfo.processInfo.processIdentifier,
                                 expectedWindow: expectedWindow) {
        var hit: AXUIElement?
        var actual: pid_t = 0
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x),
                Float(point.y), &hit) == .success, let hit,
              AXUIElementGetPid(hit, &actual) == .success else { return nil }
        return actual
    }
}

func topmostOwnerPid(at point: CGPoint) -> pid_t? {
    try? pointOwner(at: point, expectedWindow: nil)
}

/// 隔离口径：驱动不主动 activate / 抬窗 / 抢前台。这里只做「目标是否已是前台」的判定，
/// 前台需求路径（cursor 点击、HID 键盘/按键/滚动）在目标非前台时直接拒绝，由调用方报错。
func frontAppName() -> String {
    let f = NSWorkspace.shared.frontmostApplication
    return "\(f?.localizedName ?? "")（pid=\(f?.processIdentifier ?? -1)）"
}

func axApp(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    // Limit individual root queries when a modal panel stalls the AX server.
    AXUIElementSetMessagingTimeout(app, 1.0)
    return app
}

func axWindows(_ app: AXUIElement) -> [AXUIElement] {
    var wins: [AXUIElement] = []
    if let v = axCopy(app, kAXWindowsAttribute as String) as? [AXUIElement] {
        wins = v
    } else if let w = axCopy(app, kAXFocusedWindowAttribute as String) {
        wins = [w as! AXUIElement]
    }
    // 顺序不是「主窗口优先」：翻译气泡、搜索浮层这类小窗会排在前面，而模型默认读
    // window 0，于是它看到的永远是那个气泡。把 AXMainWindow 提到 0 位。
    if let main = axCopy(app, kAXMainWindowAttribute as String) {
        let m = main as! AXUIElement
        wins.removeAll { CFEqual($0, m) }
        wins.insert(m, at: 0)
    }
    return wins
}

// AppKit may expose a sheet only as a child or an ancestor of the focused field.
// Keep capture/window indices independent of the accessibility reading order.
func readableWindows(_ app: AXUIElement) -> [AXUIElement] {
    var wins = axWindows(app)
    var current = axCopy(app, "AXFocusedUIElement")
    for _ in 0..<16 {
        guard let raw = current, CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
        let el = raw as! AXUIElement
        let role = axString(el, "AXRole")
        if role == "AXSheet" || axString(el, "AXSubrole") == "AXDialog" {
            wins.removeAll { CFEqual($0, el) }
            return [el] + wins
        }
        if role == "AXWindow" { break }
        current = axCopy(el, "AXParent")
    }
    if let win = wins.first, let sheet = axChildren(win).first(where: { axString($0,"AXRole") == "AXSheet" }) {
        wins.removeAll { CFEqual($0, sheet) }
        wins.insert(sheet, at: 0)
    }
    return wins
}

func windowDesc(_ w: AXUIElement) -> [String: Any] {
    var d: [String: Any] = [:]
    d["title"] = axString(w, kAXTitleAttribute as String) ?? ""
    if let p = axPoint(w, kAXPositionAttribute as String) { d["x"] = Int(p.x); d["y"] = Int(p.y) }
    if let s = axSize(w, kAXSizeAttribute as String) { d["w"] = Int(s.width); d["h"] = Int(s.height) }
    d["role"] = axString(w, kAXRoleAttribute as String) ?? "AXWindow"
    return d
}

// 屏幕坐标：AX 的 position 是左上原点、CGEvent 也是左上原点，不用翻转。
func center(_ el: AXUIElement) -> CGPoint? {
    guard let p = axPoint(el, kAXPositionAttribute as String),
          let s = axSize(el, kAXSizeAttribute as String) else { return nil }
    return CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2)
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let p = axPoint(el, kAXPositionAttribute as String),
          let s = axSize(el, kAXSizeAttribute as String) else { return nil }
    return CGRect(x: p.x, y: p.y, width: s.width, height: s.height)
}

/// 本次动作命中的元素矩形，供 auditWrap 写进审计、监视器据此画红框。
/// 输入循环是单线程的，动作开始前置空即可，不需要额外加锁。
var lastActedElementBounds: CGRect?

// ---------------------------------------------------------------------------
// 读树
// ---------------------------------------------------------------------------

func label(_ el: AXUIElement, inWebArea:Bool = false) -> (role: String, name: String, value: String?) {
    let role = axString(el, kAXRoleAttribute as String) ?? "AXUnknown"
    var name = axString(el, kAXTitleAttribute as String) ?? ""
    if name.isEmpty { name = axString(el, kAXDescriptionAttribute as String) ?? "" }
    // 刻意不回退到 AXIdentifier：AppKit 控件的 identifier 长成 `_NS:29`，
    // 对模型毫无信息量，却会挤掉真正该出现的那一行。
    if name.hasPrefix("_NS:") { name = "" }
    if inWebArea && webFieldRoles.contains(role) && name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
        name = webFieldFallback { axString(el,$0) }
    }
    var value = axString(el, kAXValueAttribute as String)
    if let v = value, v.trimmingCharacters(in: .whitespaces).isEmpty { value = nil }
    return (role, name, value)
}

func walk(_ el: AXUIElement, depth: Int, snap: Snapshot, nodes: inout Int,
          chars: inout Int, truncated: inout Bool, indent: String, limit: Int, parent: AXUIElement? = nil, childIndex: Int = -1, inWebArea: Bool = false) throws {
    try DesktopControl.shared.check()
    if nodes >= MAX_NODES || chars >= limit || depth > MAX_DEPTH {
        if !truncated { truncated = true }
        return
    }
    nodes += 1

    let (role, name, rawValue) = label(el,inWebArea:inWebArea)
    let value = rawValue != nil && axString(el,"AXSubrole") == "AXSecureTextField" ? nil : rawValue
    let kids = axChildren(el)
    let acts = axActions(el)
    let interactive = INTERACTIVE.contains(role)
    let clickable = acts.contains(kAXPressAction as String) || acts.contains("AXConfirm")

    // 只留下「有名字」或「能点」的节点。容器（pane/group/scrollArea）不带名字时
    // 整层塌掉，只保留缩进语义——UIA 那套动辄 78k 字符的树就是这么来的。
    if !name.isEmpty || interactive || clickable || value != nil {
        var line = "\(indent)[\(snap.elements.count)] \(shortRole(role))"
        if !name.isEmpty { line += " \"\(clip(name))\" " }
        if let v = value, !v.isEmpty {
            let cap = min(snap.valueLimit, max(0, limit - chars - line.count - 16))
            if snap.valueLimit > VALUE_CLIP && v.count > cap { truncated = true }
            line += " value=\"\(clip(v,cap))\" "
        }
        if ["AXButton","AXRow","AXCell"].contains(role), axFrame(el)?.isEmpty == true {
            line += " [offscreen]"
        }
        if clickable && !acts.contains(kAXPressAction as String) { line += " [\(acts.prefix(2).joined(separator: "/"))]" }
        if line.count + chars < limit {
            snap.elements.append(ObservedControl(element: el, parent: parent, childIndex: childIndex, inWebArea:inWebArea, role: role, name: name, value: value))
            snap.rows.append(line.trimmingCharacters(in: .whitespaces))
            chars += line.count + 1
        } else {
            truncated = true
            chars = limit
            return
        }
    }

    for (index,kid) in kids.enumerated() {
        try walk(kid, depth: depth + 1, snap: snap, nodes: &nodes, chars: &chars,
             truncated: &truncated, indent: indent + "  ", limit: limit, parent: el, childIndex: index, inWebArea: inWebArea || role == "AXWebArea")
        if nodes >= MAX_NODES || chars >= limit { break }
    }
}

// ---------------------------------------------------------------------------
// 输入
// ---------------------------------------------------------------------------

let KEYCODES: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "keypadenter": 76, "tab": 48, "space": 49, "escape": 53, "esc": 53,
    "delete": 51, "backspace": 51, "forwarddelete": 117,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8,
    "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24,
    "9": 25, "7": 26, "minus": 27, "8": 28, "0": 29, "o": 31, "u": 32,
    "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
    "-": 27, "=": 24, "[": 33, "]": 30, ";": 41, "'": 39,
    ",": 43, ".": 47, "/": 44, "\\": 42, "`": 50,
    "keypadminus": 78, "keypadplus": 69, "keypadmultiply": 67, "keypaddivide": 75,
    "keypadequal": 81, "keypaddecimal": 65, "keypad0": 82, "keypad1": 83, "keypad2": 84,
    "keypad3": 85, "keypad4": 86, "keypad5": 87, "keypad6": 88, "keypad7": 89,
    "keypad8": 91, "keypad9": 92,
    "comma": 43, "period": 47, "slash": 44, "semicolon": 41, "quote": 39,
    "leftbracket": 33, "rightbracket": 30, "backslash": 42, "grave": 50,
]

func typeText(_ text: String, guardFocus: () throws -> Void = {}) throws {
    let src = CGEventSource(stateID: .hidSystemState)
    let units = Array(text.utf16)
    var i = 0
    while i < units.count {
        try DesktopControl.shared.check()
        try guardFocus()
        var end = min(i + 16, units.count)          // 一次最多 20 个 UTF-16 单元
        if end < units.count && UTF16.isTrailSurrogate(units[end]) { end -= 1 }
        var chunk = Array(units[i..<end])
        for down in [true, false] {
            let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)
            ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
            ev?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
            ev?.post(tap: .cghidEventTap)
        }
        i = end
        usleep(8_000)
    }
}

func forEachInputScalar(_ text: String, send: (Unicode.Scalar) throws -> Void) throws {
    for scalar in text.unicodeScalars {
        try DesktopControl.shared.check()
        try send(scalar)
    }
}

/// 往指定进程里打键盘，不走 HID：前台应用不换、用户正在打的字不被打断。
/// 实测 AppKit 应用吃这套（后台 TextEdit 收到整段文字），Chromium 系待验。
func typeIntoPid(_ text: String, pid: pid_t, check: () throws -> Void = {}) throws {
    let src = CGEventSource(stateID: .hidSystemState)
    try forEachInputScalar(text) { scalar in
        try check()
        var units = Array(scalar.utf16)
        for down in [true, false] {
            guard let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
            ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
            ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            ev.postToPid(pid)
        }
        usleep(6_000)
    }
}

func chordParts(_ chord: String) throws -> (CGKeyCode,CGEventFlags) {
    var flags: CGEventFlags = []
    var key: String?
    let sequence = chord == "+" || chord.hasSuffix("++") ? String(chord.dropLast()) + "plus" : chord
    for raw in sequence.split(separator: "+") {
        let part = raw.trimmingCharacters(in: .whitespaces).lowercased()
        switch part {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "opt", "option", "alt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        case "plus": flags.insert(.maskShift); key = "equal"
        case "=": key = "equal"
        case "-": key = "minus"
        case "[","bracketleft": key = "leftbracket"
        case "]","bracketright": key = "rightbracket"
        case "{","braceleft": flags.insert(.maskShift); key = "leftbracket"
        case "}","braceright": flags.insert(.maskShift); key = "rightbracket"
        default: key = part
        }
    }
    guard let name = key, let code = KEYCODES[name] else {
        throw DriverError("不认识的按键 \(chord)。可用：cmd/shift/opt/ctrl + 单字母/数字，或 return/tab/esc/space/delete/left/right/up/down/f1…f12")
    }
    return (code,flags)
}

func pressChord(_ chord: String, beforeKey: () throws -> Void = {}) throws {
    let (code, flags) = try chordParts(chord)
    let src = CGEventSource(stateID: .hidSystemState)
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else {
        throw DriverError("构造按键事件失败")
    }
    down.flags = flags
    up.flags = flags
    down.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    up.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    try DesktopControl.shared.check()
    // 修饰键只写在 event.flags 里，部分 App（Blender 等自绘界面）收不到修饰位：
    // 会把 cmd+v 当成裸 v、把 shift+F4 当成 F4（F4 = 文件菜单）。
    // 这里对所有带修饰键的组合，都在主键前后真按一次修饰键，让目标从真实 keydown 读修饰位。
    let modKeys: [(CGEventFlags, CGKeyCode)] = [
        (.maskControl, 59), (.maskAlternate, 58), (.maskShift, 56), (.maskCommand, 55),
    ]
    let activeMods = modKeys.filter { flags.contains($0.0) }
    var held: CGEventFlags = []
    var releases = [(CGEventFlags, CGEvent)]()
    defer {
        for (flag, event) in releases.reversed() {
            held.remove(flag)
            event.flags = held
            event.post(tap: .cghidEventTap)
            usleep(8_000)
        }
    }
    for (flag, kc) in activeMods {
        try DesktopControl.shared.check()
        guard let press = CGEvent(keyboardEventSource:src,virtualKey:kc,keyDown:true),
              let release = CGEvent(keyboardEventSource:src,virtualKey:kc,keyDown:false) else {
            throw DriverError("构造修饰键事件失败")
        }
        held.insert(flag)
        press.flags = held
        press.setIntegerValueField(.eventSourceUserData,value:LAJI_MAGIC)
        release.setIntegerValueField(.eventSourceUserData,value:LAJI_MAGIC)
        releases.append((flag,release))
        press.post(tap:.cghidEventTap)
        usleep(12_000)
    }
    try beforeKey()
    try DesktopControl.shared.check()
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
    if !activeMods.isEmpty { usleep(10_000) }
}

/// 和弦直投指定进程（direct 策略）：不走 HID 前台投递，不抢焦点。
func pressChordToPid(_ chord: String, pid: pid_t) throws {
    let (code, flags) = try chordParts(chord)
    let src = CGEventSource(stateID: .hidSystemState)
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else {
        throw DriverError("构造按键事件失败")
    }
    down.flags = flags
    up.flags = flags
    down.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    up.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    try DesktopControl.shared.check()
    // 修饰键只在 event.flags 里带：部分自绘界面（Blender 的 GHOST 等）只从真实
    // 修饰键 keydown/keyup 读修饰位，直投 pid 时会把 cmd+v 退化成裸 v、shift+f4 退化成 f4。
    // 这里在组合键前后各真按一次修饰键，让目标进程自己看到修饰键状态。
    let modKeys: [(CGEventFlags, CGKeyCode)] = [
        (.maskControl, 59), (.maskAlternate, 58), (.maskShift, 56), (.maskCommand, 55),
    ]
    let activeMods = modKeys.filter { flags.contains($0.0) }
    for (f, kc) in activeMods {
        guard let ev = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: true) else { continue }
        ev.flags = f
        ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        ev.postToPid(pid)
        usleep(12_000)
    }
    down.postToPid(pid)
    usleep(20_000)
    up.postToPid(pid)
    if !activeMods.isEmpty { usleep(10_000) }
    for (_, kc) in activeMods.reversed() {
        guard let ev = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false) else { continue }
        ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        ev.postToPid(pid)
        usleep(8_000)
    }
}

private func doubleClickAt(_ point: CGPoint, pid: pid_t, args: [String:Any]) throws {
    let human = InputGate.shared.lastInput
    for count in 1...2 {
        try DesktopControl.shared.check()
        try checkFrameWindow(args,pid:pid)
        guard FocusPolicy.shared.canMoveCursor, human == InputGate.shared.lastInput, !InputGate.shared.isPaused,
              isFrontmost(pid), topmostOwnerPid(at:point) == pid else {
            throw DriverError("双击目标或输入状态已变化，请重新观察。",code:"E_REOBSERVE")
        }
        try clickAt(point,button:"left",count:Int64(count))
    }
}

func clickAt(_ p: CGPoint, button: String, count: Int64 = 1) throws {
    ActionRipple.shared.pulse(at: p, button: button)
    let src = CGEventSource(stateID: .hidSystemState)
    let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton) =
        button == "right" ? (.rightMouseDown, .rightMouseUp, .right)
        : (button == "middle" ? (.otherMouseDown, .otherMouseUp, .center) : (.leftMouseDown, .leftMouseUp, .left))
    for (type, pause) in [(CGEventType.mouseMoved, 0), (downType, 15_000), (upType, 25_000)] {
        guard let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: cgButton) else {
            throw DriverError("无法构造指针事件，请重新观察。",code:"E_REOBSERVE")
        }
        ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        if type != .mouseMoved { ev.setIntegerValueField(.mouseEventClickState,value:count) }
        if type != upType { try DesktopControl.shared.check() }
        ev.post(tap: .cghidEventTap)
        if pause > 0 { usleep(useconds_t(pause)) }
    }
}

func moveMouse(to point: CGPoint) {
    let src = CGEventSource(stateID: .hidSystemState)
    let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)
    ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    ev?.post(tap: .cghidEventTap)
}

func scroll(dy: Int, dx: Int) {
    let src = CGEventSource(stateID: .hidSystemState)
    let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
                     wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
    ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
    ev?.post(tap: .cghidEventTap)
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

struct DriverError: Error, CustomStringConvertible {
    let message: String
    let code: String?
    init(_ m: String, code: String? = nil) { message = m; self.code = code }
    var description: String { message }
}

// ---------------------------------------------------------------------------
// 操作实现
// ---------------------------------------------------------------------------

func requireTrusted() throws {
    guard AXIsProcessTrusted() else {
        throw DriverError("""
        没有辅助功能权限。打开 系统设置 → 隐私与安全性 → 辅助功能，把运行 Laji 的进程\
        （开发态是终端 / iTerm，打包后是 Laji）勾上，然后重跑。这一步只能用户自己点。
        """)
    }
}

func opStatus(_ target: DesktopControl.Target) -> [String: Any] {
    let os = ProcessInfo.processInfo.operatingSystemVersion
    let state = DesktopControl.shared.state(target)
    return [
        "version": VERSION,
        "ax_trusted": AXIsProcessTrusted(),
        "screen_capture": CGPreflightScreenCaptureAccess(),
        "os": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
        "snapshots": snapshotOrder,
        "paused": InputGate.shared.isPaused || state == .paused,
        "desktop_control": state.rawValue,
        "stopped": state == .stopped,
        "control_scope": target.run,
        "pause_on_human": FocusPolicy.shared.pauseOnHuman,
        "human_idle_ms": InputGate.shared.humanIdleMs as Any? ?? NSNull(),
        "input_tap": InputGate.shared.tapInstalled,
        "policy": [
            "level": FocusPolicy.shared.level.rawValue,
            "source": FocusPolicy.shared.lastDiagnostics["source"] ?? NSNull(),
        ],
        "permission_advice": PermissionAdvisor.advice(
            axTrusted: AXIsProcessTrusted(),
            screenCapture: CGPreflightScreenCaptureAccess(),
            inputTap: InputGate.shared.tapInstalled),
        "front": NSWorkspace.shared.frontmostApplication.flatMap {
            ["pid": Int($0.processIdentifier), "name": $0.localizedName ?? "", "bundle": $0.bundleIdentifier ?? ""]
        } ?? [:],
        "tasks": TaskRegistry.shared.snapshot().map { $0.dict },
    ]
}

func opListApps() throws -> Any {
    let active = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    let apps = runningApps()
        .map { appInfo($0, active: active) }
        .sorted { (a, b) in
            let af = a["active"] as? Bool ?? false
            let bf = b["active"] as? Bool ?? false
            if af != bf { return af }
            return (a["name"] as? String ?? "") < (b["name"] as? String ?? "")
        }
    return ["apps": apps, "count": apps.count]
}

// Chromium debounces AXEnhancedUserInterface requests for two seconds.
// Keep the lease on the serialized command lane, independent of frame rate.
private struct BrowserAXLease {
    let app: NSRunningApplication
    let issued: TimeInterval
    let result: AXError
}
private var browserAXLeases: [pid_t:BrowserAXLease] = [:]

@discardableResult
private func warmBrowserAX(_ app:NSRunningApplication?) -> BrowserAXLease? {
    guard let app, let bundle = app.bundleIdentifier, chromiumAXApps.contains(bundle),
          !app.isTerminated, AXIsProcessTrusted() else { return nil }
    let pid = app.processIdentifier
    if let existing = browserAXLeases[pid], !existing.app.isTerminated,
       existing.app.isEqual(app) { return existing }
    browserAXLeases = browserAXLeases.filter { !$0.value.app.isTerminated }
    let root = axApp(pid)
    _ = axString(root,"AXRole")
    _ = AXUIElementSetAttributeValue(root,"AXManualAccessibility" as CFString,kCFBooleanTrue)
    let result = AXUIElementSetAttributeValue(root,"AXEnhancedUserInterface" as CFString,kCFBooleanTrue)
    let lease = BrowserAXLease(app:app,issued:ProcessInfo.processInfo.systemUptime,result:result)
    browserAXLeases[pid] = lease
    return lease
}

func releaseBrowserAX() {
    for (pid,lease) in browserAXLeases where lease.result == .success && !lease.app.isTerminated {
        guard let running = NSRunningApplication(processIdentifier:pid), running.isEqual(lease.app) else { continue }
        _ = AXUIElementSetAttributeValue(axApp(pid),"AXEnhancedUserInterface" as CFString,kCFBooleanFalse)
    }
    browserAXLeases.removeAll()
}

// Absolute offsets from the first request. An already warm process never waits.
func webAXRetryOffsets(elapsed:TimeInterval) -> [TimeInterval] {
    [0.08, 0.32, 2.05, 2.30].filter { $0 > elapsed }
}

private func isChromeOrEdge(_ app: NSRunningApplication?, fallbackName: String = "") -> Bool {
    if let bundle = app?.bundleIdentifier?.lowercased() {
        if bundle.hasPrefix("com.google.chrome") || bundle.hasPrefix("com.microsoft.edgemac") {
            return true
        }
    }
    let name = (app?.localizedName ?? fallbackName).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return name == "google chrome" || name == "chrome" || name == "microsoft edge" || name == "edge" || name == "msedge"
}

private func browserTabControls(pid: pid_t, app: NSRunningApplication?) -> [(window: AXUIElement, tab: AXUIElement, title: String)] {
    let appEl = axApp(pid)
    if warmBrowserAX(app) == nil {
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    var out: [(window: AXUIElement, tab: AXUIElement, title: String)] = []
    for win in axWindows(appEl) {
        var queue: [AXUIElement] = [win]
        var head = 0
        var visited = 0
        while head < queue.count && visited < 600 {
            let el = queue[head]
            head += 1
            visited += 1
            let role = axString(el, kAXRoleAttribute as String) ?? ""
            // Only inspect browser chrome; never treat page-owned ARIA tabs as browser tabs.
            if role == "AXWebArea" { continue }
            if role == "AXRadioButton" || role == "AXTab" {
                let raw = (axString(el, kAXTitleAttribute as String)
                    ?? axString(el, kAXDescriptionAttribute as String)
                    ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty {
                    out.append((window: win, tab: el, title: raw))
                    if out.count > 128 { return out }
                }
                continue
            }
            if let children = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement] {
                for c in children.prefix(64) {
                    if queue.count >= 800 { break }
                    queue.append(c)
                }
            }
        }
    }
    return out
}

private func findExactBrowserTab(pid: pid_t, app: NSRunningApplication?, title: String) throws -> (window: AXUIElement, tab: AXUIElement, title: String) {
    let needle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty, needle.count <= 512, !needle.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
        throw targetMismatch()
    }
    let tabs = browserTabControls(pid: pid, app: app)
    if tabs.count > 128 {
        throw DriverError("标签数量超过限制。", code: "E_TAB_SCAN")
    }
    let matches = tabs.filter { $0.title.caseInsensitiveCompare(needle) == .orderedSame }
    if matches.count > 1 {
        throw DriverError("多个同名标签页，需要确认。", code: "E_AMBIGUOUS_WINDOW")
    }
    guard let match = matches.first else {
        throw DriverError("未找到指定浏览器标签页。", code: "E_TAB_NOT_FOUND")
    }
    return match
}

private func opDiscoverTabs(_ args: [String: Any]) throws -> Any {
    try requireTrusted()
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let app = target.app ?? NSRunningApplication(processIdentifier: target.pid)
    guard isChromeOrEdge(app, fallbackName: target.name) else {
        throw targetMismatch()
    }
    let tabs = browserTabControls(pid: target.pid, app: app)
    if tabs.count > 128 {
        throw DriverError("标签数量超过限制。", code: "E_TAB_SCAN")
    }
    let titles = tabs.map { $0.title }
    return ["titles": titles, "pid": Int(target.pid)]
}

func opGetApp(_ args: [String: Any]) throws -> Any {
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    warmBrowserAX(target.app)
    let windows = readableWindows(axApp(pid)).map { windowDesc($0) }
    if hasTestWindowRestriction && windows.count != 1 { throw targetMismatch() }
    return [
        "pid": Int(pid),
        "name": target.name,
        "bundle": target.app?.bundleIdentifier ?? "",
        "frontmost": isFrontmost(pid),
        "windows": windows,
        "window_count": windows.count,
    ]
}

func opRead(_ args: [String: Any], window: Int, maxChars: Int, preferredWindow: AXUIElement? = nil) throws -> Any {
    try requireTrusted()
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    if args["op"] != nil {
        try beginDesktopAction(args, pid: pid, app: target.name, action: "正在查看窗口")
    }
    try DesktopControl.shared.check()
    if args["verify_input_only"] as? Bool == true {
        guard args["frame_window"] as? Int != nil else { throw DriverError("缺少窗口绑定。",code:"E_REOBSERVE") }
        try checkFrameWindow(args,pid:pid)
        let state = reconcileInput(pid,run:args["run_id"] as? String ?? "") ?? "unknown"
        try checkFrameWindow(args,pid:pid)
        return ["input_state":state]
    }
    let appElement = axApp(pid)
    let chromium = target.app?.bundleIdentifier.map(chromiumAXApps.contains) ?? false
    let lease = warmBrowserAX(target.app)
    let wins = readableWindows(appElement)
    if hasTestWindowRestriction && wins.count != 1 { throw targetMismatch() }
    guard !wins.isEmpty else {
        throw DriverError("\(target.name) 没有可读窗口（可能最小化或还没加载完）。",code:"target_window_not_found")
    }
    let idx: Int
    if let preferredWindow {
        guard let match = wins.firstIndex(where: { CFEqual($0, preferredWindow) }) else {
            throw DriverError("原窗口已关闭或切换，请重新读取目标应用。", code: "target_window_not_found")
        }
        idx = match
    } else {
        idx = min(max(window, 0), wins.count - 1)
    }
    let win = wins[idx]

    let snap = newSnapshot(pid: pid, window: idx, windowElement: win)
    let full = args["full"] as? Bool == true
    let budget = max(1_200, min(maxChars, full ? 65536 : MAX_CHARS))
    if full { snap.valueLimit = budget }
    else if target.app?.bundleIdentifier == "com.apple.TextEdit" { snap.valueLimit = min(4096,budget) }
    var nodes = 0
    var chars = 0
    var truncated = false
    var webRetries = 0
    var webWaitMs = 0
    do {
        try walk(win, depth: 0, snap: snap, nodes: &nodes, chars: &chars,
                 truncated: &truncated, indent: "", limit: budget)
        if let lease, snap.wasFrontmost, idx == 0, preferredWindow == nil,
           args["op"] as? String == "read" {
            let clock = ProcessInfo.processInfo
            let revision = DesktopControl.shared.revision
            for offset in webAXRetryOffsets(elapsed:clock.systemUptime - lease.issued) {
                if truncated || snap.elements.contains(where:{ $0.inWebArea }) { break }
                let deadline = lease.issued + offset
                let start = clock.systemUptime
                if start >= deadline { continue }
                while clock.systemUptime < deadline {
                    try DesktopControl.shared.check()
                    guard revision == DesktopControl.shared.revision, isFrontmost(pid) else {
                        throw DriverError("等待网页时焦点或控制状态变化，请重新观察。",code:"E_REOBSERVE")
                    }
                    Thread.sleep(forTimeInterval:min(0.025,max(0,deadline-clock.systemUptime)))
                }
                webWaitMs += Int((clock.systemUptime - start)*1000)
                guard !lease.app.isTerminated, readableWindows(appElement).first.map({CFEqual($0,win)}) == true,
                      axString(win,"AXTitle") == snap.title, axString(win,"AXDocument") == snap.document else {
                    throw DriverError("等待网页时窗口或文档已变化，请重新观察。",code:"E_REOBSERVE")
                }
                snap.elements.removeAll(keepingCapacity:true)
                snap.rows.removeAll(keepingCapacity:true)
                nodes = 0
                chars = 0
                webRetries += 1
                try walk(win,depth:0,snap:snap,nodes:&nodes,chars:&chars,
                         truncated:&truncated,indent:"",limit:budget)
                try DesktopControl.shared.check()
                guard isFrontmost(pid), revision == DesktopControl.shared.revision else {
                    throw DriverError("网页焦点或控制状态变化，请重新观察。",code:"E_REOBSERVE")
                }
            }
        }
    } catch {
        snapshots.removeValue(forKey: snap.id)
        snapshotOrder.removeAll { $0 == snap.id }
        lastSnapshotId = snapshotOrder.last
        throw error
    }

    var text = snap.rows.joined(separator: "\n")
    if text.count > budget {
        text = String(text.prefix(budget)) + "\n…（已截断，共 \(snap.rows.count) 行；用 max_chars 调大或读子窗口）"
        truncated = true
    }
    var out: [String: Any] = [
        "snapshot": snap.id,
        "app": target.name,
        "pid": Int(pid),
        "window": idx,
        "window_title": windowDesc(win)["title"] ?? "",
        "window_bounds": windowDesc(win),
        "nodes": nodes,
        "rows": snap.rows.count,
        "truncated": truncated,
        "text": text,
    ]
    if chromium {
        let web = snap.elements.filter { $0.inWebArea }
        out["web_ax_retries"] = webRetries
        out["web_ax_wait_ms"] = webWaitMs
        if let lease {
            out["web_ax_request_result"] = Int(lease.result.rawValue)
            out["web_ax_age_ms"] = Int((ProcessInfo.processInfo.systemUptime-lease.issued)*1000)
        }
        out["web_ax_nodes"] = web.count
        out["web_ax_fields"] = web.filter { webFieldRoles.contains($0.role) }.count
        if web.isEmpty {
            out["web_ax_hint"] = "此快照未读到网页控件。请重新读取或用当前窗口画面定位，勿把地址栏当网页输入框。"
        }
    }
    if let state = reconcileInput(pid,run:args["run_id"] as? String ?? "") { out["input_state"] = state }
    if full {
        out["element_bounds"] = snap.elements.enumerated().compactMap { index, control -> [String:Any]? in
            guard let rect = axFrame(control.element) else { return nil }
            return ["index":index, "x":rect.minX, "y":rect.minY, "w":rect.width, "h":rect.height]
        }
    }
    if truncated {
        out["hint"] = "只列了 \(snap.rows.count) 行（节点上限 \(MAX_NODES)）。目标没出现就换窗口或先用 get_app 看窗口标题。"
    }
    return out
}

// 编号必须在「同一个应用」的快照里解释：用户一边点 Finder、模型一边操作 Chrome 时，
// 用全局最新的那一份会点错窗口——这是比 stale 更贵的错。
func snapshotFor(_ pid: pid_t?) -> Snapshot? {
    if let p = pid {
        for id in snapshotOrder.reversed() where snapshots[id]?.pid == p {
            return snapshots[id]
        }
        return nil
    }
    if let id = lastSnapshotId { return snapshots[id] }
    return nil
}

/// 按屏幕坐标找元素直接 AXPress：不挪光标、不抢焦点，人在这边照样能干活。
/// 只在目标进程自己的元素上按，绝不误触别家应用。
func axPressAt(_ p: CGPoint, pid: pid_t) throws -> Bool {
    // 先用「这个应用自己的元素树」做命中测试：系统级的命中只会落在最上层窗口，
    // 目标在后台就永远命不中；拿应用元素去问，后台窗口照样能问到里面的控件。
    var hit: AXUIElement?
    var err = AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(p.x), Float(p.y), &hit)
    if err != .success || hit == nil {
        err = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &hit)
    }
    guard err == .success, let el = hit else { return false }
    var owner: pid_t = 0
    AXUIElementGetPid(el, &owner)
    guard owner == pid else { return false }
    for action in [kAXPressAction, kAXConfirmAction, kAXPickAction] {
        try DesktopControl.shared.check()
        let result = AXUIElementPerformAction(el, action as CFString)
        if result == .cannotComplete {
            throw DriverError("AX 操作超时，请只读核对，勿补点。",code:"E_WRITE_UNCERTAIN")
        }
        if result == .success {
            lastActedElementBounds = axFrame(el)
            return true
        }
    }
    return false
}

func toggleChanged(_ before: String?, _ after: String?) -> Bool {
    switch (before,after) {
    case ("0","1"),("1","0"),("true","false"),("false","true"): return true
    default: return false
    }
}

func uniqueSibling(_ labels: [(String,String)], index: Int, name: String) -> Bool {
    guard labels.indices.contains(index), !name.isEmpty, labels[index].0 == "AXButton",
          labels[index].1 == name else { return false }
    return labels.filter { $0.0 == "AXButton" && $0.1 == name }.count == 1
}

// SwiftUI can replace a row between read and click. Re-resolve only within
// the original parent, never by a fuzzy app-wide search or an old coordinate.
private func freshButton(_ control: ObservedControl, snap: Snapshot) throws -> AXUIElement? {
    guard control.role == "AXButton", !control.name.isEmpty, let parent = control.parent,
          isFrontmost(snap.pid), snap.window == 0,
          snap.elements.filter({ $0.role == control.role && $0.name == control.name }).count == 1
          else { return nil }
    let children = axChildren(parent)
    guard children.count <= 128, children.indices.contains(control.childIndex) else { return nil }
    let deadline = ProcessInfo.processInfo.systemUptime + 0.18
    var labels = [(String,String)]()
    for child in children {
        try DesktopControl.shared.check()
        guard ProcessInfo.processInfo.systemUptime < deadline else { return nil }
        let info = label(child)
        guard info.role != "AXUnknown" else { return nil }
        labels.append((info.role,info.name))
    }
    guard uniqueSibling(labels,index:control.childIndex,name:control.name) else { return nil }
    let button = children[control.childIndex]
    var owner: pid_t = 0
    guard AXUIElementGetPid(button,&owner) == .success, owner == snap.pid,
          axCopy(button,"AXWindow").map({CFEqual($0,snap.windowElement)}) == true,
          axActions(button).contains("AXPress"),
          axString(button,"AXEnabled") != "false", isFrontmost(owner),
          readableWindows(axApp(owner)).first.map({CFEqual($0,snap.windowElement)}) == true,
          axString(snap.windowElement,"AXTitle") == snap.title,
          axString(snap.windowElement,"AXDocument") == snap.document else { return nil }
    return button
}

func validateObservedControl(_ control: ObservedControl, in snap: Snapshot, pid: pid_t, click: Bool) throws -> AXUIElement {
    func stale(_ reason: String) -> DriverError {
        DriverError("快照 \(snap.id) 已失效 [\(reason)]。请重新 read。",code:"stale_control")
    }
    guard snap.pid == pid, !snap.invalidated, snapshotFor(pid)?.id == snap.id else { throw stale("snapshot") }
    guard !snap.wasFrontmost || isFrontmost(pid) else { throw stale("foreground") }
    guard snap.title == axString(snap.windowElement,"AXTitle") else { throw stale("window_title") }
    guard snap.document == axString(snap.windowElement,"AXDocument") else { throw stale("document") }
    let windows = readableWindows(axApp(pid))
    guard snap.window == 0 ? windows.first.map({ CFEqual($0,snap.windowElement) }) == true :
        windows.contains(where:{ CFEqual($0,snap.windowElement) }) else { throw stale("window_identity") }
    let element = control.element
    if let window = axCopy(element,kAXWindowAttribute as String), !CFEqual(window,snap.windowElement) {
        guard axString(snap.windowElement,"AXRole") == "AXSheet",
              axCopy(element,"AXTopLevelUIElement").map({ CFEqual($0,snap.windowElement) }) == true else {
            throw stale("control_window")
        }
    }
    let current = label(element,inWebArea:control.inWebArea)
    if click, ["AXButton","AXRow","AXCell"].contains(control.role),
       (axFrame(element)?.isEmpty == true || (current.role == "AXUnknown" && axCopy(element,"AXParent") == nil)) {
        // Do not click after a scroll. The virtualized row may now represent a different item.
        if current.role == control.role, !control.name.isEmpty, current.name == control.name,
           isFrontmost(pid), snap.window == 0,
           axCopy(element,"AXWindow").map({CFEqual($0,snap.windowElement)}) == true,
           axActions(element).contains("AXScrollToVisible") {
            try DesktopControl.shared.check()
            _ = AXUIElementPerformAction(element,"AXScrollToVisible" as CFString)
        }
        snap.invalidated = true
        throw DriverError("控件离屏或已脱离窗口，未点击。请滚动所属列表后重新 read 定位。",code:"E_OFFSCREEN")
    }
    if current.role == "AXUnknown" || current.role != control.role {
        if click, let fresh = try freshButton(control,snap:snap) { return fresh }
        throw stale("role")
    }
    guard current.name == control.name else { throw stale("name") }
    guard !control.name.isEmpty || current.value == control.value else { throw stale("unnamed_value") }
    return element
}

private let webFieldRoles:Set<String> = ["AXTextField","AXTextArea","AXSearchField","AXComboBox"]

func webFieldFallback(_ attribute:(String)->String?) -> String {
    for key in ["AXPlaceholderValue","AXLabel","AXDOMIdentifier"] {
        if let value = attribute(key)?.trimmingCharacters(in:.whitespacesAndNewlines),
           !value.isEmpty, !value.hasPrefix("_NS:") { return value }
    }
    return ""
}

func browserFieldAllowed(role:String, inWebArea:Bool, requestedName:String) -> Bool {
    !webFieldRoles.contains(role) || inWebArea || !requestedName.isEmpty
}

func resolveElement(_ args: [String: Any], pid: pid_t) throws -> (AXUIElement, String) {
    if let idx = args["index"] as? Int {
        let snapId = args["snapshot"] as? String ?? snapshotFor(pid)?.id
        guard let id = snapId, let snap = snapshots[id] else {
            throw DriverError("没有可用的快照。先 read，再把返回行首的编号（如 3）传给 index。")
        }
        guard idx >= 0 && idx < snap.elements.count else {
            throw DriverError("编号 \(idx) 超出 \(snap.id) 的范围（0…\(snap.elements.count - 1)）。界面变了就重新 read。")
        }
        return (try validateObservedControl(snap.elements[idx], in: snap, pid: pid, click: args["action"] as? String == "click"), "\(snap.id):\(idx)")
    }
    // name/role 定位：只在当前最近一次快照里找，找不到就让模型先 read。
    let name = (args["name"] as? String ?? "").trimmingCharacters(in: .whitespaces)
    let role = (args["role"] as? String ?? "").lowercased()
    guard !name.isEmpty || !role.isEmpty else {
        throw DriverError("要指定 index，或 name/role。")
    }
    let snapId = args["snapshot"] as? String ?? snapshotFor(pid)?.id
    guard let id = snapId, let snap = snapshots[id] else {
        throw DriverError("还没有这个应用的快照。先 read 一次，再按 name 操作。")
    }
    let chromium = NSRunningApplication(processIdentifier:pid)?.bundleIdentifier.map(chromiumAXApps.contains) ?? false
    let candidates = snap.elements.indices.filter {
        let r = snap.elements[$0].role
        if chromium && !browserFieldAllowed(role:r,inWebArea:snap.elements[$0].inWebArea,requestedName:name) {
            return false
        }
        if role.isEmpty && ["click","doubleclick","rightclick"].contains(args["action"] as? String ?? "click")
            && ["AXSheet","AXWindow","AXGroup","AXScrollArea"].contains(r) { return false }
        return role.isEmpty || shortRole(r).lowercased() == role || r.lowercased() == role
    }
    if chromium && name.isEmpty && candidates.isEmpty &&
        webFieldRoles.contains(where:{ shortRole($0).lowercased() == role || $0.lowercased() == role }) {
        throw DriverError("没有可唯一定位的网页输入框。工具栏需明确名称或快照编号，未操作。",code:"ambiguous_control")
    }
    if let match = try uniqueMatch(candidates.map { snap.elements[$0].name }, query: name) {
        let i = candidates[match]
        return (try validateObservedControl(snap.elements[i], in: snap, pid: pid, click: args["action"] as? String == "click"), "\(snap.id):\(i)")
    }
    throw DriverError("在 \(snap.id) 里没找到 role=\(role.isEmpty ? "*" : role) name=\(name)。先 read 看当前界面。")
}

/// 该动作是否抢全局资源（受全局人接管暂停约束）：cursor 点击、HID 键盘注入、activate、scroll。
/// AX 元素动作、CDP、postToPid 直投不抢前台，不算全局资源。
func isGlobalResource(action: String, args: [String: Any], kbPolicy: String) -> Bool {
    switch action {
    case "focus", "activate", "scroll", "drag": return true
    case "key", "type", "type_return":
        if kbPolicy == "activate" { return true }
        return (args["via"] as? String)?.lowercased() == "cursor"
    default:
        return (args["via"] as? String)?.lowercased() == "cursor"
    }
}

/// 主屏点击放行：虚拟屏隔离已废除，桌面操控默认在用户主屏执行；
/// 安全边界由 DesktopControl（Esc/停止）与 FocusPolicy（none 只读档）保证。
func gateMainDisplay(_ pid: pid_t, _ p: CGPoint) throws {
    if FocusPolicy.shared.level == .none {
        throw DriverError("当前打扰档位为 none（只读），禁止点击。", code: "E_FOCUS_REQUIRED")
    }
}

/// 动作前归位校验：目标挂在某个任务上时，窗口必须在该任务屏内；不在就先搬，搬不动报错。
/// 窗口绑定模式：无任务屏概念，直接旁路（不再搬窗）。
func ensureOnTaskScreen(pid: pid_t) throws {
    guard let rec = TaskRegistry.shared.recordFor(pid: pid) else { return }
    if rec.state.windowBound { return }
    let wins = axWindows(axApp(pid))
    guard let win = wins.first else {
        throw TaskError(code: "E_GEOMETRY_CHANGED",
                        message: "pid \(pid) 的窗口已读不到，无法确认是否在任务屏内。",
                        payload: ["task_id": rec.state.id])
    }
    guard let p = axPoint(win, kAXPositionAttribute as String),
          let s = axSize(win, kAXSizeAttribute as String) else { return }
    let rect = CGRect(x: p.x, y: p.y, width: s.width, height: s.height)
    let liveBounds = CGDisplayBounds(rec.state.displayID)
    if liveBounds.intersects(rect) { return }
    let rc = laji_shadow_move_in_handle(rec.handle, pid, nil, nil, nil, nil)
    guard rc == 0 else {
        throw TaskError(code: "E_GEOMETRY_CHANGED",
                        message: "窗口不在任务屏内，且搬回失败（代码 \(rc)）。",
                        payload: ["task_id": rec.state.id])
    }
    usleep(60_000)
}

struct DesktopPreferences {
    let enabled: Bool
    let askPolicy: String
    let confirmSensitive: Bool
    let takeoverOnInput: Bool
    let showGlow: Bool
    let showRipple: Bool
    let showControlBar: Bool
    let enableCdp: Bool
}

func readDesktopPreferences() -> DesktopPreferences {
    let envDir = ProcessInfo.processInfo.environment["LAJI_CONFIG_DIR"]
    let base: URL = (envDir?.isEmpty == false)
        ? URL(fileURLWithPath: envDir!, isDirectory: true)
        : FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/share/laji", isDirectory: true)
    let file = base.appendingPathComponent("laji-settings.json", isDirectory: false)
    guard let data = try? Data(contentsOf: file),
          let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return DesktopPreferences(
            enabled: true, askPolicy: "per_app", confirmSensitive: true,
            takeoverOnInput: true, showGlow: true, showRipple: true, showControlBar: true,
            enableCdp: false
        )
    }
    let settings = (root["values"] as? [String: Any])
        ?? (root["settings"] as? [String: Any])
        ?? root
    return DesktopPreferences(
        enabled: (settings["computerUseEnabled"] as? Bool) ?? true,
        askPolicy: (settings["computerUseAskPolicy"] as? String) ?? "per_app",
        confirmSensitive: (settings["computerUseConfirmSensitive"] as? Bool) ?? true,
        takeoverOnInput: (settings["computerUseTakeoverOnInput"] as? Bool) ?? true,
        showGlow: (settings["computerUseShowGlow"] as? Bool) ?? true,
        showRipple: (settings["computerUseShowRipple"] as? Bool) ?? true,
        showControlBar: (settings["computerUseShowControlBar"] as? Bool) ?? true,
        enableCdp: (settings["computerUseEnableCdp"] as? Bool) ?? false
    )
}

/// 审批弹窗钩子：由 MonitorDock 启动时挂上；headless / 自测下为 nil，按本次放行不挂起。
var approvalPrompt: ((_ key: String, _ name: String, _ deadline: Double) -> ApprovalDecision?)?
private let onceApprovalLock = NSLock()
private var onceApprovedKeys = Set<String>()

/// app 审批闸门：先读总开关与询问策略；未审批时真正阻塞等待决策。
func ensureApproval(app: NSRunningApplication?, name: String, deadline:Double = ProcessInfo.processInfo.systemUptime + 14.75) throws {
    let prefs = readDesktopPreferences()
    if !prefs.enabled {
        throw TaskError(code: "E_APP_DENIED",
                        message: "Computer Use 已在设置中关闭。",
                        payload: ["app": name])
    }
    if prefs.askPolicy == "allow_all" {
        return
    }
    let key = app?.bundleIdentifier?.isEmpty == false ? app!.bundleIdentifier! : name
    let policy = FocusPolicy.shared
    if prefs.askPolicy == "per_app", let d = policy.approval(forKey: key) {
        if d == .denied {
            throw TaskError(code: "E_APP_DENIED",
                            message: "已拒绝 \(name) 的操作授权；在设置里可恢复。",
                            payload: ["app": key])
        }
        return
    }
    onceApprovalLock.lock()
    let allowedOnce = onceApprovedKeys.contains(key)
    onceApprovalLock.unlock()
    if allowedOnce { return }

    // 无 UI（headless / 自测）不弹审批，按本次放行，避免回归挂起。
    if uiClaim?.degraded == true {
        throw TaskError(code:"E_APP_DENIED",message:"已有桌面控制实例，当前实例无法请求授权。",payload:["app":key])
    }
    guard MonitorDock.started, let cb = approvalPrompt else {
        if uiClaim?.active == true {
            throw TaskError(code:"E_APPROVAL_TIMEOUT",message:"授权面板尚未就绪，未执行操作。",payload:["app":key])
        }
        return
    }
    let result = cb(key, name, deadline)
    try DesktopControl.shared.check()
    guard let decision = result else {
        throw TaskError(code:"E_APPROVAL_TIMEOUT",message:"等待 \(name) 授权超时，未执行操作。请确认授权后继续。",payload:["app":key])
    }
    switch decision {
    case .always:
        policy.setApproval(.always, forKey: key)
        onceApprovalLock.lock()
        onceApprovedKeys.insert(key)
        onceApprovalLock.unlock()
    case .once:
        onceApprovalLock.lock()
        onceApprovedKeys.insert(key)
        onceApprovalLock.unlock()
    case .denied:
        throw TaskError(code: "E_APP_DENIED",
                        message: "已拒绝 \(name) 的操作授权，未执行任何操作。",
                        payload: ["app": key])
    }
}

/// 审计用 pid 解析：显式 pid > app 名/bundle 查活进程；查不到返回 nil。
func auditPid(_ args: [String: Any]) -> pid_t? {
    if let p = parsePid(args) { return p }
    if let q = args["app"] as? String, !q.isEmpty { return findApp(q)?.processIdentifier }
    return nil
}

private func cleanLaunchEnvironment() -> [String: String] {
    // 清洗开发态环境变量（如 VITE_DEV_SERVER_URL / LAJI_* / ELECTRON_* / npm_*），
    // 防止启动其它 Electron 应用（如 T3 Code / VS Code）时误加载 Laji 的 Vite 开发前端。
    var cleanEnv = ProcessInfo.processInfo.environment
    for key in Array(cleanEnv.keys) {
        if key.hasPrefix("VITE_")
            || key.hasPrefix("LAJI_")
            || key.hasPrefix("ELECTRON_")
            || key.hasPrefix("npm_")
            || key == "NODE_ENV" {
            cleanEnv.removeValue(forKey: key)
        }
    }
    return cleanEnv
}

// This path runs only as an approved focus write, never from frame capture.
// Reopen the exact running bundle, without passing URLs, files or launch flags.
// Only an explicitly requested new document may use this recovery. The
// ordinary reopen path never synthesizes keystrokes into an unknown window.
private func newDocumentIfAvailable(_ app: NSRunningApplication, args: [String: Any]) throws -> Bool {
    let pid = app.processIdentifier
    guard args["new_document"] as? Bool == true,
          app.bundleIdentifier == "com.apple.TextEdit", isFrontmost(pid),
          frameWindows(pid).isEmpty else { return false }
    let root = axApp(pid)
    let labels = ["新建文稿", "新建文档", "New Document", "新增文件", "新增文稿"]
    var command: AXUIElement?
    if let raw = axCopy(root, "AXFocusedWindow"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
        // A system-owned open panel can expose its controls through the host's AX tree.
        var queue = [raw as! AXUIElement]
        var index = 0
        while index < queue.count && index < 80 {
            let node = queue[index]
            index += 1
            if axString(node, "AXRole") == "AXButton",
               labels.contains(axString(node, "AXTitle") ?? ""), axString(node, "AXEnabled") == "true" {
                guard command == nil else { return false }
                command = node
            }
            if ["AXWindow","AXSheet","AXGroup","AXSplitGroup"].contains(axString(node,"AXRole") ?? "") {
                queue.append(contentsOf: axChildren(node).prefix(80 - queue.count))
            }
        }
    }
    if command == nil, let raw = axCopy(root,"AXMenuBar"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
        for menu in axChildren(raw as! AXUIElement) where ["File","文件","档案","檔案"].contains(axString(menu,"AXTitle") ?? "") {
            for item in axChildren(menu).flatMap({ axChildren($0) }) {
                guard axString(item,"AXRole") == "AXMenuItem",
                      (labels + ["新建","New","新增"]).contains(axString(item,"AXTitle") ?? ""),
                      axString(item,"AXMenuItemCmdChar")?.lowercased() == "n",
                      axString(item,"AXEnabled") == "true" else { continue }
                guard command == nil else { return false }
                command = item
            }
        }
    }
    guard let command else { return false }
    guard args["frame_pid"] as? Int == Int(pid), args["frame_revision"] != nil,
          !app.isTerminated, isFrontmost(pid), !InputGate.shared.isPaused,
          frameWindows(pid).isEmpty else { throw DriverError("窗口已变化，请重新观察。", code:"E_REOBSERVE") }
    try DesktopControl.shared.checkRevision(args)
    try DesktopControl.shared.check()
    guard AXUIElementPerformAction(command, kAXPressAction as CFString) == .success else {
        throw DriverError("新建文稿未获得明确回执，未重试。", code:"E_DOCUMENT_UNCERTAIN")
    }
    return true
}

private func restoreWindow(_ app: NSRunningApplication, args: [String: Any]) throws {
    let pid = app.processIdentifier
    func check() throws {
        try DesktopControl.shared.check()
        try DesktopControl.shared.checkRevision(args)
        guard !app.isTerminated, args["frame_pid"] as? Int == Int(pid),
              args["frame_revision"] != nil else {
            throw DriverError("目标进程已改变，请重新观察。", code: "E_REOBSERVE")
        }
    }
    try check()
    if app.isHidden { app.unhide() }
    if !isFrontmost(pid) {
        do { try focusApp(app) }
        catch let error as DriverError where error.code == "E_REOBSERVE" {
            // A windowless process may need the scoped reopen below before macOS
            // will grant focus. Never swallow an interrupt or change of identity.
            try check()
            guard frameWindows(pid).isEmpty else { throw error }
        }
    }
    try check()
    if !frameWindows(pid).isEmpty { return }
    let windows = axWindows(axApp(pid))
    if let win = windows.first(where: { (axCopy($0, kAXMinimizedAttribute as String) as? Bool) == true }) {
        try check()
        _ = AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        try check()
        _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    } else if let win = windows.first {
        try check()
        _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    }
    for _ in 0..<6 {
        try check()
        if !frameWindows(pid).isEmpty { return }
        usleep(30_000)
    }
    try check()
    guard frameWindows(pid).isEmpty, let bundle = app.bundleURL,
          bundle.isFileURL, bundle.pathExtension.lowercased() == "app",
          let id = app.bundleIdentifier, Bundle(url: bundle)?.bundleIdentifier == id,
          NSRunningApplication.runningApplications(withBundleIdentifier: id).count == 1,
          !app.isTerminated else { return }
    let reopen = Process()
    reopen.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    reopen.arguments = ["-a", bundle.path]
    reopen.environment = cleanLaunchEnvironment()
    try check()
    try reopen.run()
    let reopenDeadline = Date().addingTimeInterval(0.5)
    while reopen.isRunning && Date() < reopenDeadline {
        usleep(20_000)
    }
    if reopen.isRunning {
        reopen.terminate()
        throw DriverError("重新打开窗口超时。", code: "E_REOBSERVE")
    }
    try check()
    if reopen.terminationStatus != 0 {
        throw DriverError("应用正在运行，但系统未能重新打开其窗口。", code: "E_WINDOW_REOPEN")
    }
}

// One activation request, then one PID-scoped AX recovery. No global keys,
// shell automation or repeated launches when macOS refuses activation.
func focusApp(_ app: NSRunningApplication, restoreSingle: Bool = false) throws {
    let pid = app.processIdentifier
    let human = InputGate.shared.lastInput
    func check() throws {
        try DesktopControl.shared.check()
        guard !InputGate.shared.isPaused, !FocusPolicy.shared.pauseOnHuman || InputGate.shared.lastInput == human else {
            throw DriverError("切换期间用户已接管。",code:"E_INTERRUPTED")
        }
        guard !app.isTerminated else { throw DriverError("应用已退出。",code:"E_REOBSERVE") }
    }
    func waitFront(_ seconds: Double) throws -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        repeat {
            try check()
            if isFrontmost(pid) && !app.isHidden { return true }
            usleep(15_000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }
    try check()
    if isFrontmost(pid) && !app.isHidden { return }
    if app.isHidden { app.unhide() }
    try check()
    if #available(macOS 14.0, *) { _ = app.activate() }
    else { _ = app.activate(options:[.activateIgnoringOtherApps]) }
    if try waitFront(0.15) { return }
    let root = axApp(pid)
    try check()
    _ = AXUIElementSetAttributeValue(root,kAXFrontmostAttribute as CFString,kCFBooleanTrue)
    if try waitFront(0.09) { return }
    let windows = axWindows(root)
    if let window = windows.first {
        let minimized = axCopy(window,kAXMinimizedAttribute as String) as? Bool == true
        if minimized && restoreSingle && windows.count == 1 {
            try check()
            _ = AXUIElementSetAttributeValue(window,kAXMinimizedAttribute as CFString,kCFBooleanFalse)
        }
        if !minimized || (restoreSingle && windows.count == 1) {
            try check()
            _ = AXUIElementSetAttributeValue(window,kAXMainAttribute as CFString,kCFBooleanTrue)
            try check()
            _ = AXUIElementPerformAction(window,kAXRaiseAction as CFString)
        }
    }
    guard try waitFront(0.45) else {
        throw DriverError("应用正在运行，系统尚未授予前台焦点。请重新观察，勿重复启动。",code:"E_REOBSERVE")
    }
}

// Use the cursor once for foreground web buttons only when the system-wide
// hit lands on that exact button (or its label), never as a retry after AXPress.
private func verifiedWebPoint(_ button:AXUIElement, pid:pid_t) -> CGPoint? {
    guard FocusPolicy.shared.canMoveCursor, isFrontmost(pid),
          axString(button,"AXRole") == "AXButton", axString(button,"AXEnabled") != "false",
          let point = center(button) else { return nil }
    func parent(_ el:AXUIElement) -> AXUIElement? {
        guard let raw = axCopy(el,"AXParent"), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),Float(point.x),Float(point.y),&hit) == .success,
          var current = hit else { return nil }
    for _ in 0..<4 {
        if CFEqual(current,button) { return point }
        guard let next = parent(current) else { break }
        current = next
    }
    return nil
}

func approvalSeconds(_ milliseconds:Int?) -> Double {
    // Reserve time for the response and never exceed the caller's budget.
    max(0,Double(min(milliseconds ?? 15000,15000))/1000 - 0.25)
}

private func awaitInputFocus(_ field:AXUIElement,pid:pid_t,args:[String:Any]) throws {
    let end = ProcessInfo.processInfo.systemUptime + 0.16
    repeat {
        try DesktopControl.shared.check()
        guard isFrontmost(pid) else { break }
        if focusedInput(pid).map({CFEqual($0,field)}) == true {
            try checkFrameWindow(args,pid:pid)
            return
        }
        usleep(10_000)
    } while ProcessInfo.processInfo.systemUptime < end
    throw DriverError("输入框焦点未确认，请重新观察，未补点。",code:"E_REOBSERVE")
}

private func targetMismatch() -> DriverError {
    DriverError("指定的应用、窗口或页面无法核实，已停止。", code:"E_TARGET_MISMATCH")
}

private func verifyPage(_ args: [String:Any], pid:pid_t) throws {
    guard let page = args["expected_page"] as? String else { return }
    guard !page.isEmpty, let front = frameWindows(pid).first,
          let title = front[kCGWindowName as String] as? String,
          title == page || title == page + " - " + (NSRunningApplication(processIdentifier:pid)?.localizedName ?? "")
    else { throw targetMismatch() }
}

func opWrite(_ args: [String: Any]) throws -> Any {
    try requireTrusted()
    let action = (args["action"] as? String ?? "click").lowercased()
    let approvalDeadline = ProcessInfo.processInfo.systemUptime + approvalSeconds(args["timeout_ms"] as? Int)
    if args["append"] as? Bool == true && (action != "type" || args["replace"] as? Bool == true || args["require_empty"] as? Bool == true) {
        throw DriverError("追加只允许单独用于 type。",code:"E_REOBSERVE")
    }
    defer { Preview.shared.actionFinished() }

    // 统一目标解析：显式 pid > app > 缺省退前台；给了却找不到直接报错，不退化成前台。
    let pidArg = parsePid(args)
    let target: ResolvedTarget
    do {
        target = try resolveTarget(pidArg: pidArg, appQuery: args["app"] as? String, allowFrontmost: true)
    } catch let error as DriverError {
        guard args["snapshot"] == nil, error.code == "target_not_found", action == "focus", args["launch"] as? Bool == true,
              pidArg == nil, args["frame_window"] == nil, args["window"] == nil,
              let name = args["app"] as? String, !name.contains("/"), !name.contains(":"),
              !InputGate.shared.isPaused else { throw error }
        try PolicyGate.check(action:action,via:nil,keyboardPolicy:"activate")
        let query = canonicalAppQuery(name)
        let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:query)
            ?? findAppBundleByLocalizedName(name).map { URL(fileURLWithPath:$0) }
        guard let url, let id = Bundle(url:url)?.bundleIdentifier else { throw error }
        try beginDesktopAction(args,pid:0,app:id,action:"正在启动应用")
        try ensureApproval(app:nil,name:id,deadline:approvalDeadline)
        guard !InputGate.shared.isPaused else {
            throw DriverError("用户正在接管，未启动应用。",code:"E_INTERRUPTED")
        }
        var launch = args
        launch["app"] = id
        _ = try opOpen(launch)
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier:id).first else {
            throw DriverError("已请求启动，请稍后读取窗口。",code:"E_REOBSERVE")
        }
        target = try resolveTarget(pidArg:app.processIdentifier,appQuery:nil,allowFrontmost:false)
    }
    let pid = target.pid
    try verifyPage(args,pid:pid)
    if let supplied = args["snapshot"] {
        guard let id = supplied as? String, let snap = snapshots[id],
              snap.pid == pid, !snap.invalidated, snapshotFor(pid)?.id == id,
              snap.title == axString(snap.windowElement,"AXTitle"),
              snap.document == axString(snap.windowElement,"AXDocument"),
              (snap.window != 0 || readableWindows(axApp(pid)).first.map({CFEqual($0,snap.windowElement)}) == true)
        else {
            throw DriverError("快照不属于当前应用或已失效。请重新 read。",code:"stale_control")
        }
    }
    try beginDesktopAction(args, pid: pid, app: target.name, action: actionDescription(action, args, pid: pid))
    try ensureApproval(app: target.app, name: target.name,deadline:approvalDeadline)
    try DesktopControl.shared.check()

    // 仅显式 direct 或隔离任务允许后台键盘投递。
    // activate：先激活目标等一小段，再走 HID typeText。
    let kbPolicy = ((args["keyboard_policy"] as? String) ?? "direct").lowercased()
    let via = (args["via"] as? String)?.lowercased()

    // 打扰档位闸门：none/notify 档下 focus/activate、via=cursor、全局 scroll 等需要
    // 全局资源的路径在这里统一过闸，不抬窗、不发真光标事件；抛 E_FOCUS_REQUIRED。
    try PolicyGate.check(action: action, via: via, keyboardPolicy: kbPolicy)

    // 动作前窗口归位校验：目标窗口 frame 与任务屏 bound 不相交 → 先搬；搬不动报错。
    if args["frame_window"] != nil {
        try checkFrameWindow(args, pid: pid)
    } else {
        try ensureOnTaskScreen(pid: pid)
    }

    // 暂停闸门分级（不一刀切）：
    //   - 任务暂停：本任务所有动作拦，其它任务不受影响；
    //   - 全局人接管：拦截前台写操作和全局资源操作。
    let taskRec = TaskRegistry.shared.recordFor(pid: pid)
    if let rec = taskRec, TaskRegistry.shared.isHumanTakeover(id: rec.state.id) {
        throw TaskError(code: "E_HUMAN_TAKEOVER",
                        message: "task \(rec.state.id)（\(rec.state.label)）人正在接管，本任务自动动作未执行；退出接管后恢复。其它任务不受影响。",
                        payload: ["task_id": rec.state.id])
    }
    if let rec = taskRec, TaskRegistry.shared.isCancelled(id: rec.state.id) {
        throw TaskError(code: "E_TASK_STOPPED",
                        message: "task \(rec.state.id)（\(rec.state.label)）已停止，本任务动作未执行；其它任务不受影响。",
                        payload: ["task_id": rec.state.id])
    }
    if taskRec?.state.status == .paused {
        throw TaskError(code: "E_TASK_PAUSED",
                        message: "task \(taskRec!.state.id)（\(taskRec!.state.label)）已暂停，本任务动作未执行；其它任务不受影响。",
                        payload: ["task_id": taskRec!.state.id])
    }
    let run = args["run_id"] as? String ?? ""
    if let source = sourceBindings[run] { try source.validate() }
    try guardUncertainInput(pid, run:run, action:action, chord:args["key"] as? String)
    let directed = (via == "ax" && ["click","set_value","setvalue"].contains(action))
        || (args["keyboard_policy"] as? String == "direct" && ["type","text","key","hotkey"].contains(action))
    if !isFrontmost(pid), taskRec?.state.windowBound != false, !directed,
       ["type","text","click","set_value","setvalue","key","hotkey","click_at","doubleclick","rightclick"].contains(action),
       (kbPolicy != "activate" || action == "type" || action == "text") {
        let frontDesc = NSWorkspace.shared.frontmostApplication.map {
            "\($0.localizedName ?? "?")（\($0.bundleIdentifier ?? "?") pid \($0.processIdentifier)）"
        } ?? "未知"
        throw DriverError("前台已切换（当前前台：\(frontDesc)），未执行操作。请重新观察；若是自绘界面（如 Blender / 游戏）可传 keyboard_policy=direct 直投 pid。",code:"E_REOBSERVE")
    }
    let globalResource = isFrontmost(pid) || isGlobalResource(action: action, args: args, kbPolicy: kbPolicy)
    if InputGate.shared.isPaused, (args["force"] as? Bool) != true, globalResource {
        throw DriverError("""
        user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有点。等你点了浮层上的「继续」再发一次；确实要我盖上去就传 force=true。
        """)
    }
    // 自己动手的这段时间里，别把自己挪光标带出来的事件当成「人接管」。
    InputGate.shared.ignore(for: 0.6)

    try DesktopControl.shared.check()
    Preview.shared.attach(pid: pid, name: target.name, window: taskRec?.state.windowID)

    let chord = (args["key"] as? String ?? "").lowercased().replacingOccurrences(of:" ",with:"")
    if ["navigate","type_return","switch_tab"].contains(action)
        || (["key","hotkey"].contains(action) && (chord.contains("tab") ||
            ["cmd+t","cmd+w","cmd+n","cmd+r","return","enter","cmd+[","cmd+]"].contains(chord)
            || chord.range(of:"^(cmd|command|meta)\\+([1-9]|t|w|n|r|shift\\+t)$", options:.regularExpression) != nil)) {
        for snap in snapshots.values where snap.pid == pid { snap.invalidated = true }
    }
    do {
        let reply = try performWrite(args, target:target, action:action, kbPolicy:kbPolicy)
        if ["click","click_at","doubleclick","rightclick"].contains(action), var result = reply as? [String:Any] {
            let verified = result["verified"] as? Bool == true
            result["verified"] = verified
            result["outcome"] = verified ? "verified" : "dispatched"
            return result
        }
        return reply
    } catch let error as DriverError {
        if error.code == "E_WRITE_UNCERTAIN" { rememberInput(pid,run:run) }
        throw error
    }
}

private func performWrite(_ args: [String:Any], target: ResolvedTarget, action: String, kbPolicy: String) throws -> Any {
    let pid = target.pid
    switch action {
    case "plain_text":
        guard FocusPolicy.shared.level != .none else { throw DriverError("不允许修改格式。",code:"E_FOCUS_REQUIRED") }
        return try makeBlankDocumentPlain(pid)
    case "drag":
        return try dragInsideWindow(args,pid:pid)
    case "fill_empty":
        guard args["frame_window"] != nil, let name = args["name"] as? String, !name.isEmpty,
              let text = args["text"] as? String, !text.isEmpty,
              let x = args["x"] as? Double, let y = args["y"] as? Double else {
            throw DriverError("缺少字段定位信息", code: "E_REOBSERVE")
        }
        var hit: AXUIElement?
        var owner: pid_t = 0
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(x), Float(y), &hit) == .success,
              let field = hit, AXUIElementGetPid(field, &owner) == .success, owner == pid,
              ["AXTextField", "AXTextArea", "AXSearchField"].contains(axString(field, "AXRole") ?? ""),
              axString(field, "AXSubrole") != "AXSecureTextField",
              groundedLabel(field, editable: true) == name,
              let existing = axString(field, "AXValue") else {
            throw DriverError("字段无法唯一核实，请重新观察", code: "E_REOBSERVE")
        }
        guard existing.isEmpty || existing == text else {
            throw DriverError("目标字段已有不同内容，未覆盖。", code:"E_FIELD_NOT_EMPTY")
        }
        try checkFrameWindow(args, pid: pid)
        try DesktopControl.shared.check()
        if existing.isEmpty {
            guard axString(field, "AXValue") == "" else { throw DriverError("内容已变化", code: "E_REOBSERVE") }
            guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success else {
                throw DriverError("无法确认字段写入", code: "E_WRITE_UNCERTAIN")
            }
        }
        try awaitField(field,expected:text,pid:pid,run:args["run_id"] as? String ?? "")
        return ["action": action, "pid": Int(pid), "verified": true]

    case "focus", "activate":
        try DesktopControl.shared.check()
        try verifyPage(args,pid:pid)
        let app = target.app ?? NSRunningApplication(processIdentifier: pid)
        if let tabTitle = args["existing_tab"] as? String {
            guard isChromeOrEdge(app, fallbackName: target.name) else { throw targetMismatch() }
            let match = try findExactBrowserTab(pid: pid, app: app, title: tabTitle)
            try DesktopControl.shared.check()
            _ = AXUIElementSetAttributeValue(match.window, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(match.window, kAXRaiseAction as CFString)
            let err = AXUIElementPerformAction(match.tab, kAXPressAction as CFString)
            if let app {
                try focusApp(app, restoreSingle: false)
            }
            guard isFrontmost(pid) else {
                throw DriverError("目标应用尚未进入前台。", code: "E_REOBSERVE")
            }
            if err != .success {
                throw DriverError("标签切换未确认，请回读当前标签。", code: "E_REOBSERVE")
            }
            return ["action": "focus", "pid": Int(pid), "app": target.name, "frontmost": true, "tab": match.title]
        }
        if let app {
            // Only the scoped observation carries the target PID and revision.
            // An initial focus must not try to restore using the previous app's identity.
            if args["restore_window"] as? Bool == true {
                if try newDocumentIfAvailable(app, args: args) {
                    return ["action": action, "pid": Int(pid), "new_document_requested": true] as [String: Any]
                }
                try restoreWindow(app, args: args)
            } else {
                try focusApp(app,restoreSingle:args["frame_window"] == nil)
            }
        }
        guard isFrontmost(pid) else {
            throw DriverError("目标应用尚未进入前台。", code: "E_REOBSERVE")
        }
        warmBrowserAX(target.app)
        return ["action": "focus", "pid": Int(pid), "app": target.name, "frontmost": true]

    case "key", "hotkey":
        guard let chord = args["key"] as? String else { throw DriverError("key 动作要给 key，例如 cmd+s。") }
        if kbPolicy == "activate" || (isFrontmost(pid) && FocusPolicy.shared.level != .none) {
            if kbPolicy == "activate" && !isFrontmost(pid) {
                throw DriverError("""
                keyboard_policy=activate 需要先激活目标前台；按工作区隔离口径，驱动不主动 activate/抢前台。\
                目标 pid=\(pid)（\(target.name)）当前非前台（前台 \(frontAppName())）。先用显式 focus 动作切到目标，\
                或用默认 direct 定向投递。
                """, code: "activate_rejected_isolation")
            }
            try pressChord(chord) {
                guard isFrontmost(pid) else { throw DriverError("按键前焦点变化。",code:"E_REOBSERVE") }
            }
            return ["action": "key", "key": chord, "via": "hid", "pid": Int(pid)]
        }
        try pressChordToPid(chord, pid: pid)
        return ["action": "key", "key": chord, "via": "pid", "pid": Int(pid)]

    case "navigate", "type_return":
        guard args["window"] == nil, args["index"] == nil, args["name"] == nil else {
            throw DriverError("Chrome 导航仅针对当前前台窗口，不能指定其他控件或窗口。")
        }
        return try chromeNavigate(pid, text: args["text"] as? String ?? "", select: action == "navigate",
                                  awaitTitle: args["frame_revision"] == nil)
    case "switch_tab":
        let rawQ = ((args["text"] as? String) ?? (args["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawQ.isEmpty else { throw DriverError("switch_tab 要给 text 或 name（标签页标题关键词）。") }
        let app = target.app ?? NSRunningApplication(processIdentifier: pid)
        var targetWin: AXUIElement?
        var matched: AXUIElement?
        var matchedTitle = ""
        if isChromeOrEdge(app, fallbackName: target.name) {
            let tabs = browserTabControls(pid: pid, app: app)
            if tabs.count > 128 {
                throw DriverError("标签数量超过限制。", code: "E_TAB_SCAN")
            }
            let exact = tabs.filter { $0.title.caseInsensitiveCompare(rawQ) == .orderedSame }
            if exact.count > 1 {
                throw DriverError("多个同名标签页，需要确认。", code: "E_AMBIGUOUS_WINDOW")
            }
            if let hit = exact.first {
                targetWin = hit.window
                matched = hit.tab
                matchedTitle = hit.title
            } else {
                let lowerQ = rawQ.lowercased()
                let partial = tabs.filter { $0.title.lowercased().contains(lowerQ) }
                if partial.count > 1 {
                    throw DriverError("多个匹配标签页，请提供更精确的标题。", code: "E_AMBIGUOUS_WINDOW")
                }
                if let hit = partial.first {
                    targetWin = hit.window
                    matched = hit.tab
                    matchedTitle = hit.title
                }
            }
        } else {
            let appEl = axApp(pid)
            guard let win = axWindows(appEl).first else {
                throw DriverError("\(target.name) 没有可读窗口。")
            }
            var queue: [AXUIElement] = [win]
            var head = 0
            var visited = 0
            let lowerQ = rawQ.lowercased()
            while head < queue.count && visited < 400 {
                let el = queue[head]
                head += 1
                visited += 1
                let role = axString(el, kAXRoleAttribute as String) ?? ""
                if role == "AXRadioButton" || role == "AXTab" || role == "AXButton" {
                    let title = (axString(el, kAXTitleAttribute as String)
                        ?? axString(el, kAXDescriptionAttribute as String)
                        ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !title.isEmpty && title.lowercased().contains(lowerQ) {
                        targetWin = win
                        matched = el
                        matchedTitle = title
                        break
                    }
                }
                if let children = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement] {
                    for c in children.prefix(40) {
                        if queue.count >= 500 { break }
                        queue.append(c)
                    }
                }
            }
        }
        guard let tabEl = matched else {
            throw DriverError("未找到标题包含「\(rawQ)」的标签页。", code: "E_TAB_NOT_FOUND")
        }
        try DesktopControl.shared.check()
        if let targetWin {
            _ = AXUIElementSetAttributeValue(targetWin, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(targetWin, kAXRaiseAction as CFString)
        }
        if !isFrontmost(pid), FocusPolicy.shared.level != .none, let app {
            try focusApp(app)
        }
        try DesktopControl.shared.check()
        if args["window"] == nil {
            try checkFrameWindow(args,pid:pid)
        }
        let err = AXUIElementPerformAction(tabEl, kAXPressAction as CFString)
        if err != .success {
            guard err == .actionUnsupported, let p = center(tabEl), isFrontmost(pid),
                  FocusPolicy.shared.canMoveCursor, topmostOwnerPid(at:p) == pid else {
                throw DriverError("标签切换未确认，请回读当前标签，勿补点。",code:"E_REOBSERVE")
            }
            try gateMainDisplay(pid,p)
            try clickAt(p, button: "left")
        }
        return ["action": "switch_tab", "tab": matchedTitle, "pid": Int(pid)]
    case "page_scan":
        return try chromePageScan(pid, args: args)

    case "type", "text":
        guard let text = args["text"] as? String, !text.isEmpty else { throw DriverError("type 要给 text。") }
        let hasEl = args["index"] != nil || args["name"] != nil
        var element: AXUIElement?
        var token: String?
        if hasEl {
            let (el, tk) = try resolveElement(args, pid: pid)
            element = el
            token = tk
        }
        if kbPolicy == "activate" && !isFrontmost(pid) {
            throw DriverError("输入目标已离开前台，请重新聚焦后观察。",code:"E_REOBSERVE")
        }
        let append = args["append"] as? Bool == true
        let bundle = NSRunningApplication(processIdentifier:pid)?.bundleIdentifier
        let notes = bundle == "com.apple.Notes"
        if append {
            guard isFrontmost(pid), notes || bundle == "com.apple.TextEdit" else {
                throw DriverError("追加仅支持前台文稿编辑器。",code:"E_REOBSERVE")
            }
            if element == nil { element = try uniqueDocumentBody(pid) }
            guard let body = element, axString(body,"AXRole") == "AXTextArea" else {
                throw DriverError("追加需要可验证正文。",code:"E_REOBSERVE")
            }
        }
        if let el = element {
            try DesktopControl.shared.check()
            if focusedInput(pid).map({CFEqual($0,el)}) != true {
                AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                try awaitInputFocus(el,pid:pid,args:args)
            }
        }
        guard let input = focusedInput(pid) else {
            throw DriverError("无法定位输入焦点，未输入。请重新观察并定位输入框。", code: "E_REOBSERVE")
        }
        if let el = element, !CFEqual(input, el) {
            throw DriverError("目标控件未获得焦点，未输入。", code: "E_REOBSERVE")
        }
        guard axString(input,"AXSubrole") != "AXSecureTextField" else {
            throw DriverError("受保护的输入框，未输入。",code:"E_FIELD_PROTECTED")
        }
        if let bundle, chromiumAXApps.contains(bundle),
           ["AXWebArea","AXWindow","AXApplication","AXButton","AXStaticText"].contains(axString(input,"AXRole") ?? "") {
            throw DriverError("网页焦点不在输入框，未派发按键，请重新定位字段。",code:"E_REOBSERVE")
        }
        if notes && !["AXTextField","AXTextArea","AXSearchField","AXComboBox"].contains(axString(input,"AXRole") ?? "") {
            throw DriverError("备忘录焦点不在编辑区，未输入。请先定位正文，追加请用 append=true。",code:"E_REOBSERVE")
        }
        let before = try append ? prepareAppend(input,pid:pid) : readElementValue(input)
        if args["require_empty"] as? Bool == true {
            guard before == "", ["AXTextField","AXTextArea","AXComboBox"].contains(axString(input,"AXRole") ?? ""),
                  axString(input,"AXSubrole") != "AXSecureTextField", chromeAddressField(pid) == nil else {
                throw DriverError("无法确认空白输入框，未输入。", code: "E_FIELD_NOT_EMPTY")
            }
        }
        let hid = isFrontmost(pid)
        guard hid || (args["keyboard_policy"] as? String == "direct" && args["frame_window"] == nil) else {
            throw DriverError("目标不在前台或焦点不明，未输入。", code: "E_REOBSERVE")
        }
        try DesktopControl.shared.check()
        let run = args["run_id"] as? String ?? ""
        if args["replace"] as? Bool == true {
            guard hid, let before, axString(input,"AXRole") == "AXTextField", inSheet(input),
                  focusedInput(pid).map({ CFEqual($0,input) }) == true,
                  readElementValue(input) == before, isFrontmost(pid) else {
                throw DriverError("仅允许替换前台面板中的普通文本框。",code:"E_REOBSERVE")
            }
            if before != text {
                try DesktopControl.shared.check()
                let result = AXUIElementSetAttributeValue(input,kAXValueAttribute as CFString,text as CFString)
                guard result == .success || result == .cannotComplete else {
                    throw DriverError("面板不支持完整设值，未追加输入。",code:"E_FIELD_PROTECTED")
                }
            }
            try awaitField(input,expected:text,pid:pid,run:run,focused:true)
            return ["action":"type","pid":Int(pid),"via":"ax_replace","verified":true] as [String:Any]
        }
        if hid, (notes || append),
           axString(input,"AXRole") == "AXTextArea" {
            guard let (original, insertion) = editorTarget(input), original == before || (before == nil && original.isEmpty) else {
                throw DriverError("无法核实备忘录正文或选区，未粘贴。",code:"E_REOBSERVE")
            }
            let expected = insertion.expected(text)
            guard !append || expected == original + text else {
                throw DriverError("文末选区变化，未追加。",code:"E_REOBSERVE")
            }
            if original != expected {
                try pasteNote(text,field:input,original:original,expected:expected,pid:pid,run:run)
            }
            return ["action":"type","pid":Int(pid),"via":notes ? "notes_paste" : "document_paste","verified":true] as [String:Any]
        }
        if hid, target.app?.bundleIdentifier == "com.apple.TextEdit",
           axString(input,"AXRole") == "AXTextArea", text.utf16.count > 64 {
            guard let before else {
                throw DriverError("文稿内容不可读，未发送长文。",code:"E_REOBSERVE")
            }
            let route = try writeDocument(text,input:input,pid:pid,original:before,run:args["run_id"] as? String ?? "")
            return ["action":"type","pid":Int(pid),"via":route,"typed":text.count,"verified":true] as [String:Any]
        }
        let selection = before.flatMap { selectedInsertion(input,original:$0) }
        if hid, text.hasPrefix("/"), let before, !before.isEmpty,
           axString(input,"AXRole") == "AXTextField", inSheet(input),
           selection?.expected(text) != text {
            throw DriverError("面板已有内容，未追加路径。确认允许覆盖后使用 replace=true。",code:"E_FIELD_NOT_EMPTY")
        }
        let sheetWrite = try hid && insertInSheet(input,text:text,pid:pid)
        // AX already dispatched on success. Never replay through HID on a late readback.
        if !sheetWrite && hid {
            try typeText(text) {
                guard isFrontmost(pid) else {
                    throw DriverError("E_WRITE_UNCERTAIN 输入期间前台切换，请只读核对。", code: "E_WRITE_UNCERTAIN")
                }
                if focusedInput(pid).map({ CFEqual($0, input) }) != true {
                    throw DriverError("E_WRITE_UNCERTAIN 输入期间焦点切换，请只读核对。", code: "E_WRITE_UNCERTAIN")
                }
            }
        } else if !sheetWrite { try typeIntoPid(text, pid: pid) }
        if sheetWrite, let expected = selection?.expected(text) {
            try awaitField(input,expected:expected,pid:pid,run:run,focused:true)
            return ["action":"type","pid":Int(pid),"via":"ax_selected_text","verified":true,"typed":text.count] as [String:Any]
        }
        let route = sheetWrite ? "ax_selected_text" : (hid ? "hid" : "pid")
        let deadline = ProcessInfo.processInfo.systemUptime + (sheetWrite || text.utf16.count > 160 ? 0.6 : 0.35)
        var after = readElementValue(input)
        while !confirmedInsertion(before, after, text) && ProcessInfo.processInfo.systemUptime < deadline {
            try DesktopControl.shared.check()
            usleep(20_000)
            after = readElementValue(input)
        }
        guard confirmedInsertion(before, after, text) else {
            if let expected = pendingInsertion(before,selection:selection,text:text) {
                rememberInput(pid,run:args["run_id"] as? String ?? "",field:input,expected:expected)
            }
            throw DriverError("AX_PENDING 输入已下发，无法核实内容。请只读核对，禁止重输、删除、撤销或提交。", code: "E_WRITE_UNCERTAIN")
        }
        let added = text.count
        var out: [String: Any] = [
            "action": "type", "pid": Int(pid), "typed": added,
            "via": route, "verified": true, "value_after": clip(after ?? "", 200),
        ]
        if let token { out["target"] = token }
        return out

    case "set_value", "setvalue":
        guard let text = args["text"] as? String else { throw DriverError("set_value 要给 text。") }
        let (el, token) = try resolveElement(args, pid: pid)
        lastActedElementBounds = axFrame(el)
        try DesktopControl.shared.check()
        let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFString)
        guard err == .success || err == .cannotComplete else {
            throw DriverError("设值失败（AXError \(err.rawValue)）。这个控件可能只读，改用 type。")
        }
        try awaitField(el,expected:text,pid:pid,run:args["run_id"] as? String ?? "")
        return ["action": "set_value", "verified": true, "target": token, "pid": Int(pid), "value": clip(text)]

    case "scroll":
        // 主屏硬闸门：目标窗口在主屏上就不许滚。
        if let win = axWindows(axApp(pid)).first,
           let p = axPoint(win, kAXPositionAttribute as String),
           let s = axSize(win, kAXSizeAttribute as String) {
            try gateMainDisplay(pid, CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2))
        }
        // 目标非前台且策略允许时自动切到前台再滚轮。
        if !isFrontmost(pid), FocusPolicy.shared.level != .none,
           let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
            try focusApp(app)
        }
        let dy = args["dy"] as? Int ?? -300
        let dx = args["dx"] as? Int ?? 0
        try DesktopControl.shared.check()
        if let sx = asDouble(args["x"]), let sy = asDouble(args["y"]) {
            moveMouse(to: CGPoint(x: sx, y: sy))
            usleep(25_000)
        }
        try DesktopControl.shared.check()
        try checkFrameWindow(args, pid: pid)
        guard isFrontmost(pid) else {
            throw DriverError("滚动目标已失去焦点，请重新观察。", code: "E_REOBSERVE")
        }
        scroll(dy: dy, dx: dx)
        return ["action": "scroll", "dy": dy, "dx": dx, "pid": Int(pid)]

    case "hover", "move":
        guard let x = asDouble(args["x"]), let y = asDouble(args["y"]) else {
            throw DriverError("hover 要给 x/y（屏幕坐标）。")
        }
        let point = CGPoint(x: x, y: y)
        try gateMainDisplay(pid, point)
        if !isFrontmost(pid), FocusPolicy.shared.level != .none,
           let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
            try focusApp(app)
        }
        try DesktopControl.shared.check()
        moveMouse(to: point)
        return ["action": "hover", "at": [x, y], "pid": Int(pid)]

    case "click", "doubleclick", "rightclick", "click_at":
        if action == "click_at" || (args["x"] != nil && args["y"] != nil && args["index"] == nil && args["name"] == nil) {
            guard let x = asDouble(args["x"]), let y = asDouble(args["y"]) else {
                throw DriverError("click_at 要给 x/y（屏幕坐标）。")
            }
            let point = CGPoint(x: x, y: y)
            try gateMainDisplay(pid, point)
            try guardReplacementPoint(point,pid:pid)
            let via = (args["via"] as? String ?? "auto").lowercased()
            if action == "doubleclick" && via != "cursor" {
                throw DriverError("坐标双击需要 via=cursor，请核对落点。",code:"E_FOCUS_REQUIRED")
            }
            if via == "cursor" {
                if !isFrontmost(pid), FocusPolicy.shared.level != .none,
                   let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
                    try focusApp(app)
                }
                if args["expected_button"] != nil {
                    guard let window = args["frame_window"] as? Int, window > 0, isFrontmost(pid) else {
                        throw DriverError("CU_FRAME_BOUNDS 缺少前台窗口绑定，未点击。", code:"E_REOBSERVE")
                    }
                    do {
                        guard try pointOwner(at: point, expectedWindow: window) == pid else {
                            throw PointOwnerError.owner
                        }
                    } catch let failure as PointOwnerError {
                        throw DriverError("\(failure.rawValue) 落点无法绑定到目标窗口，未点击。", code:"E_REOBSERVE")
                    }
                } else if !isFrontmost(pid) || topmostOwnerPid(at:point) != pid {
                    throw DriverError("落点不在目标前台窗口，未点击。", code:"E_REOBSERVE")
                }
                if let expected = args["expected_button"] as? String {
                    var hit: AXUIElement?
                    var owner: pid_t = 0
                    guard !expected.isEmpty,
                          AXUIElementCopyElementAtPosition(axApp(pid),Float(x),Float(y),&hit) == .success,
                          let leaf = hit, AXUIElementGetPid(leaf,&owner) == .success, owner == pid else {
                        throw DriverError("CU_BUTTON_HIT 落点身份无法复核，未点击。",code:"E_REOBSERVE")
                    }
                    // Chromium may return the text leaf rather than its button.
                    var button = leaf
                    if axString(leaf,"AXRole") == "AXStaticText",
                       let parent = axCopy(leaf,"AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() {
                        button = parent as! AXUIElement
                    }
                    guard AXUIElementGetPid(button,&owner) == .success, owner == pid,
                          axString(button,"AXRole") == "AXButton",
                          groundedLabel(button,editable:false) == expected else {
                        throw DriverError("CU_BUTTON_IDENTITY 按钮身份已变化，未点击。",code:"E_REOBSERVE")
                    }
                    try checkFrameWindow(args,pid:pid)
                    try DesktopControl.shared.check()
                }
                if action == "doubleclick" {
                    try doubleClickAt(point,pid:pid,args:args)
                } else {
                    try clickAt(point, button: action == "rightclick" ? "right" : "left")
                }
                return ["action": action, "at": [x, y], "via": "cursor", "pid": Int(pid)]
            }
            // via=ax / auto：只走 AX 坐标命中，不碰真实光标；命不中如实报错。
            if action != "rightclick", try axPressAt(point, pid: pid) {
                ActionRipple.shared.pulse(at: point, button: "ax")
                return ["action": action, "at": [x, y], "via": "ax", "pid": Int(pid)]
            }
            throw DriverError("这个坐标上没能按下去：目标应用没暴露无障碍元素（Electron 关着无障碍时常见），或者这位置本来就没有可点的元素。改用 via=cursor 会挪光标真点。",
                              code: "ax_press_failed")
        }
        let (el, token) = try resolveElement(args, pid: pid)
        lastActedElementBounds = axFrame(el)
        try guardReplacement(el,pid:pid)
        if action == "click" {
            // A requested physical click must not fire AXPress first. A web
            // control may acknowledge AXPress without activating the DOM.
            if (args["via"] as? String)?.lowercased() == "cursor" {
                guard let p = center(el), isFrontmost(pid), FocusPolicy.shared.canMoveCursor,
                      topmostOwnerPid(at:p) == pid else {
                    throw DriverError("元素中心不可安全点击，请重新观察。", code:"E_REOBSERVE")
                }
                try gateMainDisplay(pid,p)
                try guardReplacementPoint(p,pid:pid)
                try clickAt(p,button:"left")
                return ["action":"click","target":token,"via":"cursor","pid":Int(pid),"verified":false]
            }
            if ["AXTextField","AXTextArea","AXSearchField"].contains(axString(el,"AXRole") ?? ""),
               isFrontmost(pid), AXUIElementSetAttributeValue(el,kAXFocusedAttribute as CFString,kCFBooleanTrue) == .success {
                // Chromium can acknowledge focus before the AX tree catches up.
                try awaitInputFocus(el,pid:pid,args:args)
                return ["action":"click","target":token,"via":"ax_focus","pid":Int(pid),"verified":true,"note":"已确认输入框获得焦点。"]
            }
            if ((args["via"] as? String)?.lowercased() ?? "auto") == "auto",
               snapshotFor(pid)?.elements.contains(where:{ $0.inWebArea && CFEqual($0.element,el) }) == true,
               let p = verifiedWebPoint(el,pid:pid) {
                try gateMainDisplay(pid,p)
                try guardReplacementPoint(p,pid:pid)
                try checkFrameWindow(args,pid:pid)
                guard isFrontmost(pid), center(el) == p, !InputGate.shared.isPaused else {
                    throw DriverError("网页目标已变化，未点击。",code:"E_REOBSERVE")
                }
                try clickAt(p,button:"left")
                if ["AXTextField","AXTextArea","AXSearchField"].contains(axString(el,"AXRole") ?? "") {
                    try awaitInputFocus(el,pid:pid,args:args)
                    return ["action":"click","target":token,"via":"web_cursor","pid":Int(pid),"verified":true] as [String:Any]
                }
                return ["action":"click","target":token,"via":"web_cursor","pid":Int(pid),"verified":false] as [String:Any]
            }
            // 先试语义动作 AXPress：不抢焦点、不依赖坐标，Electron / 原生控件都吃。
            try DesktopControl.shared.check()
            let toggle = ["AXCheckBox","AXSwitch"].contains(axString(el,"AXRole") ?? "")
            let before = toggle ? axString(el,"AXValue") : nil
            try DesktopControl.shared.check()
            let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if err == .success {
                if let rect = lastActedElementBounds { ActionRipple.shared.highlight(rect: rect) }
                if toggle, toggleChanged(before,axString(el,"AXValue")) {
                    return ["action":"click","target":token,"via":"axpress","pid":Int(pid),"verified":true,
                            "note":"已回读确认开关状态改变。"] as [String:Any]
                }
                return ["action": "click", "target": token, "via": "axpress", "pid": Int(pid), "verified":false, "note":"仅确认 AXPress 已派发，请回读结果，勿自动补点。"]
            }
            if err == .cannotComplete {
                throw DriverError("AXPress 回应超时，可能已执行。请只读核对。",code:"E_WRITE_UNCERTAIN")
            }
            if let p = center(el) {
                try gateMainDisplay(pid, p)
                guard isFrontmost(pid) else {
                    throw DriverError("""
                    控件坐标点击要移动真实光标；目标 pid=\(pid)（\(target.name)）不是当前前台（前台 \(frontAppName())）。\
                    驱动不主动抬窗/抢前台：先单独发 focus，或改用 AXPress 可命中的元素。
                    """, code: "target_not_frontmost")
                }
                let owner = topmostOwnerPid(at: p)
                guard owner == pid else {
                    throw DriverError("控件坐标 \(Int(p.x)),\(Int(p.y)) 处最上层窗口 owner=pid \(owner ?? -1)，不是目标 pid=\(pid)；未点击。",
                                      code: "target_not_frontmost")
                }
                try clickAt(p, button: "left")
                return ["action": "click", "target": token, "via": "mouse", "at": [p.x, p.y],
                        "note": "控件不支持 AXPress，改用坐标点击（短暂抢了焦点）", "pid": Int(pid)]
            }
            throw DriverError("控件既不能 AXPress 也没有坐标（AXError \(err.rawValue)）。")
        }
        guard let p = center(el) else { throw DriverError("控件没有坐标。") }
        try gateMainDisplay(pid, p)
        guard isFrontmost(pid) else {
            throw DriverError("""
            控件坐标点击要移动真实光标；目标 pid=\(pid)（\(target.name)）不是当前前台（前台 \(frontAppName())）。\
            驱动不主动抬窗/抢前台：先单独发 focus，或改用 AXPress 可命中的元素。
            """, code: "target_not_frontmost")
        }
        let owner = topmostOwnerPid(at: p)
        guard owner == pid else {
            throw DriverError("控件坐标 \(Int(p.x)),\(Int(p.y)) 处最上层窗口 owner=pid \(owner ?? -1)，不是目标 pid=\(pid)；未点击。",
                              code: "target_not_frontmost")
        }
        if action == "doubleclick" {
            try doubleClickAt(p,pid:pid,args:args)
        } else {
            try clickAt(p, button: "right")
        }
        return ["action": action, "target": token, "at": [p.x, p.y], "pid": Int(pid)]

    default:
        throw DriverError("不认识的 action \(action)。可用：click / doubleclick / rightclick / click_at / drag / type / key / set_value / scroll / focus")
    }
}

func opScreenshot(_ args: [String: Any]) throws -> Any {
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    try beginDesktopAction(args, pid: pid, app: target.name, action: "正在获取窗口画面")
    var windowNumber = 0
    var geometry: [String: Any] = [:]
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] {
        // 同一个 pid 常挂着几十个 1920×30 的壳窗口，按面积排，别把壳当成主窗口截
        let mine = list.filter { w in
            guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid else { return false }
            guard let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return false }
            return (b["Width"] ?? 0) > 200 && (b["Height"] ?? 0) > 200
        }.sorted { a, b in
            let ab = a[kCGWindowBounds as String] as? [String: CGFloat] ?? [:]
            let bb = b[kCGWindowBounds as String] as? [String: CGFloat] ?? [:]
            return (ab["Width"] ?? 0) * (ab["Height"] ?? 0) > (bb["Width"] ?? 0) * (bb["Height"] ?? 0)
        }
        let want = args["window"] as? Int ?? 0
        if mine.indices.contains(want), let n = mine[want][kCGWindowNumber as String] as? Int {
            windowNumber = n
            if let b = mine[want][kCGWindowBounds as String] as? [String: CGFloat],
               let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"] {
                geometry = ["origin_x":x, "origin_y":y, "logical_w":w, "logical_h":h]
            }
        }
    }
    guard let wid = CGWindowID(exactly: windowNumber), wid != 0 else {
        throw DriverError("找不到目标窗口。请用 get_app 检查目标窗口。", code: "target_window_not_found")
    }
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("laji-cu", isDirectory: true)
    let out = (args["output_path"] as? String).map { URL(fileURLWithPath: $0) }
        ?? dir.appendingPathComponent("shot-\(UUID().uuidString)-\(wid).png")
    try FileManager.default.createDirectory(at: out.deletingLastPathComponent(),
                                            withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    try DesktopControl.shared.check()
    if Indicator.started { Indicator.shared.bindGlow(pid: pid, window: wid) }
    Preview.shared.attach(pid: pid, name: target.name, window: wid)
    if let image = Preview.shared.recentFrame(pid: pid, window: wid) {
        let scaled = downscaleCGImage(image, maxEdge: 1440) ?? image
        if let png = NSBitmapImageRep(cgImage: scaled).representation(using: .png, properties: [:]) {
            try png.write(to: out, options: .atomic)
            return geometry.merging(["path": out.path, "bytes": png.count, "window": wid, "pid": Int(pid),
                    "app": target.name, "capture": "stream", "width": scaled.width, "height": scaled.height]) { _, new in new }
        }
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-o", "-l", String(wid), out.path]
    try DesktopControl.shared.check()
    try proc.run()
    proc.waitUntilExit()
    guard FileManager.default.fileExists(atPath: out.path) else {
        throw DriverError("截图失败。屏幕录制权限没开时 screencapture 会静默失败：系统设置 → 隐私与安全性 → 屏幕录制。")
    }
    let attrs = try? FileManager.default.attributesOfItem(atPath: out.path)
    let bytes = (attrs?[.size] as? Int) ?? 0
    if let source = CGImageSourceCreateWithURL(out as CFURL, nil),
       let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any] {
        geometry["width"] = props[kCGImagePropertyPixelWidth as String]
        geometry["height"] = props[kCGImagePropertyPixelHeight as String]
    }
    return geometry.merging(["path": out.path, "bytes": bytes, "window": windowNumber,
            "pid": Int(pid), "app": target.name]) { _, new in new }
}

private func downscaleCGImage(_ image: CGImage, maxEdge: Int) -> CGImage? {
    let w = image.width
    let h = image.height
    let longest = max(w, h)
    guard longest > maxEdge, maxEdge > 0 else { return image }
    let scale = Double(maxEdge) / Double(longest)
    let nw = max(1, Int((Double(w) * scale).rounded()))
    let nh = max(1, Int((Double(h) * scale).rounded()))
    guard let ctx = CGContext(
        data: nil,
        width: nw,
        height: nh,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage()
}

// WindowServer returns front-to-back order. A small modal above a large
// main window must win. Use the identical selection rule before injecting.
private func compositeSameAppOverlays(
    base: CGImage,
    pid: pid_t,
    mainWid: Int,
    mainRect: CGRect
) -> CGImage {
    guard mainRect.width > 1, mainRect.height > 1 else { return base }
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                          kCGNullWindowID) as? [[String: Any]] ?? []
    var overlays: [(wid: Int, rect: CGRect)] = []
    for w in list {
        let num = (w[kCGWindowNumber as String] as? Int) ?? 0
        if num == mainWid { break } // Only windows strictly in front of mainWid
        guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid else { continue }
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        guard layer >= 0 && layer <= 101 else { continue }
        let alpha = (w[kCGWindowAlpha as String] as? Double) ?? 1.0
        guard alpha > 0.01 else { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
        let rect = CGRect(
            x: b["X"] ?? 0,
            y: b["Y"] ?? 0,
            width: b["Width"] ?? 0,
            height: b["Height"] ?? 0
        )
        guard rect.width >= 60, rect.height >= 40, rect.intersects(mainRect) else { continue }
        overlays.append((wid: num, rect: rect))
        if overlays.count >= 3 { break }
    }
    if overlays.isEmpty { return base }

    let width = base.width
    let height = base.height
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return base }
    ctx.draw(base, in: CGRect(x: 0, y: 0, width: width, height: height))

    let scaleX = CGFloat(width) / mainRect.width
    let scaleY = CGFloat(height) / mainRect.height
    for ov in overlays.reversed() {
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("laji-cu-ov-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        proc.arguments = ["-x", "-o", "-t", "png", "-l", String(ov.wid), tmp.path]
        guard (try? proc.run()) != nil else { continue }
        proc.waitUntilExit()
        guard let data = try? Data(contentsOf: tmp),
              let nsImg = NSImage(data: data),
              let ovImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else { continue }
        let dx = (ov.rect.origin.x - mainRect.origin.x) * scaleX
        let dyTop = (ov.rect.origin.y - mainRect.origin.y) * scaleY
        let dw = ov.rect.width * scaleX
        let dh = ov.rect.height * scaleY
        let dy = CGFloat(height) - dyTop - dh
        ctx.draw(ovImg, in: CGRect(x: dx, y: dy, width: dw, height: dh))
    }
    return ctx.makeImage() ?? base
}

// Some applications show a floating sign-in panel as their only window.
// Require an exact match to the focused AX window; never select a tooltip
// or an unrelated overlay just because its owner is the same process.
func focusedPanelMatches(_ bounds: CGRect, focused: CGRect) -> Bool {
    bounds.width >= 80 && bounds.height >= 48 &&
        abs(bounds.minX - focused.minX) < 1 && abs(bounds.minY - focused.minY) < 1 &&
        abs(bounds.width - focused.width) < 1 && abs(bounds.height - focused.height) < 1
}

private func frameWindows(_ pid: pid_t) -> [[String: Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                         kCGNullWindowID) as? [[String: Any]] ?? []
    let owned = list.filter { w in
        guard w[kCGWindowOwnerPID as String] as? pid_t == pid,
              let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return false }
        return (b["Width"] ?? 0) >= 80 && (b["Height"] ?? 0) >= 48
    }
    let normal = owned.filter { ($0[kCGWindowLayer as String] as? Int ?? 0) == 0 }
    guard normal.isEmpty, !owned.isEmpty, isFrontmost(pid), AXIsProcessTrusted(),
          let raw = axCopy(axApp(pid), kAXFocusedWindowAttribute as String),
          CFGetTypeID(raw) == AXUIElementGetTypeID(),
          let focused = axFrame(raw as! AXUIElement) else { return normal }
    let panels = owned.filter { w in
        guard let b = w[kCGWindowBounds as String] as? [String: CGFloat],
              let x = b["X"], let y = b["Y"], let width = b["Width"], let height = b["Height"]
            else { return false }
        return focusedPanelMatches(CGRect(x: x, y: y, width: width, height: height), focused: focused)
    }
    return panels.count == 1 ? panels : []
}

private func checkFrameWindow(_ args: [String: Any], pid: pid_t) throws {
    guard let expected = args["frame_window"] as? Int else { return }
    guard args["frame_pid"] as? Int == Int(pid), isFrontmost(pid),
          let front = frameWindows(pid).first,
          front[kCGWindowNumber as String] as? Int == expected,
          (args["expected_window_title"] == nil ||
           (front[kCGWindowName as String] as? String) == (args["expected_window_title"] as? String)),
          let b = front[kCGWindowBounds as String] as? [String: CGFloat],
          let bounds = args["frame_bounds"] as? [Double], bounds.count == 4,
          ["X","Y","Width","Height"].enumerated().allSatisfy({ i,key in
              guard let value = b[key] else { return false }
              return abs(Double(value) - bounds[i]) < 0.5
          }) else {
        throw DriverError("CU_FRAME_BOUNDS 前台窗口、进程或窗口边界变化，请重新观察。", code: "E_REOBSERVE")
    }
    try DesktopControl.shared.checkRevision(args)
}

// The planner receives only a current crop. Keep one low resolution sample
// in the serialized observation, scoped to a run, control epoch and window.
struct RegionGrid {
    static let width = 192, height = 128
    let pixels: [UInt8]

    // Chroma catches small saturated status indicators without treating a
    // narrow monochrome caret as a notification.
    private let chroma: [UInt8]
    init(pixels: [UInt8]) { self.pixels = pixels; chroma = [] }

    init?(_ image: CGImage) {
        let count = Self.width * Self.height
        var bytes = [UInt8](repeating:0,count:count*4)
        let drawn = bytes.withUnsafeMutableBytes { buffer -> Bool in
            guard let ctx = CGContext(data:buffer.baseAddress,width:Self.width,height:Self.height,
                  bitsPerComponent:8,bytesPerRow:Self.width*4,space:CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue) else { return false }
            ctx.interpolationQuality = .medium
            ctx.draw(image,in:CGRect(x:0,y:0,width:Self.width,height:Self.height))
            return true
        }
        guard drawn else { return nil }
        var gray = [UInt8](repeating:0,count:count)
        var color = gray
        for i in gray.indices {
            let r = bytes[i*4], g = bytes[i*4+1], b = bytes[i*4+2]
            gray[i] = UInt8((77*Int(r) + 150*Int(g) + 29*Int(b)) >> 8)
            color[i] = max(r,g,b) - min(r,g,b)
        }
        pixels = gray
        chroma = color
    }

    // Group nearby changes in a 24x16 tile mask. Prefer the component containing
    // the last target, not an unrelated moving banner elsewhere in the window.
    func delta(from old: RegionGrid, target: CGPoint?) -> (count:Int, box:CGRect?) {
        guard pixels.count == Self.width * Self.height, old.pixels.count == pixels.count,
              pixels != old.pixels || chroma != old.chroma else { return (0,nil) }
        var tiles = [Int](repeating:0,count:384)
        var strong = [Int](repeating:0,count:384)
        var extents = [CGRect](repeating:.null,count:384)
        var compact = [Bool](repeating:false,count:384)
        var columns = [UInt8](repeating:0,count:384)
        var count = 0
        let compareColor = chroma.count == pixels.count && old.chroma.count == pixels.count
        var peak = 0, colorMass = 0
        var colorBounds = CGRect.null
        for i in pixels.indices {
            let saturation = compareColor ? abs(Int(chroma[i]) - Int(old.chroma[i])) : 0
            if saturation >= 12 {
                peak = max(peak,saturation)
                colorMass += saturation
                colorBounds = colorBounds.union(CGRect(x:i % Self.width,y:i / Self.width,width:1,height:1))
            }
            let difference = max(saturation,abs(Int(pixels[i]) - Int(old.pixels[i])))
            guard difference > 14 else { continue }
            let tile = (i / (Self.width * 8)) * 24 + (i % Self.width) / 8
            count += 1
            tiles[tile] += 1
            let x = i % Self.width, y = i / Self.width
            extents[tile] = extents[tile].union(CGRect(x:x,y:y,width:1,height:1))
            columns[tile] |= 1 << (i % 8)
            if difference > 60 { strong[tile] += 1 }
            // A single downscaled character can leave one dark core and three
            // antialiased neighbours. Require a 2D footprint, not a blinking line.
            if difference > 20, i > Self.width, i % Self.width != 0, !compact[tile] {
                let left = abs(Int(pixels[i-1]) - Int(old.pixels[i-1]))
                let up = abs(Int(pixels[i-Self.width]) - Int(old.pixels[i-Self.width]))
                let corner = abs(Int(pixels[i-Self.width-1]) - Int(old.pixels[i-Self.width-1]))
                let total = difference + left + up + corner
                if min(left,up,corner) > 20, total >= 160,
                   max(difference,left,up,corner) > 60 {
                    compact[tile] = true
                    extents[tile] = extents[tile].union(CGRect(x:x-1,y:y-1,width:2,height:2))
                }
            }
        }
        let scale = CGAffineTransform(scaleX:1000.0/CGFloat(Self.width),y:1000.0/CGFloat(Self.height))
        let indicator = peak >= 22 && colorMass >= 54 && colorBounds.width <= 4 && colorBounds.height <= 4
            ? colorBounds.applying(scale) : nil
        guard count >= 4, count < pixels.count / 4 else { return (count,indicator) }
        // A 2x2 patch can straddle all four tile corners.
        for i in compact.indices where compact[i] { tiles[i] = max(tiles[i],2) }
        var best = 0
        var selected: CGRect?
        for i in tiles.indices where tiles[i] >= 2 {
            var stack = [i]
            var weight = 0, contrast = 0
            var hasPatch = false
            var hasWidth = false
            var box = CGRect.null
            while let k = stack.popLast() {
                guard tiles[k] >= 2 else { continue }
                weight += tiles[k]
                contrast += strong[k]
                hasPatch = hasPatch || compact[k]
                hasWidth = hasWidth || columns[k].nonzeroBitCount >= 2
                tiles[k] = 0
                let x = k%24, y = k/24
                box = box.union(extents[k])
                for row in max(0,y-1)...min(15,y+1) {
                    for col in max(0,x-1)...min(23,x+1) where tiles[row*24+col] >= 2 {
                        stack.append(row*24+col)
                    }
                }
            }
            guard hasPatch || ((hasWidth || box.width >= 2) && (weight >= 10 || contrast >= 4)) else { continue }
            guard box.width*box.height <= 150*64 else { continue }
            // A 2px caret straddling a sampling boundary can cover two
            // columns. Preserve compact glyphs and saturated status dots.
            if box.width <= 2 && box.height >= 4 && peak < 22 && weight <= 16 { continue }
            let normalized = box.applying(scale)
            let score = weight + ((target.map {normalized.contains($0)} ?? false) ? pixels.count : 0)
            if score > best { best = score; selected = normalized }
        }
        return (count,selected ?? indicator)
    }
}

func detailCrop(_ image: CGImage, box: CGRect) -> [String:Any]? {
    let sx = CGFloat(image.width)/1000, sy = CGFloat(image.height)/1000
    // Keep context padding out of localization and target ranking.
    let context = box.insetBy(dx:-80,dy:-90)
    let area = context.applying(CGAffineTransform(scaleX:sx,y:sy)).integral
        .intersection(CGRect(x:0,y:0,width:image.width,height:image.height))
    guard area.width >= 40, area.height >= 24, let cut = image.cropping(to:area),
          let detail = downscaleCGImage(cut,maxEdge:640),
          let data = NSBitmapImageRep(cgImage:detail).representation(using:.jpeg,
              properties:[.compressionFactor:NSNumber(value:0.86)]), data.count <= 128*1024 else { return nil }
    let bounds = [area.minX/sx,area.minY/sy,area.maxX/sx,area.maxY/sy].map {Int($0.rounded())}
    return ["box":bounds,"jpeg":data.base64EncodedString(),"bytes":data.count]
}

// The browser page scanner uses a global threshold. In a desktop session a
// small popover can invalidate a click even when the rest of the page is static.
func desktopFrameChanged(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    if pageChanged(a,b) { return true }
    guard a.count == 64 * 40, b.count == a.count else { return false }
    var tiles = [UInt8](repeating:0,count:80)
    var contrast = tiles
    for i in a.indices where abs(Int(a[i]) - Int(b[i])) > 24 {
        let tile = (i / 256) * 8 + (i % 64) / 8
        tiles[tile] += 1
        if abs(Int(a[i]) - Int(b[i])) > 60 { contrast[tile] += 1 }
        if tiles[tile] >= 10 || contrast[tile] >= 4 { return true }
    }
    return false
}

// The coarse sample preserves the existing whole-page threshold. The second
// scale also sees the top strip omitted by the browser page scanner.
struct SceneSample {
    let coarse: [UInt8]
    let fine: RegionGrid?

    init(_ image:CGImage) {
        coarse = pageSample(image)
        fine = RegionGrid(image)
    }

    init(coarse:[UInt8], fine:RegionGrid? = nil) {
        self.coarse = coarse
        self.fine = fine
    }

    func delta(from base:SceneSample, target:CGPoint? = nil) -> (count:Int, box:CGRect?) {
        guard let fine, let old = base.fine else { return (-1,nil) }
        return fine.delta(from:old,target:target)
    }
}

func desktopFrameChanged(_ a:SceneSample, _ b:SceneSample) -> Bool {
    desktopFrameChanged(a.coarse,b.coarse) || b.delta(from:a).box != nil
}

// Reuse only the exact immutable image after compositing. Never infer pixel
// equality from the downsampled grid, which can miss individual characters.
private final class StaticOverview {
    weak var image: CGImage?
    let edge: Int
    let jpeg: Data
    let size: (Int,Int)
    init(_ image: CGImage, _ edge: Int, _ jpeg: Data, _ size: (Int,Int)) {
        self.size = size
        self.image = image
        self.edge = edge
        self.jpeg = jpeg
    }
}
// A read-only source outlives observedFrame when a task switches applications.
// Retain AX handles and a process-local fingerprint, never document contents.
private struct SourceBinding {
    let token = UUID().uuidString
    let field: AXUIElement
    let window: AXUIElement
    let stamp: Int
    let document: String?
    let version: FileVersion?

    struct FileVersion: Equatable {
        let inode: UInt64
        let modified: Date
        let size: UInt64
    }

    static func versionOf(_ path: String?) throws -> FileVersion? {
        guard let path, !path.isEmpty else { return nil }
        let url = path.hasPrefix("/") ? URL(fileURLWithPath:path) : URL(string:path)
        guard let url, url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
              let attrs = try? FileManager.default.attributesOfItem(atPath:url.path),
              let id = attrs[.systemFileNumber] as? NSNumber,
              let date = attrs[.modificationDate] as? Date,
              let size = attrs[.size] as? NSNumber else { throw staleSource() }
        return FileVersion(inode:id.uint64Value,modified:date,size:size.uint64Value)
    }

    func validate() throws {
        guard let parent = axCopy(field,"AXWindow"), CFEqual(parent,window),
              axString(window,"AXDocument") == document,
              try Self.versionOf(document) == version,
              let text = axString(field,"AXValue"), text.hashValue == stamp else { throw staleSource() }
    }
}
private func staleSource() -> DriverError {
    DriverError("来源文稿已变化或无法复核。请重新加载并核对，未继续使用旧值。",code:"E_SOURCE_CHANGED")
}
private var sourceBindings: [String:SourceBinding] = [:]

private var observedFrame: (run: String, pid: pid_t, window: Int, revision: Int, sample: SceneSample, stream: UUID?, bounds: CGRect, title: String, overview: StaticOverview?, editorStamp: Int?)?

/// 极速抓取窗口帧：优先从 ScreenCaptureKit 流缓存拿，缩放到长边 ≤ max_edge 并编码为 JPEG base64，
/// 同时返回窗口在 macOS 逻辑坐标系的 origin/size，供流式视觉引擎做 0–1000 归一化坐标映射。
/// 只有未限定窗口的桌面请求允许回退到主屏。
func normalizedRegionTarget(_ raw:Any?) throws -> CGPoint? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let values = raw as? [NSNumber], values.count == 2,
          values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && (0...1000).contains($0.doubleValue) }) else {
        throw DriverError("region_target 需要整窗 0–1000 的 [x,y] 中心点，不能传四元框。",code:"E_REGION_TARGET")
    }
    return CGPoint(x:values[0].doubleValue,y:values[1].doubleValue)
}

func opFrame(_ args: [String: Any]) throws -> Any {
    let regionTarget = try normalizedRegionTarget(args["region_target"])
    // An explicit target must never silently broaden to the whole desktop.
    let target: ResolvedTarget?
    let scoped = parsePid(args) != nil || !((args["app"] as? String) ?? "").isEmpty || args["window"] != nil
    if scoped {
        target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    } else {
        target = try? resolveTarget(pidArg: nil, appQuery: nil, allowFrontmost: true)
    }

    let pid = target?.pid ?? 0
    let appName = target?.name ?? "Desktop"
    let probe = args["probe"] as? Bool == true
    if probe {
        try checkFrameWindow(args, pid: pid)
    } else {
        try beginDesktopAction(args, pid: pid, app: appName, action: "正在采集画面")
    }
    var windowNumber = 0
    var originX: Double = 0
    var originY: Double = 0
    var logicalW: Double = 0
    var logicalH: Double = 0
    var winTitle = ""
    let revision = DesktopControl.shared.revision
    if pid != 0 {
        let mine = frameWindows(pid)
        let want = args["window"] as? Int ?? 0
        if mine.indices.contains(want) {
            let w = mine[want]
            windowNumber = (w[kCGWindowNumber as String] as? Int) ?? 0
            winTitle = (w[kCGWindowName as String] as? String) ?? ""
            if let b = w[kCGWindowBounds as String] as? [String: CGFloat] {
                originX = Double(b["X"] ?? 0)
                originY = Double(b["Y"] ?? 0)
                logicalW = Double(b["Width"] ?? 0)
                logicalH = Double(b["Height"] ?? 0)
            }
        }
    }
    if let raw = testWindowRestriction {
        guard let scope = TestWindowScope(raw), pid == scope.pid, windowNumber == scope.window,
              winTitle == scope.title else { throw targetMismatch() }
    }
    try DesktopControl.shared.check()
    let run = args["run_id"] as? String ?? ""
    let previous = observedFrame.flatMap { item -> SceneSample? in
        guard item.run == run, item.pid == pid, item.window == windowNumber,
              item.revision == revision, windowNumber != 0 else { return nil }
        return item.sample
    }
    var cgImage: CGImage?
    var streamFrame: WindowFrameStream.Frame?
    var captureSource = "stream"
    var frameChanged = false
    var waitedMs = 0

    if let wid = CGWindowID(exactly: windowNumber), wid != 0, pid != 0 {
        if Indicator.started { Indicator.shared.bindGlow(pid: pid, window: wid) }
        Preview.shared.attach(pid: pid, name: appName, window: wid, captureRun: run.isEmpty ? "" : "run:" + run, revision: revision)
        let warmupMs = (args["observe_changes"] as? Int ?? 0) > 0 && !run.isEmpty ? 450 : 160
        let waitChange = (args["wait_change"] as? Bool) ?? false
        let timeoutMs = (args["timeout_ms"] as? Int) ?? 450
        let settleMs = (args["settle_ms"] as? Int) ?? 40
        let navigation = args["navigation"] as? Bool == true
        if waitChange,
           let waited = Preview.shared.waitForChangedFrame(
               pid: pid,
               window: wid,
               timeoutMs: previous == nil ? min(timeoutMs,warmupMs) : timeoutMs,
               settleMs: previous == nil ? 0 : settleMs, previous: previous
           ) {
            streamFrame = waited.frame
            frameChanged = waited.changed
            waitedMs = waited.waitedMs
            captureSource = waited.changed ? "stream_change" : "stream_timeout"
        } else {
            streamFrame = Preview.shared.recentSample(pid: pid, window: wid)
            if streamFrame == nil,
               let waited = Preview.shared.waitForChangedFrame(
                   pid: pid,
                   window: wid,
                   timeoutMs: warmupMs,
                   settleMs: 0
               ) {
                streamFrame = waited.frame
                waitedMs = waited.waitedMs
            }
        }
        // Settle only an unstable first paint or an explicit navigation.
        // A warm window switch alone must not pay a second settling delay.
        if !probe, warmupMs > 160, let first = streamFrame,
           (previous == nil && first.seq <= 2) ||
               (navigation && !waitChange && (Preview.shared.timing(first)?["stable_ms"] ?? 0) < 55),
           let settled = Preview.shared.settledBaseline(pid:pid, window:wid, first:first,
               quietMs:55, budgetMs:90) {
            streamFrame = settled.frame
            waitedMs += settled.waitedMs
        }
        cgImage = streamFrame?.image
        if cgImage == nil {
            captureSource = "screencapture_window"
            let tmp = FileManager.default.temporaryDirectory
                .appendingPathComponent("laji-cu-frame-\(UUID().uuidString).jpg")
            defer { try? FileManager.default.removeItem(at: tmp) }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-x", "-o", "-t", "jpg", "-l", String(wid), tmp.path]
            try DesktopControl.shared.check()
            try proc.run()
            proc.waitUntilExit()
            if let fresh = Preview.shared.recentSample(pid:pid,window:wid) {
                // The stream may have warmed up during the fallback subprocess.
                streamFrame = fresh
                cgImage = fresh.image
                captureSource = "stream_after_fallback"
            } else if let data = try? Data(contentsOf: tmp),
               let nsImg = NSImage(data: data),
               let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                cgImage = cg
            }
        }
    }

    if scoped && cgImage == nil {
        try DesktopControl.shared.check()
        guard revision == DesktopControl.shared.revision else {
            throw DriverError("采集期间控制状态变化。", code: "E_REOBSERVE")
        }
        if !probe, args["report_missing_window"] as? Bool == true,
           args["window"] == nil, windowNumber == 0, pid > 0 {
            return ["window_missing": true, "pid": Int(pid), "app": appName,
                    "frontmost": isFrontmost(pid), "frame_revision": revision] as [String: Any]
        }
        if windowNumber != 0 && !CGPreflightScreenCaptureAccess() {
            throw DriverError("窗口可见，但缺少屏幕录制权限。", code: "E_SCREEN_CAPTURE_PERMISSION")
        }
        throw DriverError(windowNumber == 0 ? "目标窗口暂不可见，请重新观察。" : "已找到窗口，但未能读取画面，请重新观察。", code: "E_REOBSERVE")
    }
    // 仅未指定目标的桌面请求允许回退到主屏。
    if cgImage == nil {
        captureSource = "screencapture_display"
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        originX = Double(mainBounds.origin.x)
        originY = Double(mainBounds.origin.y)
        logicalW = Double(mainBounds.size.width)
        logicalH = Double(mainBounds.size.height)
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("laji-cu-screen-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        proc.arguments = ["-x", "-m", "-t", "jpg", tmp.path]
        if Indicator.started { Indicator.shared.setDisplayCapture(true) }
        defer { if Indicator.started { Indicator.shared.setDisplayCapture(false) } }
        try DesktopControl.shared.check()
        try proc.run()
        proc.waitUntilExit()
        if let data = try? Data(contentsOf: tmp),
           let nsImg = NSImage(data: data),
           let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            cgImage = cg
        }
    }

    // Keep the exact sequence and PTS through compositing and JPEG encoding.
    let timing = probe ? nil : streamFrame.flatMap { Preview.shared.timing($0) }
    if let base = cgImage, pid != 0, windowNumber != 0, logicalW > 1, logicalH > 1 {
        let mainRect = CGRect(x: originX, y: originY, width: logicalW, height: logicalH)
        cgImage = compositeSameAppOverlays(base: base, pid: pid, mainWid: windowNumber, mainRect: mainRect)
    }

    guard let rawImage = cgImage else {
        throw DriverError("画面采集失败。请确认已授予「屏幕录制」权限。", code: "capture_failed")
    }
    let sample = streamFrame.flatMap { $0.image === rawImage ? $0.sample : nil } ?? SceneSample(rawImage)
    if probe {
        try checkFrameWindow(args, pid: pid)
        try DesktopControl.shared.check()
        // Compare to the planner's original frame, never move the anchor.
        let changed = previous.map { desktopFrameChanged($0, sample) } ?? true
        // A caret can invalidate every video frame. This signal authorizes only
        // read-only planning. Never treat it as unchanged pixels for a write.
        var stableEditor = false
        if previous != nil, let old = observedFrame, let stamp = old.editorStamp,
           old.title == winTitle, old.bounds == CGRect(x:originX,y:originY,width:logicalW,height:logicalH),
           isFrontmost(pid), let raw = axCopy(axApp(pid), "AXFocusedUIElement"),
           CFGetTypeID(raw) == AXUIElementGetTypeID() {
            let field = raw as! AXUIElement
            if axString(field,"AXRole") == "AXTextArea", let text = axString(field,"AXValue") {
                stableEditor = !text.isEmpty && text.hashValue == stamp
            }
        }
        try DesktopControl.shared.check()
        try checkFrameWindow(args, pid: pid)
        return ["scene_changed": changed, "window_title": winTitle,
                "editor_content_stable": stableEditor] as [String: Any]
    }
    let bounds = CGRect(x:originX,y:originY,width:logicalW,height:logicalH)
    let regional = args["regional"] as? Bool == true && streamFrame != nil &&
        (args["observe_changes"] as? Int ?? 0) > 0 && !run.isEmpty && pid > 0 &&
        windowNumber > 0 && isFrontmost(pid) && !bounds.isEmpty
    let cached = regional && previous != nil && observedFrame?.bounds == bounds &&
        observedFrame?.title == winTitle && observedFrame?.overview?.image === rawImage
    var detail = [String:Any]()
    var changedCells = -1
    var changeBox: [Int] = []
    // A moving tab title does not change the coordinate space. Only the
    // current image is cropped. Pixel reuse and history still require title equality.
    if regional, let previous, let old = observedFrame, old.bounds == bounds,
       old.stream == streamFrame?.streamID {
        let delta = sample.delta(from:previous,target:regionTarget)
        if let box = delta.box { changeBox = normalizedEdges(box) }
        changedCells = delta.count
        if let box = delta.box, max(rawImage.width,rawImage.height) > 900,
           let crop = detailCrop(rawImage,box:box) { detail = crop }
    }
    let requested = (args["max_edge"] as? Int) ?? 1280
    let maxEdge = detail.isEmpty ? requested : min(requested,768)
    let jpegData: Data
    let size: (Int,Int)
    let reused = cached && observedFrame?.overview?.edge == maxEdge
    if reused, let prior = observedFrame?.overview {
        jpegData = prior.jpeg
        size = prior.size
    } else {
        let scaled = downscaleCGImage(rawImage, maxEdge: maxEdge) ?? rawImage
        size = (scaled.width,scaled.height)
        let rep = NSBitmapImageRep(cgImage: scaled)
        guard let encoded = rep.representation(using: .jpeg, properties: [.compressionFactor: NSNumber(value: 0.72)]) else {
            throw DriverError("JPEG 编码失败。", code: "encode_failed")
        }
        jpegData = encoded
    }
    var uiSummary = ""
    var loading = false
    var channel = "vision"
    if (args["include_ui"] as? Bool) == true, pid != 0, logicalW > 1, logicalH > 1 {
        let prefs = readDesktopPreferences()
        if prefs.enableCdp, isFrontmost(pid), let domSummary = compactCdpUI(pid: pid, appName: appName, windowTitle: winTitle) {
            uiSummary = domSummary
            channel = "cdp"
        } else if AXIsProcessTrusted() {
            uiSummary = compactGroundedUI(pid: pid, loading:&loading, originX: originX, originY: originY, logicalW: logicalW, logicalH: logicalH)
            if !uiSummary.isEmpty { channel = "ax" }
        }
    }
    try DesktopControl.shared.check()
    guard revision == DesktopControl.shared.revision else {
        throw DriverError("采集期间控制状态变化。", code: "E_REOBSERVE")
    }
    guard previewHasContent(rawImage) else {
        throw DriverError("目标窗口返回空白画面，已停止使用该帧。", code: "E_REOBSERVE")
    }
    if let previous { frameChanged = desktopFrameChanged(previous, sample) || !detail.isEmpty }
    // Report only structure. Never forward AX document text to the planner.
    var editorStamp: Int?
    var document: [String:Int] = [:]
    if pid > 0, target?.app?.bundleIdentifier == "com.apple.TextEdit", isFrontmost(pid),
       let raw = axCopy(axApp(pid), "AXFocusedUIElement"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
        let field = raw as! AXUIElement
        if axString(field,"AXRole") == "AXTextArea", let text = axString(field, "AXValue") {
            if !text.isEmpty { editorStamp = text.hashValue }
            if args["bind_read_source"] as? Bool == true, !run.isEmpty, !text.isEmpty {
                if let existing = sourceBindings[run] {
                    guard CFEqual(existing.field,field) else { throw staleSource() }
                    try existing.validate()
                } else {
                    guard let owner = axCopy(field,"AXWindow"), CFGetTypeID(owner) == AXUIElementGetTypeID()
                        else { throw staleSource() }
                    let win = owner as! AXUIElement
                    let path = axString(win,"AXDocument")
                    let binding = SourceBinding(field:field,window:win,stamp:text.hashValue,
                                                document:path,version:try SourceBinding.versionOf(path))
                    if sourceBindings.count >= 32 { throw staleSource() }
                    sourceBindings[run] = binding
                }
            }
            let lines = text.prefix(65536).split(whereSeparator: { $0.isNewline })
            document = ["nonempty_lines": lines.filter { !$0.allSatisfy({$0.isWhitespace}) }.count,
                        "characters": text.prefix(65536).count]
        }
    }
    observedFrame = (run, pid, windowNumber, revision, sample, streamFrame?.streamID, bounds, winTitle,
                     regional ? StaticOverview(rawImage,maxEdge,jpegData,size) : nil, editorStamp)
    var observation = 0
    if let token = args["observe_changes"] as? Int, token > 0, !run.isEmpty,
       let base = streamFrame, pid > 0, isFrontmost(pid), let wid = CGWindowID(exactly:windowNumber), wid != 0 {
        observation = Preview.shared.armChanges(token:token,run:run,revision:revision,pid:pid,window:wid,baseline:base,continuous:args["continuous_changes"] as? Bool == true,target:regionTarget)
    }
    if observation == 0 && !run.isEmpty {
        Preview.shared.disarmChanges(run:run)
    }
    return [
        "observation": observation, "armed": observation > 0,
        "observation_state": observation > 0 ? "armed" :
            ((args["observe_changes"] as? Int ?? 0) <= 0 ? "off" :
                (streamFrame == nil ? "stream_unavailable" : "scope_changed")),
        "detail": detail,
        "changed_cells": changedCells,
        "box": changeBox, "change_box": changeBox, "crop_box": detail["box"] as? [Int] ?? [],
        "overview_reused": reused,
        "loading": loading,
        "frame_revision": revision,
        "supports_probe": true,
        "supports_button_guard": true,
        "frame_timing": timing ?? [:],
        "document_structure": document,
        "supports_editor_probe": editorStamp != nil,
        "source_binding": sourceBindings[run]?.token ?? "",
        "source_file_bound": sourceBindings[run]?.version != nil,
        "jpeg": jpegData.base64EncodedString(),
        "bytes": jpegData.count,
        "width": size.0,
        "height": size.1,
        "origin_x": originX,
        "origin_y": originY,
        "logical_w": logicalW,
        "logical_h": logicalH,
        "window": windowNumber,
        "window_title": winTitle,
        "pid": Int(pid),
        "app": appName,
        "frontmost": pid != 0 ? isFrontmost(pid) : true,
        "capture": captureSource,
        "changed": frameChanged,
        "waited_ms": waitedMs,
        "ui_summary": uiSummary,
        "channel": channel,
    ]
}

private let cdpCooldownLock = NSLock()
private var cdpCooldownUntil: [pid_t: Double] = [:]

/// L1 DOM summary over CDP for opt-in browser/Electron apps.
/// Strictly bounded (0.25s eval timeout) with a 10s negative cooldown per pid so
/// non-CDP or stalled targets fall back to L2 AX -> L3 vision without ever hanging.
private func compactCdpUI(pid: pid_t, appName: String, windowTitle: String) -> String? {
    let now = ProcessInfo.processInfo.systemUptime
    cdpCooldownLock.lock()
    let blockedUntil = cdpCooldownUntil[pid] ?? 0
    cdpCooldownLock.unlock()
    if now < blockedUntil { return nil }

    let cooldown = {
        cdpCooldownLock.lock()
        cdpCooldownUntil[pid] = ProcessInfo.processInfo.systemUptime + 10.0
        cdpCooldownLock.unlock()
    }

    guard let port = cdpPort(pid: pid, appName: appName) else {
        cooldown()
        return nil
    }
    let pages = cdpTargets(port: port).filter {
        $0.type == "page" && !$0.url.hasPrefix("devtools://") && !$0.title.isEmpty &&
        (windowTitle == $0.title || windowTitle.hasPrefix($0.title + " - ") ||
         windowTitle.hasPrefix($0.title + " — "))
    }
    guard pages.count == 1, let page = pages.first else { return nil }
    let js = #"""
    (() => {
      if (!document.hasFocus() || document.visibilityState !== 'visible') return '';

      const vw = Math.max(1, window.innerWidth), vh = Math.max(1, window.innerHeight);
      const ow = Math.max(vw, window.outerWidth || vw), oh = Math.max(vh, window.outerHeight || vh);
      const chromeTop = Math.max(0, oh - vh);
      const sel = 'a,button,input,textarea,[contenteditable="true"],[role="button"],[role="textbox"],[role="link"]';
      const out = [];
      let chars = 0;
      for (const el of document.querySelectorAll(sel)) {
        if (out.length >= 45 || chars >= 2000) break;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
        const center = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
        if (!center || !el.contains(center) || el.disabled || el.type === 'password') continue;
        const tag = el.tagName.toLowerCase();
        const role = tag === 'input' ? (el.type === 'search' ? 'SearchField' : 'TextField')
          : (tag === 'textarea' || el.isContentEditable) ? 'TextArea'
          : (tag === 'a' || el.getAttribute('role') === 'link') ? 'Link'
          : 'Button';
        const raw = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || '').trim().replace(/\s+/g, ' ');
        if (!raw) continue;
        const label = raw.slice(0, 48).replaceAll('"', "'");
        const x = Math.round(((r.left + r.width / 2) / ow) * 1000);
        const y = Math.round(((r.top + r.height / 2 + chromeTop) / oh) * 1000);
        const line = `${role} "${label}" @ ${x},${y}`;
        out.push(line);
        chars += line.length + 1;
      }
      return out.join('\n');
    })()
    """#
    do {
        let value = try cdpEvaluate(port: port, target: page, expression: js, timeout: 0.25)
        if let text = value as? String {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        cooldown()
        return nil
    } catch {
        cooldown()
        return nil
    }
}

// Keep field identification and write-time validation identical. A field's
// current value is never its name, even when Chromium omits AXTitle.
private func groundedLabel(_ el: AXUIElement, editable: Bool) -> String {
    let attributes = editable ? ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXLabel", "AXDOMIdentifier"]
                              : ["AXTitle", "AXDescription", "AXValue"]
    for attribute in attributes {
        if let text = axString(el, attribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty { return text }
    }
    return ""
}

/// 极轻量结构化 UI 摘要（带 0..1000 归一化中心坐标），供流式视觉引擎精确理解页面功能与按钮位置。
/// 自动对 Electron/Chromium 应用开启 AXManualAccessibility 以暴露完整 DOM 控件树。
private func compactGroundedUI(
    pid: pid_t, loading: inout Bool,
    originX: Double,
    originY: Double,
    logicalW: Double,
    logicalH: Double
) -> String {
    let appEl = axApp(pid)
    if warmBrowserAX(NSRunningApplication(processIdentifier:pid)) == nil {
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    guard let win = readableWindows(appEl).first else { return "" }
    let interactiveRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXSearchField",
        "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox",
        "AXRadioButton", "AXTab", "AXSlider", "AXStaticText", "AXRow", "AXOutlineRow", "AXCell"
    ]
    var lines: [String] = []
    var chars = 0
    var visited = 0
    let deadline = ProcessInfo.processInfo.systemUptime + 0.18
    // Browser toolbars can consume the entire traversal budget before the
    // document. Seed the same bounded walk with the active form and its parents.
    var queue: [AXUIElement] = []
    var seen = Set<AXUIElement>()
    func enqueue(_ el: AXUIElement) {
        if queue.count < 600 && seen.insert(el).inserted { queue.append(el) }
    }
    if let raw = axCopy(appEl, kAXFocusedUIElementAttribute as String),
       CFGetTypeID(raw) == AXUIElementGetTypeID() {
        var node = raw as! AXUIElement
        if let owner = axCopy(node, "AXWindow"), CFEqual(owner, win) {
            for _ in 0..<6 {
                if ProcessInfo.processInfo.systemUptime >= deadline || CFEqual(node, win) { break }
                enqueue(node)
                guard let parent = axCopy(node, "AXParent"),
                      CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
                node = parent as! AXUIElement
            }
        }
    }
    enqueue(win)
    var head = 0
    while head < queue.count && lines.count < 55 && chars < 2200 && visited < 450 {
        if ProcessInfo.processInfo.systemUptime >= deadline { break }
        let el = queue[head]
        head += 1
        visited += 1
        let role = axString(el, kAXRoleAttribute as String) ?? ""
        if role == "AXProgressIndicator", axString(el,"AXHidden") != "true",
           let rect = axFrame(el), rect.intersects(CGRect(x:originX,y:originY,width:logicalW,height:logicalH)) {
            loading = true
        }
        if interactiveRoles.contains(role) {
            let editable = ["AXTextField", "AXTextArea", "AXSearchField"].contains(role)
            if editable && axString(el, "AXSubrole") == "AXSecureTextField" { continue }
            let isSlider = role == "AXSlider"
            var title = groundedLabel(el, editable: editable)
            if title.isEmpty && isSlider {
                title = "slider"
            }
            if !title.isEmpty, let p = center(el) {
                let nx = Int(((Double(p.x) - originX) / logicalW * 1000.0).rounded())
                let ny = Int(((Double(p.y) - originY) / logicalH * 1000.0).rounded())
                if (0...1000).contains(nx) && (0...1000).contains(ny) {
                    let shortRole = role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
                    let clean = title.split(whereSeparator: { $0.isNewline }).joined(separator: " ").prefix(48)
                    var extra = ""
                    if isSlider {
                        let fmtNum = { (attr: String) -> String? in
                            guard let raw = axCopy(el, attr) else { return nil }
                            if let n = raw as? NSNumber { return String(format: "%.2g", n.doubleValue) }
                            return nil
                        }
                        if let v = fmtNum("AXValue") {
                            if let lo = fmtNum("AXMinValue"), let hi = fmtNum("AXMaxValue") {
                                extra = " [value=\(v), \(lo)..\(hi)]"
                            } else {
                                extra = " [value=\(v)]"
                            }
                        }
                    }
                    let row = "\(shortRole) \"\(clean)\" @ \(nx),\(ny)\(extra)"
                    lines.append(row)
                    chars += row.count + 1
                }
            }
        }
        if let children = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for c in children.prefix(40) {
                if queue.count >= 600 { break }
                enqueue(c)
            }
        }
    }
    return lines.joined(separator: "\n")
}

/// 启动任意已安装的 macOS 应用或打开 HTTP(S) 网址，并短暂等待其切到前台。
private func canonicalAppQuery(_ raw: String) -> String {
    let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch key {
    case "微信", "wechat", "wechat.app":
        return "com.tencent.xinWeChat"
    case "企业微信", "企微", "wework", "wxwork", "wecom":
        return "com.tencent.WeWorkMac"
    case "飞书", "feishu", "lark":
        return "com.electron.lark"
    case "钉钉", "dingtalk":
        return "com.alibaba.DingTalkMac"
    case "谷歌浏览器", "chrome", "google chrome":
        return "com.google.Chrome"
    case "系统设置", "系统偏好设置", "system settings", "system preferences":
        return "com.apple.systempreferences"
    case "访达", "finder":
        return "com.apple.finder"
    case "文本编辑", "文本编辑器", "textedit":
        return "com.apple.TextEdit"
    case "终端", "terminal":
        return "com.apple.Terminal"
    case "备忘录", "notes":
        return "com.apple.Notes"
    case "预览", "preview":
        return "com.apple.Preview"
    case "计算器", "calculator":
        return "com.apple.calculator"
    case "日历", "calendar":
        return "com.apple.iCal"
    case "提醒事项", "reminders":
        return "com.apple.reminders"
    case "邮件", "mail":
        return "com.apple.mail"
    default:
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Resolves a localized macOS app display name (e.g. "系统设置") to a `.app` bundle path.
private func findAppBundleByLocalizedName(_ query: String) -> String? {
    let target = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !target.isEmpty else { return nil }
    if let running = NSWorkspace.shared.runningApplications.first(where: {
        ($0.localizedName ?? "").lowercased() == target
    }), let url = running.bundleURL {
        return url.path
    }
    let fm = FileManager.default
    let roots = [
        "/System/Applications",
        "/System/Applications/Utilities",
        "/Applications",
        "/Applications/Utilities",
        fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path,
    ]
    for root in roots {
        guard let items = try? fm.contentsOfDirectory(atPath: root) else { continue }
        for item in items where item.hasSuffix(".app") {
            let full = (root as NSString).appendingPathComponent(item)
            let display = fm.displayName(atPath: full)
                .replacingOccurrences(of: ".app", with: "", options: [.caseInsensitive, .anchored, .backwards])
                .lowercased()
            if display == target || String(item.dropLast(4)).lowercased() == target { return full }
        }
    }
    return nil
}

func opOpen(_ args: [String: Any]) throws -> Any {
    if FocusPolicy.shared.level == .none {
        throw DriverError("当前打扰档位为 none（只读），禁止启动应用。", code: "E_FOCUS_REQUIRED")
    }
    let rawInput = ((args["app"] as? String) ?? (args["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let raw = (rawInput.hasPrefix("http://") || rawInput.hasPrefix("https://")) ? rawInput : canonicalAppQuery(rawInput)
    guard !raw.isEmpty else {
        throw DriverError("open 需要提供应用名、Bundle ID 或 HTTP(S) 网址。")
    }
    try DesktopControl.shared.check()
    if !raw.contains("://") { try requireUnambiguousApp(raw) }
    try beginDesktopAction(args, pid: 0, app: raw, action: "正在打开 \(raw)")
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    let cleanEnv = cleanLaunchEnvironment()
    proc.environment = cleanEnv
    if raw.hasPrefix("http://") || raw.hasPrefix("https://") {
        proc.arguments = [raw]
    } else if raw.contains(".") && !raw.contains(" ") && !raw.hasSuffix(".app") {
        // 可能是 bundle id（如 com.google.Chrome），失败时回退 -a
        proc.arguments = ["-b", raw]
    } else {
        proc.arguments = ["-a", raw]
    }
    try proc.run()
    proc.waitUntilExit()
    if proc.terminationStatus != 0 && proc.arguments?.first == "-b" {
        let fallback = Process()
        fallback.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        fallback.environment = cleanEnv
        fallback.arguments = ["-a", findAppBundleByLocalizedName(rawInput) ?? raw]
        try fallback.run()
        fallback.waitUntilExit()
        if fallback.terminationStatus != 0 {
            throw DriverError("未能打开「\(raw)」，请确认该应用已安装或名称正确。")
        }
    } else if proc.terminationStatus != 0 {
        if let appPath = findAppBundleByLocalizedName(rawInput) {
            let fallback = Process()
            fallback.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            fallback.environment = cleanEnv
            fallback.arguments = ["-a", appPath]
            try fallback.run()
            fallback.waitUntilExit()
            if fallback.terminationStatus == 0 {
                // Resolved localized name successfully.
            } else {
                throw DriverError("未能打开「\(raw)」，请确认该应用已安装或名称正确。")
            }
        } else {
            throw DriverError("未能打开「\(raw)」，请确认该应用已安装或名称正确。")
        }
    }
    // URL 由默认浏览器处理，应用名不会包含整条 URL。
    let web = raw.hasPrefix("http://") || raw.hasPrefix("https://")
    let handler = web ? URL(string: raw).flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) } : nil
    // 短暂等待应用进入前台（最多 800ms）
    let deadline = ProcessInfo.processInfo.systemUptime + 0.8
    while ProcessInfo.processInfo.systemUptime < deadline {
        try DesktopControl.shared.check()
        if let front = NSWorkspace.shared.frontmostApplication,
           let name = front.localizedName,
           (handler != nil && front.bundleURL == handler)
            || name.localizedCaseInsensitiveContains(raw)
            || (front.bundleIdentifier?.localizedCaseInsensitiveContains(raw) == true) {
            break
        }
        usleep(40_000)
    }
    let front = NSWorkspace.shared.frontmostApplication
    return [
        "opened": raw,
        "target_frontmost": !web || (handler != nil && front?.bundleURL == handler),
        "front_app": front?.localizedName ?? "",
        "front_pid": Int(front?.processIdentifier ?? 0),
    ]
}

// ---------------------------------------------------------------------------
// 人接管检测 + 指示器
//
// 两件事必须由驱动自己做，放到宿主里就来不及：
//   1. 人一碰鼠标键盘就停手。合成事件和真人事件在系统层面长得一样，靠
//      `eventSourceUserData` 打魔数区分（我们发出去的每一颗事件都盖这个章）。
//   2. 菜单栏 + 顶部浮层告诉用户「现在有人在动你的电脑」。放在 helper 里，
//      宿主窗口关着也看得见——这与豆包那条是一个位置。
// ---------------------------------------------------------------------------

/// 盖在合成事件上的章。事件回调里认这个值，认出来就是自己发的，不算人接管。
let LAJI_MAGIC: Int64 = 0x4C41_4A49   // "LAJI"

final class InputGate {
    static let shared = InputGate()

    private let lock = NSLock()
    private var pausedAt: Date?
    private var lastHuman: Date?
    private var quietUntil = Date.distantPast
    private(set) var tapInstalled = false
    private var tap: CFMachPort?

    var onPause: ((Date) -> Void)?
    var onResume: (() -> Void)?

    /// 人停手多久算「用完了」。暂停是个挂起状态，不自动收尾的话，
    /// 浮层会一直挂着「你正在操作，Laji 已暂停」，明明早就没人动了。
    private let idleResume: TimeInterval = 4.0
    private var idleTimer: Timer?

    /// 自己动手前后开一小段静默：不这么做，我们挪光标带出来的连串事件
    /// 会把自己判成「人接管」，点一次就停一次。
    func ignore(for seconds: TimeInterval) {
        lock.lock(); quietUntil = Date().addingTimeInterval(seconds); lock.unlock()
    }

    func noteHuman(discrete: Bool = false) {
        // 默认不接管（pause_on_human=false）：人和 agent 各干各的，只记一下手时间，
        // 模型可以据此判断该不该等；不置 paused、不拦 write。
        guard FocusPolicy.shared.pauseOnHuman else {
            lock.lock(); lastHuman = Date(); lock.unlock()
            return
        }
        lock.lock()
        let now = Date()
        lastHuman = now
        let quiet = !discrete && now < quietUntil
        let changed = !quiet && pausedAt == nil
        if changed { pausedAt = now }
        lock.unlock()
        if changed { DispatchQueue.main.async { self.onPause?(now) } }
    }

    var isPaused: Bool {
        lock.lock(); defer { lock.unlock() }
        return pausedAt != nil
    }

    var lastInput: Date? {
        lock.lock(); defer { lock.unlock() }
        return lastHuman
    }

    var humanIdleMs: Int? {
        lock.lock(); defer { lock.unlock() }
        guard let last = lastHuman else { return nil }
        return Int(Date().timeIntervalSince(last) * 1000)
    }

    func resumeFromUser() {
        lock.lock()
        let was = pausedAt != nil
        pausedAt = nil
        lock.unlock()
        if was { DispatchQueue.main.async { self.onResume?() } }
    }

    private func startIdleWatcher() {
        DispatchQueue.main.async {
            self.idleTimer?.invalidate()
            self.idleTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
                self.tickIdle()
            }
        }
    }

    private func tickIdle() {
        // 开关被关掉（菜单 / 配置改成 false）后不该再挂着暂停，立刻放行。
        if !FocusPolicy.shared.pauseOnHuman {
            if isPaused { resumeFromUser() }
            return
        }
        lock.lock()
        let paused = pausedAt
        let last = lastHuman ?? paused
        lock.unlock()
        guard let started = paused, let lastTouch = last else { return }
        let since = Date().timeIntervalSince(max(lastTouch, started))
        if since >= idleResume { resumeFromUser() }
    }

    func install() {
        startIdleWatcher()
        let mask: CGEventMask = (1 << CGEventType.mouseMoved.rawValue)
            | (1 << CGEventType.leftMouseDown.rawValue)
            | (1 << CGEventType.leftMouseUp.rawValue)
            | (1 << CGEventType.rightMouseDown.rawValue)
            | (1 << CGEventType.rightMouseUp.rawValue)
            | (1 << CGEventType.otherMouseDown.rawValue)
            | (1 << CGEventType.leftMouseDragged.rawValue)
            | (1 << CGEventType.rightMouseDragged.rawValue)
            | (1 << CGEventType.scrollWheel.rawValue)
            | (1 << CGEventType.keyDown.rawValue)
            | (1 << CGEventType.flagsChanged.rawValue)

        guard let port = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: lajiTapCallback,
            userInfo: nil
        ) else {
            tapInstalled = false
            return
        }
        tap = port
        tapInstalled = true
        let source = CFMachPortCreateRunLoopSource(nil, port, 0)
        let thread = Thread {
            guard let source else { return }
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
            CGEvent.tapEnable(tap: port, enable: true)
            CFRunLoopRun()
        }
        thread.name = "laji-cu-input-gate"
        thread.start()
    }
}

/// C 回调，不能捕获上下文，只能摸全局单例。
func lajiTapCallback(proxy: CGEventTapProxy, type: CGEventType,
                     event: CGEvent, refcon: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let port = InputGate.shared.activeTap { CGEvent.tapEnable(tap: port, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    if event.getIntegerValueField(.eventSourceUserData) == LAJI_MAGIC {
        return Unmanaged.passUnretained(event)     // 自己发的，不算人接管
    }

    if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53,
       event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
        if let stopped = DesktopControl.shared.escape(at: DispatchTime.now().uptimeNanoseconds), Indicator.started {
            DispatchQueue.main.async { Indicator.shared.reflectStop(stopped) }
        }
        return Unmanaged.passUnretained(event)
    }
    // 鼠标移动要看幅度：这块屏上的指针空转时每秒都吐几十个 0~1px 的
    // mouseMoved，照单全收会出现「没人碰也一直暂停」。真人的手一动，
    // 单帧位移基本都在 2px 以上。
    if type == .mouseMoved || type == .leftMouseDragged || type == .rightMouseDragged {
        let dx = abs(event.getDoubleValueField(.mouseEventDeltaX))
        let dy = abs(event.getDoubleValueField(.mouseEventDeltaY))
        guard dx + dy >= 2 else { return Unmanaged.passUnretained(event) }
    }
    // 抬手不再单独算接管：按下那一下已经算过；点了自家按钮缩窗后，鼠标
    // 已经不在原来的位置，抬手的坐标会落到窗外面，白挨一次暂停。
    if type == .leftMouseUp || type == .rightMouseUp {
        return Unmanaged.passUnretained(event)
    }
    if type == .scrollWheel {
        let dy = abs(event.getDoubleValueField(.scrollWheelEventDeltaAxis1))
        let dx = abs(event.getDoubleValueField(.scrollWheelEventDeltaAxis2))
        guard dx + dy > 0 else { return Unmanaged.passUnretained(event) }
    }
    // 在自己那块小窗/浮层上拖、点，是在操作我们的 UI，不是接管被操作的应用。
    let p = event.location
    if type != .keyDown && type != .flagsChanged && (Preview.shared.hitRect.contains(p) || Indicator.shared.hitRect.contains(p)) {
        return Unmanaged.passUnretained(event)
    }
    DesktopControl.shared.humanInput()
    InputGate.shared.noteHuman(discrete: type == .keyDown || type == .leftMouseDown || type == .rightMouseDown)
    return Unmanaged.passUnretained(event)
}

/// 浮层上的按钮。非激活面板里的 NSButton 第一下会被吞（要点两次才生效），
/// 所以自己吃 mouseDown，并且 acceptsFirstMouse 必须返回 true——否则
/// 用户点「继续」的样子就是：没反应。
class HitView: NSView {
    var onClick: (() -> Void)?
    /// 给了 onDrag 就变成拖拽手柄：把全程累计的横向位移交出去（小窗缩放用）。
    var onDrag: ((CGFloat) -> Void)?
    var onDragEnd: (() -> Void)?
    private var total: CGFloat = 0
    private var firedOnDown = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// 按钮上盖着一层文字标签，默认点下去落在标签上、到不了这里——整块都算按钮。
    override func hitTest(_ point: NSPoint) -> NSView? {
        bounds.contains(convert(point, from: superview)) ? self : nil
    }
    override func mouseDown(with event: NSEvent) {
        total = 0
        // 按下就生效，手感快；再记一笔，免得 mouseUp 又触发一次（放大→还原抖回去）。
        if onDrag == nil { firedOnDown = true; onClick?() }
    }
    override func mouseDragged(with event: NSEvent) {
        guard let onDrag else { return }
        total += event.deltaX
        onDrag(total)
    }
    override func mouseUp(with event: NSEvent) {
        if onDrag != nil { total = 0; onDragEnd?() }
        else if !firedOnDown { onClick?() }
        firedOnDown = false
    }
}

/// 边框窗口没有系统给的缩放边，只能自己在下角放一块抓手。
final class ResizeGrip: HitView {
    override func mouseDown(with event: NSEvent) {
        // 非激活面板平时不是 key window，按住之后拿不到后续的 dragged 事件。
        window?.makeKey()
        super.mouseDown(with: event)
    }
    override func resetCursorRects() {
        addCursorRect(bounds, cursor: NSCursor.resizeLeftRight)
    }
}

extension InputGate {
    var activeTap: CFMachPort? { tap }
}

// ---------------------------------------------------------------------------
// 操作预览小窗
//
// 豆包干活时屏幕右下角会浮一个「它正在看的画面」，用户一眼能看出它在点哪儿、
// 点错没有。我们原来只有截图落盘，模型看得到、人看不到——这是补上那一半。
//
// 捕捉用 ScreenCaptureKit：CGWindowListCreateImage 在这版 SDK 里已经被删了
// （`unavailable in macOS`），老的截屏 API 在这条路上走不通。
// ---------------------------------------------------------------------------

import ScreenCaptureKit
import CoreImage

// Downsample on the capture queue, never read a full bitmap on the UI thread.
func previewHasContent(_ image: CGImage) -> Bool {
    guard let ctx = CGContext(data: nil, width: 32, height: 24, bitsPerComponent: 8,
                              bytesPerRow: 32, space: CGColorSpaceCreateDeviceGray(),
                              bitmapInfo: CGImageAlphaInfo.none.rawValue), let bytes = ctx.data else { return true }
    ctx.interpolationQuality = .low
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 24))
    return withExtendedLifetime(ctx) { UnsafeRawBufferPointer(start: bytes, count: 768).contains { $0 > 5 } }
}

// A first observation can reuse a fresh frame. Never reuse a pre-write image.
func usableInitialFrame(_ time: CMTime, action: CMTime, now: CMTime) -> Bool {
    time.isNumeric && (!action.isValid || time > action) &&
        (0...0.25).contains(CMTimeSubtract(now,time).seconds)
}

// One wake-up per plan, optional rolling subscription for live observers. Never move the reference on
// small changes: cumulative changes must eventually cross the same threshold.
func normalizedEdges(_ box:CGRect) -> [Int] {
    [box.minX,box.minY,box.maxX,box.maxY].map { max(0,min(1000,Int($0.rounded()))) }
}

struct SceneAnchor {
    let token: Int
    let sample: SceneSample
    let streamID: UUID
    let baselineSeq: UInt64
    let baselineAt: CMTime
    var continuous = false
    var target: CGPoint? = nil
    private(set) var lastEvent: (sample:SceneSample, seq:UInt64, at:CMTime)? = nil

    mutating func consume(_ current: SceneSample, stream: UUID, seq: UInt64, at: CMTime) -> [String:Any]? {
        let prior = lastEvent
        guard (continuous || prior == nil), token > 0, stream == streamID,
              seq > (prior?.seq ?? baselineSeq), baselineAt.isNumeric, at.isNumeric,
              at > (prior?.at ?? baselineAt) else { return nil }
        let reference = prior?.sample ?? sample
        let diff = current.delta(from:reference,target:target)
        guard diff.box != nil || desktopFrameChanged(reference.coarse,current.coarse) else { return nil }
        lastEvent = (current,seq,at)
        return ["event":"scene_changed","observation":token,"seq":seq,"baseline_seq":baselineSeq,"previous_seq":prior?.seq ?? baselineSeq,
                "delta_ms":Int(CMTimeSubtract(at,baselineAt).seconds * 1000),
                "change_box":diff.box.map(normalizedEdges) ?? [],
                "box":diff.box.map(normalizedEdges) ?? [0,0,1000,1000],
                "changed_cells":diff.count,"scope":diff.box == nil ? "window" : "region"]
    }
}

fileprivate final class WindowFrameStream: NSObject, SCStreamOutput, SCStreamDelegate {
    struct Frame {
        let image: CGImage
        let capturedAt: CMTime
        let seq: UInt64
        let sample: SceneSample
        let stableSince: CMTime
        let streamID: UUID
    }

    let queue = DispatchQueue(label:"laji-cu.window-frames",autoreleaseFrequency:.workItem)
    private let context = CIContext(options:[.cacheIntermediates:false])
    private let cond = NSCondition()
    private var frame: Frame?
    private var seq: UInt64 = 0
    private var anchor: SceneAnchor?
    private let streamID = UUID()
    private var retired = false
    private var lastPTS = CMTime.invalid

    func arm(token:Int, baseline:Frame, continuous:Bool, target:CGPoint?) -> Bool {
        cond.lock()
        guard !retired, baseline.streamID == streamID, baseline.capturedAt.isNumeric else {
            cond.unlock()
            return false
        }
        anchor = SceneAnchor(token:token,sample:baseline.sample,streamID:streamID,
                             baselineSeq:baseline.seq,baselineAt:baseline.capturedAt,continuous:continuous,target:target)
        // Catch up only on frames newer than the pixels actually sent to the planner.
        let event = frame.flatMap { anchor?.consume($0.sample,stream:streamID,seq:$0.seq,at:$0.capturedAt) }
        cond.unlock()
        if let event { emit(event) }
        return true
    }

    func disarm() {
        cond.lock()
        anchor = nil
        cond.unlock()
    }

    func retire() {
        cond.lock()
        guard !retired else { cond.unlock(); return }
        retired = true
        frame = nil
        anchor = nil
        cond.broadcast()
        cond.unlock()
        queue.async { [context] in context.clearCaches() }
    }

    func latest() -> Frame? {
        cond.lock()
        defer { cond.unlock() }
        return frame
    }

    /// 事件驱动等待下一帧（seq > afterSeq），由 SCStream 回调 broadcast 立即唤醒，零轮询。
    func waitNext(afterSeq: UInt64, until deadline: Date) -> Frame? {
        cond.lock()
        defer { cond.unlock() }
        while true {
            if let f = frame, f.seq > afterSeq {
                return f
            }
            if retired || Date() >= deadline {
                return nil
            }
            cond.wait(until: deadline)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        retire()
        DispatchQueue.main.async { Preview.shared.captureFailed(self) }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let metadata = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false)
                  as? [[SCStreamFrameInfo: Any]],
              metadata.first?[.status] as? Int == SCFrameStatus.complete.rawValue,
              let pixels = buffer.imageBuffer else { return }
        let timestamp = buffer.presentationTimeStamp
        cond.lock()
        let accept = !retired && timestamp.isNumeric && (!lastPTS.isValid || timestamp > lastPTS)
        cond.unlock()
        guard accept else { return }
        let source = CIImage(cvPixelBuffer: pixels)
        guard let image = context.createCGImage(source, from: source.extent) else { return }
        guard previewHasContent(image) else {
            cond.lock()
            frame = nil
            cond.broadcast()
            cond.unlock()
            return
        }
        let sample = SceneSample(image)
        cond.lock()
        guard !retired, timestamp.isNumeric, !lastPTS.isValid || timestamp > lastPTS else {
            cond.unlock()
            return
        }
        lastPTS = timestamp
        seq &+= 1
        let stableSince = frame.flatMap { old in
            old.capturedAt <= timestamp && !desktopFrameChanged(old.sample, sample) ? old.stableSince : nil
        } ?? timestamp
        frame = Frame(image: image, capturedAt: timestamp, seq: seq, sample: sample, stableSince: stableSince, streamID: streamID)
        let event = anchor?.consume(sample,stream:streamID,seq:seq,at:timestamp)
        cond.broadcast()
        cond.unlock()
        // Never hold the capture lock across pipe writes.
        if let event { emit(event) }
    }
}

final class Preview {
    static let shared = Preview()

    private var panel: NSPanel?
    private var imageView: NSImageView?
    private var titleLabel: NSTextField?
    private var windowID: CGWindowID = 0
    private var ownerPID: pid_t = 0
    private var appName = ""
    private var timer: Timer?
    private var stream: SCStream?
    // Main queue only, scoped by run, control revision and PID via resetCapture.
    private struct Spare {
        let window: CGWindowID
        let stream: SCStream
        let output: WindowFrameStream
        let expires: TimeInterval
    }
    private var spare: Spare?
    private var capture: WindowFrameStream?
    private var generation = 0
    private var lastDisplayed = CMTime.invalid
    private var retryAfter = Date.distantPast
    private var nextStill = Date.distantPast
    private var stillPending = false
    private let frameLock = NSCondition()
    // A scoped desktop run may consume frames without showing any preview UI.
    private var captureRun: String?
    private var captureRevision: Int?
    private var publishedCapture: (pid: pid_t, window: CGWindowID, output: WindowFrameStream)?
    private var publishedRun: String?
    private var publishedRevision: Int?
    private var lastAction = CMTime.invalid
    var isOpen: Bool { panel?.isVisible == true }
    private var hideAt = Date.distantPast
    let enabled = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW"] != "0"
    private var placeholder: NSTextField?
    private var dot: NSView?

    private var width: CGFloat = 340
    /// 用户自己拖出来的宽度。紧凑态/展开态切换都回到它，不覆盖用户的选择。
    private var userWidth: CGFloat = 340
    private var userResized = false
    /// 小窗自己占的那块（左上原点，屏幕坐标）。EventTap 线程拿它判断
    /// "这一下是在动我的界面"还是"真的接管了被操作的应用"。
    private var previewRect = CGRect.zero
    private(set) var hitRect: CGRect {
        get { frameLock.lock(); defer { frameLock.unlock() }; return previewRect }
        set { frameLock.lock(); previewRect = newValue; frameLock.unlock() }
    }
    private var dragBaseWidth: CGFloat = 340
    private var dragging = false
    private let minWidth: CGFloat = 240
    private let maxWidth: CGFloat = 900
    private var grip: NSView?
    private var zoomButton: NSView?
    private var closeButton: NSView?
    private let compactWidth: CGFloat = 196
    private let barHeight: CGFloat = 28
    private var lastRatio: CGFloat = 9.0 / 16.0
    private var compacted = false

    func attach(pid: pid_t, name: String, window: CGWindowID? = nil,
                captureRun run: String = "", revision: Int? = nil) {
        let explicitWindow = window.flatMap { $0 == 0 ? nil : $0 }
        let scoped = !run.isEmpty && explicitWindow != nil && revision != nil
        guard scoped || (enabled && Indicator.started && FocusPolicy.shared.canShowPanel) else { return }
        if scoped {
            // Do not reuse a previous run's pixels while the main queue rebinds.
            frameLock.lock()
            if publishedRun != run || publishedRevision != revision { publishedCapture = nil }
            frameLock.unlock()
        }
        DispatchQueue.main.async {
            if scoped {
                guard revision == DesktopControl.shared.revision,
                      (try? DesktopControl.shared.check()) != nil else { return }
                if self.captureRun != run || self.captureRevision != revision {
                    self.resetCapture()
                }
                self.captureRun = run
                self.captureRevision = revision
            } else {
                guard Indicator.shared.allowsPreview(pid: pid) else { return }
                if self.captureRun != nil && self.ownerPID == pid { return }
                if self.ownerPID != pid { self.stop() }
            }
            let wid = explicitWindow ?? self.frontWindowID(of: pid)
            self.bind(pid: pid, name: name, window: wid)
            if self.isOpen { self.titleLabel?.stringValue = name }
        }
    }

    private func bind(pid: pid_t, name: String, window: CGWindowID) {
        if windowID != window || ownerPID != pid {
            if captureRun != nil, ownerPID == pid, window != 0, let active = stream, let output = capture {
                let now = ProcessInfo.processInfo.systemUptime
                let next = spare.flatMap { $0.window == window && now < $0.expires ? $0 : nil }
                if next == nil { discardSpare() }
                publishCapture(nil)
                output.disarm()
                spare = Spare(window:windowID,stream:active,output:output,expires:now+8)
                generation += 1
                stream = next?.stream
                capture = next?.output
                retryAfter = .distantPast
                lastDisplayed = .invalid
                imageView?.image = nil
                placeholder?.isHidden = false
                if let next { publishCapture((pid,window,next.output)) }
            } else { resetCapture() }
        }
        appName = name
        ownerPID = pid
        windowID = window
        hideAt = Date().addingTimeInterval(captureRun == nil ? 10 : 18)
        startTimer()
        startCaptureIfNeeded()
    }

    func toggle(pid: pid_t, name: String, window: CGWindowID?) {
        guard enabled else { return }
        if isOpen { dismiss(); return }
        let selected = window.flatMap { $0 == 0 ? nil : $0 } ?? (ownerPID == pid && windowID != 0 ? windowID : frontWindowID(of: pid))
        bind(pid: pid, name: name, window: selected)
        show()
        nextStill = Date().addingTimeInterval(0.45)
        lastDisplayed = .invalid
        tick()
    }

    private func resize(to w: CGFloat, title: String) {
        guard let panel else { return }
        guard abs(width - w) > 0.5 else { return }
        width = w
        if !compacted { userWidth = w }
        titleLabel?.stringValue = title
        var f = panel.frame
        f.size.width = w
        f.size.height = w * lastRatio + barHeight
        // 小窗平时蹲在右下角，往右拉到屏幕边上就整体往左让，别把半边拉出屏幕外。
        if let screen = userScreen(), let v = screen.visibleFrame as NSRect? {
            if f.maxX > v.maxX - 16 { f.origin.x = v.maxX - 16 - w }
            if f.origin.x < v.minX + 16 { f.origin.x = v.minX + 16 }
            if f.maxY > v.maxY - 8 { f.origin.y = v.maxY - 8 - f.size.height }
        }
        panel.setFrame(f, display: true)
        layout(f.size.height)
        refreshHitRect()
    }

    func refreshHitRect() {
        guard let panel, panel.isVisible else { return }
        let f = panel.frame
        let h = NSScreen.screens.first?.frame.height ?? 0
        hitRect = CGRect(x: f.minX, y: h - f.maxY, width: f.width, height: f.height)
    }

    /// 用户那块屏（影子桌面开着时 NSScreen.main 会变成看不见的那块）。
    private func userScreen() -> NSScreen? {
        NSScreen.screens.first { s in
            let n = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
            return (n?.uint32Value ?? 0) != Shadow.shared.displayID
        } ?? NSScreen.main
    }

    /// Electron 会给每个 pid 挂一堆 1920×30 的壳窗口，第一个不一定是真窗口——取面积最大的那个。
    private func frontWindowID(of pid: pid_t) -> CGWindowID {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]] else { return 0 }
        var best: (CGWindowID, CGFloat) = (0, 0)
        for w in list where (w[kCGWindowOwnerPID as String] as? pid_t) == pid {
            if let layer = w[kCGWindowLayer as String] as? Int, layer != 0 { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: CGFloat],
                  let n = w[kCGWindowNumber as String] as? Int, n > 0,
                  let wide = b["Width"], let high = b["Height"], wide > 400, high > 300 else { continue }
            if wide * high > best.1 { best = (CGWindowID(n), wide * high) }
        }
        return best.0
    }

    private func startTimer() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 1.0 / 12.0, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func tick() {
        if let spare, ProcessInfo.processInfo.systemUptime >= spare.expires { discardSpare() }
        if captureRun != nil {
            guard captureRevision == DesktopControl.shared.revision, Date() <= hideAt,
                  (try? DesktopControl.shared.check()) != nil else { stop(); return }
        } else if !FocusPolicy.shared.canShowPanel || (Date() > hideAt && !Indicator.shared.isBusy) {
            stop()
            return
        }
        startCaptureIfNeeded()
        guard enabled, FocusPolicy.shared.canShowPanel else {
            if isOpen { dismiss() }
            return
        }
        guard isOpen || ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SAVE"] != nil else { return }
        if isOpen {
            syncCompact()
            if windowID == 0 { placeholder?.stringValue = "未找到可预览的窗口" }
        }
        guard let frame = capture?.latest() else {
            if isOpen && windowID != 0 && Date() >= nextStill { requestStill() }
            return
        }
        guard frame.capturedAt != lastDisplayed else { return }
        lastDisplayed = frame.capturedAt
        let cg = frame.image
        if let path = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SAVE"],
           let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: path), options: .atomic)
        }
        apply(NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height)))
    }

    // Never fall back to another window or the full desktop.
    private func requestStill() {
        guard !stillPending else { return }
        stillPending = true
        nextStill = Date().addingTimeInterval(1)
        let token = generation, wid = windowID, pid = ownerPID
        Task { @MainActor in
            defer { stillPending = false }
            let image = await Self.still(pid: pid, wid: wid)
            guard token == generation, isOpen, capture?.latest() == nil else { return }
            if let image {
                apply(NSImage(cgImage: image, size: NSSize(width: image.width, height: image.height)))
            } else {
                imageView?.image = nil
                placeholder?.isHidden = false
                placeholder?.stringValue = CGPreflightScreenCaptureAccess()
                    ? "窗口暂无画面，请检查是否最小化" : "请在系统设置中允许屏幕录制"
            }
        }
    }

    private static func still(pid: pid_t, wid: CGWindowID) async -> CGImage? {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false),
              let window = content.windows.first(where: {
                  $0.windowID == wid && $0.owningApplication?.processID == pid
              }) else { return nil }
        let cfg = SCStreamConfiguration()
        cfg.width = min(1000, max(2, Int(window.frame.width)))
        cfg.height = max(2, Int(CGFloat(cfg.width) * window.frame.height / max(1, window.frame.width)))
        cfg.showsCursor = false
        let filter = SCContentFilter(desktopIndependentWindow: window)
        guard let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg),
              previewHasContent(image) else { return nil }
        return image
    }

    private func startCaptureIfNeeded() {
        guard capture == nil, windowID != 0, Date() >= retryAfter else { return }
        let output = WindowFrameStream()
        let request = generation
        let wid = windowID
        let pid = ownerPID
        capture = output
        Task { @MainActor in
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard request == generation else { return }
                guard let window = content.windows.first(where: {
                    $0.windowID == wid && $0.owningApplication?.processID == pid
                }) else {
                    captureFailed(output)
                    return
                }
                let cfg = SCStreamConfiguration()
                let target = min(1800, max(2, window.frame.width * 2))
                cfg.width = Int(target)
                cfg.height = max(2, Int(target * window.frame.height / max(1, window.frame.width)))
                cfg.pixelFormat = kCVPixelFormatType_32BGRA
                cfg.scalesToFit = true
                cfg.showsCursor = false
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: captureRun == nil ? 12 : 24)
                cfg.queueDepth = 3
                let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window),
                                      configuration: cfg, delegate: output)
                try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
                try await stream.startCapture()
                guard request == generation else {
                    try? await stream.stopCapture()
                    return
                }
                self.stream = stream
                publishCapture((pid, wid, output))
            } catch {
                captureFailed(output)
            }
        }
    }

    private func publishCapture(_ capture: (pid: pid_t, window: CGWindowID, output: WindowFrameStream)?) {
        frameLock.lock()
        publishedCapture = capture
        publishedRun = capture == nil ? nil : captureRun
        publishedRevision = capture == nil ? nil : captureRevision
        frameLock.broadcast()
        frameLock.unlock()
    }

    private func discardSpare() {
        guard let old = spare else { return }
        spare = nil
        old.output.retire()
        Task { try? await old.stream.stopCapture() }
    }

    fileprivate func captureFailed(_ output: WindowFrameStream) {
        if spare?.output === output { discardSpare(); return }
        guard capture === output else { return }
        resetCapture()
        placeholder?.stringValue = "暂时无法获取窗口画面"
        retryAfter = Date().addingTimeInterval(2)
    }

    private func resetCapture() {
        discardSpare()
        generation += 1
        publishCapture(nil)
        capture?.retire()
        if let old = stream { Task { try? await old.stopCapture() } }
        stream = nil
        capture = nil
        retryAfter = .distantPast
        lastDisplayed = .invalid
        imageView?.image = nil
        placeholder?.stringValue = "正在连接画面…"
        placeholder?.isHidden = false
    }

    func actionFinished() {
        frameLock.lock()
        lastAction = CMClockGetTime(CMClockGetHostTimeClock())
        frameLock.unlock()
    }

    func scanFrame(pid: pid_t, window: CGWindowID, after: CMTime) -> CGImage? {
        frameLock.lock()
        defer { frameLock.unlock() }
        guard let current = publishedCapture, current.pid == pid, current.window == window,
              let frame = current.output.latest(), frame.capturedAt.isNumeric,
              frame.capturedAt > after else { return nil }
        return frame.image
    }

    fileprivate func disarmChanges(run:String) {
        frameLock.lock()
        defer { frameLock.unlock() }
        if publishedRun == "run:" + run { publishedCapture?.output.disarm() }
    }

    fileprivate func armChanges(token: Int, run: String, revision: Int, pid: pid_t,
                    window: CGWindowID, baseline: WindowFrameStream.Frame, continuous:Bool, target:CGPoint?) -> Int {
        frameLock.lock()
        guard let current = publishedCapture, current.pid == pid, current.window == window,
              publishedRun == "run:" + run, publishedRevision == revision else {
            frameLock.unlock()
            return 0
        }
        frameLock.unlock()
        return current.output.arm(token:token,baseline:baseline,continuous:continuous,target:target) ? token : 0
    }

    fileprivate func timing(_ frame:WindowFrameStream.Frame) -> [String:Int]? {
        guard frame.capturedAt.isNumeric, frame.stableSince.isNumeric else { return nil }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let age = CMTimeSubtract(now, frame.capturedAt).seconds
        let stable = CMTimeSubtract(now, frame.stableSince).seconds
        guard (0...60).contains(age), (0...86400).contains(stable) else { return nil }
        return ["seq":Int(clamping: frame.seq), "age_ms":Int(age*1000), "stable_ms":Int(stable*1000)]
    }

    func recentFrame(pid: pid_t, window: CGWindowID) -> CGImage? {
        recentSample(pid:pid,window:window)?.image
    }

    fileprivate func recentSample(pid: pid_t, window: CGWindowID) -> WindowFrameStream.Frame? {
        frameLock.lock()
        defer { frameLock.unlock() }
        guard let current = publishedCapture, current.pid == pid, current.window == window,
              let frame = current.output.latest(), frame.capturedAt.isNumeric,
              !lastAction.isValid || frame.capturedAt > lastAction else { return nil }
        return usableInitialFrame(frame.capturedAt, action: lastAction,
            now: CMClockGetTime(CMClockGetHostTimeClock())) ? frame : nil
    }

    /// 事件驱动变化帧 + 防抖稳定（Change + Quiet Settle）：
    /// 由 SCStream 回调直接唤醒，先等画面相对基线发生像素变化，再等待短防抖窗口内无进一步变化，
    /// 彻底替代固定 sleep，既不白等也不抓半渲染帧。
    fileprivate func settledBaseline(pid:pid_t, window:CGWindowID, first:WindowFrameStream.Frame,
                                    quietMs:Int, budgetMs:Int) -> (frame:WindowFrameStream.Frame,waitedMs:Int)? {
        frameLock.lock()
        let binding = publishedCapture
        frameLock.unlock()
        guard let binding, binding.pid == pid, binding.window == window else { return nil }
        let start = Date()
        let deadline = start.addingTimeInterval(Double(budgetMs)/1000)
        var current = first
        var quietUntil = start.addingTimeInterval(Double(quietMs)/1000)
        while Date() < min(quietUntil,deadline),
              let next = binding.output.waitNext(afterSeq:current.seq,until:min(quietUntil,deadline)) {
            guard next.streamID == first.streamID else { return nil }
            if desktopFrameChanged(current.sample,next.sample) {
                quietUntil = Date().addingTimeInterval(Double(quietMs)/1000)
            }
            current = next
        }
        frameLock.lock()
        defer { frameLock.unlock() }
        guard publishedCapture?.output === binding.output else { return nil }
        return (current,Int(Date().timeIntervalSince(start)*1000))
    }

    fileprivate func waitForChangedFrame(
        pid: pid_t,
        window: CGWindowID,
        timeoutMs: Int,
        settleMs: Int, previous: SceneSample? = nil
    ) -> (frame: WindowFrameStream.Frame, changed: Bool, waitedMs: Int)? {
        let start = Date()
        let deadline = start.addingTimeInterval(Double(max(50, timeoutMs)) / 1000.0)
        // 等待 publishedCapture 挂上该窗口（首次 attach 后异步起流）
        frameLock.lock()
        while publishedCapture?.pid != pid || publishedCapture?.window != window {
            if !frameLock.wait(until: deadline) { frameLock.unlock(); return nil }
        }
        let output = publishedCapture?.output
        let actionTime = lastAction
        frameLock.unlock()
        guard let stream = output else { return nil }

        // 基线帧：如果有动作前/当前帧则拿它做像素对比
        let baseline = stream.latest()
        var lastSeq: UInt64 = baseline?.seq ?? 0
        var latestFrame = baseline
        var changed = false
        if let previous, let current = baseline,
           !actionTime.isValid || (current.capturedAt.isNumeric && current.capturedAt > actionTime) {
            changed = desktopFrameChanged(previous, current.sample)
        } else if previous == nil, let current = baseline,
                  usableInitialFrame(current.capturedAt, action: actionTime, now: CMClockGetTime(CMClockGetHostTimeClock())) {
            // A first frame may already have arrived during stream startup.
            changed = true
        }

        // 阶段 1：事件驱动等待画面变化（或动作之后的第一帧）
        while !changed && Date() < deadline {
            guard let next = stream.waitNext(afterSeq: lastSeq, until: deadline) else {
                break
            }
            lastSeq = next.seq
            latestFrame = next
            let afterAction = !actionTime.isValid || (next.capturedAt.isNumeric && next.capturedAt > actionTime)
            if let sample = previous ?? baseline?.sample {
                if afterAction && desktopFrameChanged(sample, next.sample) {
                    changed = true
                    break
                }
            } else if afterAction {
                changed = true
                break
            }
        }

        // 阶段 2：检测到变化后做极短防抖（quiet settle），若动画/网页仍在渲染则吸收最新帧
        if changed, settleMs > 0 {
            let settleSec = Double(min(settleMs, 250)) / 1000.0
            while Date() < deadline {
                let quietUntil = min(deadline, Date().addingTimeInterval(settleSec))
                guard let next = stream.waitNext(afterSeq: lastSeq, until: quietUntil) else {
                    break // quiet 窗口内没有新变化 → 画面已稳定
                }
                lastSeq = next.seq
                let prev = latestFrame
                latestFrame = next
                if let p = prev, !desktopFrameChanged(p.sample, next.sample) {
                    break // 新帧像素已无变化 → 稳定
                }
            }
        }

        guard let finalFrame = latestFrame ?? stream.latest(),
              !actionTime.isValid || (finalFrame.capturedAt.isNumeric && finalFrame.capturedAt > actionTime)
        else { return nil }
        frameLock.lock()
        let stillBound = publishedCapture?.output === stream
        frameLock.unlock()
        guard stillBound else { return nil }
        let waitedMs = Int(Date().timeIntervalSince(start) * 1000.0)
        return (finalFrame, changed, waitedMs)
    }

    /// 标题栏那个「⤢」：一按放大到 720 宽，再按回到 340。
    private func toggleBig() {
        let big: CGFloat = 720
        let to = abs(width - big) < 1 ? 340 : big
        userResized = to > 360
        compacted = false
        // 收回小档时回到右下角原位，别留在屏幕中间。
        let backToCorner = to <= 360
        resize(to: to, title: appName.isEmpty ? "Laji 正在操作" : "Laji 正在操作 \(appName)")
        if backToCorner { show() }
    }

    private func syncCompact() {
        let want = InputGate.shared.isPaused
        // 用户自己拖过大小就听他的：暂停时只换标题，不再把小窗缩回去，
        // 不然他刚放大完一碰鼠标又弹回 196，等于白拖。
        let target: CGFloat
        if want { target = userResized ? userWidth : compactWidth } else { target = userWidth }
        guard abs(width - target) > 0.5 else {
            titleLabel?.stringValue = want ? "Laji 待命中"
                : (appName.isEmpty ? "Laji 正在操作" : "Laji 正在操作 \(appName)")
            return
        }
        resize(to: target,
               title: want ? "Laji 待命中"
                           : (appName.isEmpty ? "Laji 正在操作" : "Laji 正在操作 \(appName)"))
    }

    private func apply(_ image: NSImage) {
        imageView?.image = image
        placeholder?.isHidden = true
        guard image.size.width > 1, let panel else { return }
        lastRatio = image.size.height / image.size.width
        let wanted = width * lastRatio + barHeight
        guard abs(panel.frame.height - wanted) > 1.5 else { return }
        var f = panel.frame
        f.size.height = wanted
        panel.setFrame(f, display: true)          // 底边不动，往上长
        layout(wanted)
    }

    private func layout(_ h: CGFloat) {
        guard let box = panel?.contentView else { return }
        box.frame = NSRect(x: 0, y: 0, width: width, height: h)
        box.layer?.cornerRadius = 12
        box.subviews.first?.frame = NSRect(x: 0, y: h - barHeight, width: width, height: barHeight)
        let barView = box.subviews.first
        (barView?.subviews.first { $0 === zoomButton })?.frame.origin.x = width - 50
        (barView?.subviews.first { $0 === closeButton })?.frame.origin.x = width - 28
        grip?.frame = NSRect(x: width - 16, y: 3, width: 13, height: 13)
        imageView?.frame = NSRect(x: 0, y: 0, width: width, height: h - barHeight)
        placeholder?.frame = NSRect(x: 0, y: (h - barHeight) / 2 - 8, width: width, height: 16)
    }

    private func build() -> NSPanel {
        let h: CGFloat = width * 9 / 16 + barHeight
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: width, height: h),
                            styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.isMovableByWindowBackground = true
        // 模型截图和实时流均按目标窗口 ID 采集，系统截图可以包含预览。
        panel.sharingType = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SHARE"] == "0" ? .none : .readOnly

        let box = NSView(frame: NSRect(x: 0, y: 0, width: width, height: h))
        box.wantsLayer = true
        box.layer?.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 0.98).cgColor
        box.layer?.cornerRadius = 13
        box.layer?.masksToBounds = true
        box.layer?.borderWidth = 1
        box.layer?.borderColor = NSColor(calibratedWhite: 1, alpha: 0.10).cgColor

        let bar = NSView(frame: NSRect(x: 0, y: h - barHeight, width: width, height: barHeight))
        bar.wantsLayer = true
        bar.layer?.backgroundColor = NSColor(calibratedWhite: 0.13, alpha: 1).cgColor
        box.addSubview(bar)

        let dot = NSView(frame: NSRect(x: 11, y: 11, width: 6, height: 6))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3
        dot.layer?.backgroundColor = NSColor(calibratedRed: 0.30, green: 0.53, blue: 1.0, alpha: 1).cgColor
        bar.addSubview(dot)
        self.dot = dot

        let label = NSTextField(labelWithString: "Laji 正在操作")
        label.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        label.textColor = NSColor(calibratedWhite: 0.90, alpha: 1)
        label.frame = NSRect(x: 23, y: 6, width: width - 58, height: 16)
        bar.addSubview(label)
        titleLabel = label

        let zoom = HitView(frame: NSRect(x: width - 50, y: 5, width: 18, height: 18))
        zoom.wantsLayer = true
        zoom.layer?.cornerRadius = 9
        zoom.layer?.backgroundColor = NSColor(calibratedWhite: 1, alpha: 0.10).cgColor
        zoom.onClick = { [weak self] in self?.toggleBig() }
        let zg = NSTextField(labelWithString: "⤢")
        zg.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        zg.textColor = NSColor(calibratedWhite: 0.80, alpha: 1)
        zg.alignment = .center
        zg.frame = NSRect(x: 0, y: 0, width: 18, height: 16)
        zoom.addSubview(zg)
        bar.addSubview(zoom)
        self.zoomButton = zoom

        let close = HitView(frame: NSRect(x: width - 28, y: 5, width: 18, height: 18))
        close.wantsLayer = true
        close.layer?.cornerRadius = 9
        close.layer?.backgroundColor = NSColor(calibratedWhite: 1, alpha: 0.10).cgColor
        close.onClick = { [weak self] in self?.dismiss() }
        let x = NSTextField(labelWithString: "×")
        x.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        x.textColor = NSColor(calibratedWhite: 0.80, alpha: 1)
        x.alignment = .center
        x.frame = NSRect(x: 0, y: 0, width: 18, height: 17)
        close.addSubview(x)
        bar.addSubview(close)
        self.closeButton = close

        let grip = ResizeGrip(frame: NSRect(x: width - 16, y: 3, width: 13, height: 13))
        grip.wantsLayer = true
        grip.layer?.cornerRadius = 3
        grip.layer?.backgroundColor = NSColor(calibratedWhite: 1, alpha: 0.001).cgColor   // 看得见会挡画面，给个几乎透明的底
        grip.onDragEnd = { [weak self] in self?.dragging = false }
        grip.onDrag = { [weak self] total in
            guard let self else { return }
            if self.dragging == false { self.dragging = true; self.dragBaseWidth = self.width }
            self.userResized = true
            let w = min(max(self.dragBaseWidth + total, self.minWidth), self.maxWidth)
            self.resize(to: w, title: self.titleLabel?.stringValue ?? "Laji 正在操作")
        }
        box.addSubview(grip)
        self.grip = grip

        let iv = NSImageView(frame: NSRect(x: 0, y: 0, width: width, height: h - barHeight))
        iv.imageScaling = .scaleProportionallyUpOrDown
        iv.wantsLayer = true
        iv.layer?.backgroundColor = NSColor(calibratedWhite: 0.05, alpha: 1).cgColor
        box.addSubview(iv)
        imageView = iv
        // 抓手要压在画面之上，否则点击全被 imageView 吃掉（它铺满整个内容区）。
        box.addSubview(grip, positioned: .above, relativeTo: iv)

        let hint = NSTextField(labelWithString: "正在连接画面…")
        hint.font = NSFont.systemFont(ofSize: 11)
        hint.textColor = NSColor(calibratedWhite: 0.55, alpha: 1)
        hint.alignment = .center
        hint.frame = NSRect(x: 0, y: (h - barHeight) / 2 - 8, width: width, height: 16)
        box.addSubview(hint)
        placeholder = hint

        panel.contentView = box
        return panel
    }

    private func show() {
        if panel == nil { panel = build() }
        // 影子桌面一开，NSScreen.main 会变成那块看不见的屏——小窗就跟着躲进去了，
        // 用户眼前什么都没剩。固定挂在"不是影子屏"的那块上。
        let userScreen = NSScreen.screens.first { s in
            let n = s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
            return (n?.uint32Value ?? 0) != Shadow.shared.displayID
        } ?? NSScreen.main
        guard let panel, let screen = userScreen else { return }
        titleLabel?.stringValue = appName.isEmpty ? "Laji 正在操作" : "Laji 正在操作 \(appName)"
        let v = screen.visibleFrame
        panel.setFrameOrigin(NSPoint(x: v.maxX - panel.frame.width - 16,
                                     y: v.minY + 16))
        panel.orderFrontRegardless()
        refreshHitRect()
    }

    private func dismiss() {
        panel?.orderOut(nil)
        hitRect = .zero
        Indicator.shared.refresh()
    }

    func clearOtherTarget(pid: pid_t) {
        if ownerPID != pid && timer != nil { stop() }
    }

    func endCapture(pid: pid_t? = nil) {
        DispatchQueue.main.async {
            guard pid == nil || self.ownerPID == pid else { return }
            self.stop()
        }
    }

    func finishCapture(run: String) {
        // Revoke the published frame before acknowledging finish. The main
        // queue still owns all SCStream and AppKit teardown.
        frameLock.lock()
        let ending = publishedRun == run ? publishedCapture?.output : nil
        if ending != nil {
            publishedCapture = nil
            publishedRun = nil
            publishedRevision = nil
            frameLock.broadcast()
        }
        frameLock.unlock()
        ending?.retire()
        DispatchQueue.main.async {
            if self.captureRun == run { self.stop() }
        }
    }

    private func stop() {
        captureRun = nil
        captureRevision = nil
        timer?.invalidate()
        timer = nil
        resetCapture()
        windowID = 0
        if isOpen { dismiss() }
    }
}

func actionDescription(_ action: String, _ args: [String: Any], pid: pid_t? = nil) -> String {
    switch action {
    case "click", "click_at", "doubleclick", "rightclick":
        let verb = action == "doubleclick" ? "双击" : (action == "rightclick" ? "右键点击" : "点击")
        var name = args["name"] as? String ?? ""
        if let pid, let index = args["index"] as? Int {
            let id = args["snapshot"] as? String ?? snapshotFor(pid)?.id
            if let id, let snap = snapshots[id], snap.pid == pid, snap.elements.indices.contains(index) {
                name = snap.elements[index].name
            }
        }
        return name.isEmpty ? "正在\(verb)" : "正在\(verb)「\(clip(name, 28))」"
    case "navigate": return "正在打开网址"
    case "page_scan": return "正在逐屏浏览"
    case "type", "text", "type_return", "set_value", "setvalue": return "正在输入文字"
    case "key", "hotkey": return "正在使用快捷键"
    case "scroll": return "正在滚动"
    case "focus", "activate": return "正在切换窗口"
    case "enable": return "正在连接应用"
    default: return "正在操作"
    }
}

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 影子桌面
//
// 用户看到的问题：小窗里是他自己那块屏，鼠标动一下画面就跟着动——那是镜子，
// 不是"两台电脑"。这里给它在系统层面造一块看不见的屏，把窗口搬过去，
// 从此这人屏幕上没有那个窗，Laji 在里面干活，小窗只播那一块。
// ---------------------------------------------------------------------------

final class Shadow {
    static let shared = Shadow()
    private var saved: [pid_t: (CGPoint, CGSize)] = [:]
    private(set) var displayID: UInt32 = 0

    var active: Bool { displayID != 0 }

    /// 这个应用现在在影子屏里吗？在里面的窗口用户根本看不见，
    /// 所以"人一动就停"那条保护对它没有意义——两边本来就互不影响。
    func isInside(_ pid: pid_t) -> Bool { saved[pid] != nil }

    /// 同名应用可能开着好几个实例，其中一个是没有窗口的空壳。
    /// 按 pid 找不到窗口时，把这个应用的其它实例挨个看一遍。
    private func resolveWindowPid(_ pid: pid_t) -> (pid_t, Double, Double, Double, Double)? {
        var x = 0.0, y = 0.0, w = 0.0, h = 0.0
        if laji_shadow_frame(pid, &x, &y, &w, &h) == 0 { return (pid, x, y, w, h) }
        guard let me = NSRunningApplication(processIdentifier: pid) else { return nil }
        let twins = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != pid
                && ($0.bundleIdentifier != nil && $0.bundleIdentifier == me.bundleIdentifier
                    || $0.localizedName == me.localizedName)
        }
        for t in twins where laji_shadow_frame(t.processIdentifier, &x, &y, &w, &h) == 0 {
            return (t.processIdentifier, x, y, w, h)
        }
        return nil
    }

    func enter(pid: pid_t, width: UInt32 = 1440, height: UInt32 = 900) throws -> [String: Any] {
        // 先记原位，再造屏（造完屏窗口可能已经被系统按记忆搬走了）
        // 已经在里面了就只报状态：再走一遍会把"影子屏上的坐标"当成原位置记下来。
        if let old = saved[pid] {
            let b = displayID != 0 ? CGDisplayBounds(displayID) : .zero
            return ["shadow": true, "pid": Int(pid), "display": Int(displayID),
                    "bounds": [Int(b.origin.x), Int(b.origin.y), Int(b.size.width), Int(b.size.height)],
                    "restore_to": [old.0.x, old.0.y, old.1.width, old.1.height], "already": true]
        }
        guard let (pid, x, y, w, h) = resolveWindowPid(pid) else {
            throw DriverError("读不到这个应用的窗口位置：它可能没有窗口，或者不允许辅助功能访问。")
        }
        if displayID == 0 {
            let id = laji_shadow_create(width, height)
            guard id != 0 else { throw DriverError("造虚拟屏失败：系统拒绝了 CGVirtualDisplay。") }
            displayID = UInt32(id)
        }
        let rc = laji_shadow_move_in(pid, nil, nil, nil, nil)
        guard rc == 0 else { throw DriverError("把窗口搬进影子屏失败（代码 \(rc)）：这个应用可能不让改窗口位置。") }
        saved[pid] = (CGPoint(x: x, y: y), CGSize(width: w, height: h))
        persist()
        let b = CGDisplayBounds(displayID)
        return ["shadow": true, "pid": Int(pid), "display": Int(displayID),
                "bounds": [Int(b.origin.x), Int(b.origin.y), Int(b.size.width), Int(b.size.height)],
                "restore_to": [x, y, w, h]]
    }

    func leave(pid: pid_t) -> [String: Any] {
        var out: [String: Any] = ["shadow": false, "display": 0]
        if let old = saved[pid] {
            _ = laji_shadow_move_out(pid, Double(old.0.x), Double(old.0.y), Double(old.1.width), Double(old.1.height))
            out["restored_to"] = [old.0.x, old.0.y, old.1.width, old.1.height]
            saved.removeValue(forKey: pid)
        }
        if saved.isEmpty {
            laji_shadow_destroy()
            displayID = 0
        }
        persist()
        return out
    }

    func leaveAll(save: Bool = true) {
        for (pid, old) in saved {
            _ = laji_shadow_move_out(pid, Double(old.0.x), Double(old.0.y), Double(old.1.width), Double(old.1.height))
        }
        saved.removeAll()
        laji_shadow_destroy()
        displayID = 0
        if save { persist() }
    }

    /// 窗口在哪、原本在哪，落一份到临时目录：SIGKILL 之后靠它把人家窗口搬回去。
    private static var stateFile: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("laji-cu-shadow.json")
    }

    private func persist() {
        if saved.isEmpty {
            try? FileManager.default.removeItem(at: Self.stateFile)
            return
        }
        var rows: [[String: Double]] = []
        for (pid, old) in saved {
            rows.append(["pid": Double(pid), "x": Double(old.0.x), "y": Double(old.0.y),
                         "w": Double(old.1.width), "h": Double(old.1.height)])
        }
        let body: [String: Any] = ["items": rows]
        if let data = try? JSONSerialization.data(withJSONObject: body) {
            try? data.write(to: Self.stateFile)
        }
    }

    /// 启动时先救人：上一轮要是被 kill -9 了，窗口还挂在负坐标上。
    func recover() {
        guard let data = try? Data(contentsOf: Self.stateFile),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = obj["items"] as? [[String: Double]] else { return }
        for r in rows {
            guard let pid = r["pid"], kill(pid_t(pid), 0) == 0 else { continue }
            _ = laji_shadow_move_out(pid_t(pid), r["x"] ?? 200, r["y"] ?? 100, r["w"] ?? 0, r["h"] ?? 0)
        }
        try? FileManager.default.removeItem(at: Self.stateFile)
        NSLog("[shadow] 已把上一轮遗留的窗口搬回原位")
    }
}

// ---------------------------------------------------------------------------
// task op：任务上下文生命周期（R2-A）。
//   {"op":"task","action":"start","label":"A","pid":1234}
//   {"op":"task","action":"list"}
//   {"op":"task","action":"status","id":"..."}
//   {"op":"task","action":"stop|pause|resume","id":"..."}
// ---------------------------------------------------------------------------

/// 任务回包字典：在 state.dict 基础上补近 20 条动作的 p50 耗时（坞上不显示，需要时再查）。
private func taskDict(_ st: TaskState) -> [String: Any] {
    var d = st.dict
    let ms = ActionFeed.shared.recent(taskID: st.id, limit: 20).map { $0.ms }
    if let p50 = median(ms) { d["p50_ms"] = p50 }
    return d
}

private func median(_ xs: [Int]) -> Int? {
    guard !xs.isEmpty else { return nil }
    let s = xs.sorted()
    return s[s.count / 2]
}

/// 解析任务记录 id：优先独立键 `task` / `task_id`；兼容字符串 `id`（数字回执号不算）。
/// `id` 键同时被 fifo 回执号占用，传数字时 `as? String` 必然失败，不能再拿它当记录 id。
private func resolveTaskId(_ args: [String: Any]) -> String? {
    for key in ["task", "task_id"] {
        if let v = args[key] as? String, !v.isEmpty { return v }
    }
    if let v = args["id"] as? String, !v.isEmpty { return v }
    return nil
}

func opTask(_ args: [String: Any]) throws -> Any {
    let action = (args["action"] as? String ?? "list").lowercased()
    let fifo = ProcessInfo.processInfo.environment["LAJI_CU_FIFO"] ?? ""
    switch action {
    case "start":
        let label = args["label"] as? String ?? "task"
        let planTotal = args["plan_total"] as? Int ?? (args["plan_total"] as? Double).map { Int($0) }
        let state = try TaskRegistry.shared.start(label: label, app: args["app"] as? String,
                                                  pid: parsePid(args), fifoPath: fifo,
                                                  planTotal: planTotal)
        return ["task": state.dict]
    case "progress":
        guard let id = resolveTaskId(args) else { throw DriverError("progress 要给 id。") }
        let step = args["step"] as? Int ?? (args["step"] as? Double).map { Int($0) }
        let total = args["total"] as? Int ?? (args["total"] as? Double).map { Int($0) }
        let stepText = args["step_text"] as? String
        guard TaskRegistry.shared.task(id: id) != nil else {
            throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(id)。")
        }
        TaskRegistry.shared.setPlan(id: id, step: step, total: total)
        if let stepText { TaskRegistry.shared.setStepText(id: id, text: stepText) }
        var row: [String: Any] = ["id": id]
        row["step"] = step ?? NSNull()
        row["total"] = total ?? NSNull()
        row["step_text"] = stepText ?? NSNull()
        return ["progress": row]
    case "list":
        let snap = TaskRegistry.shared.snapshot()
        return ["tasks": snap.map { taskDict($0) },
                "count": snap.count,
                "running_count": snap.filter { $0.status == .running }.count,
                "paused_count": snap.filter { $0.status == .paused }.count,
                "failed_count": snap.filter { $0.status == .failed }.count,
                "waiting_count": snap.filter { $0.status == .waiting }.count]
    case "status":
        guard let id = resolveTaskId(args),
              let st = TaskRegistry.shared.task(id: id) else {
            throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(args["id"] ?? "")。")
        }
        return ["task": taskDict(st)]
    case "stop":
        guard let id = resolveTaskId(args) else { throw DriverError("stop 要给 id。") }
        try TaskRegistry.shared.stop(id)
        return ["stopped": id]
    case "pause":
        guard let id = resolveTaskId(args) else { throw DriverError("pause 要给 id。") }
        try TaskRegistry.shared.pause(id)
        return ["paused": id]
    case "resume":
        guard let id = resolveTaskId(args) else { throw DriverError("resume 要给 id。") }
        try TaskRegistry.shared.resume(id)
        return ["resumed": id]
    default:
        throw DriverError("不认识 task action \(action)。可用：start / list / status / stop / pause / resume")
    }
}

/// 接管视图注入：把坞/接管面板里的点击、打字、按键投递到指定任务的虚拟屏。
/// notify 档只走 AX / 直投 pid（不挪真光标、不抢前台）；只有 allow 档才合成真 HID 光标事件。
/// 回包与 audit.jsonl 各落一条 op="inject"，验收时回包与靶日志可互相核对。
func injectToTask(taskID: String, event: [String: Any]) throws -> [String: Any] {
    guard let rec = TaskRegistry.shared.recordFor(id: taskID) else {
        throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(taskID)。")
    }
    let pid = rec.state.pid
    guard !TaskRegistry.shared.isCancelled(id: taskID) else {
        throw TaskError(code: "E_TASK_STOPPED",
                        message: "task \(taskID) 已停止，注入被拒绝。",
                        payload: ["task_id": taskID])
    }
    guard !TaskRegistry.shared.isHumanTakeover(id: taskID) else {
        throw TaskError(code: "E_HUMAN_TAKEOVER",
                        message: "task \(taskID) 人正在接管，注入被拒绝；退出接管后恢复。",
                        payload: ["task_id": taskID])
    }
    let kind = (event["kind"] as? String ?? "click").lowercased()
    try beginDesktopAction(event, pid: pid, app: rec.state.appName, action: actionDescription(kind, event), taskID: taskID)
    let allowCursor = FocusPolicy.shared.canMoveCursor
    let started = Date()
    var point: CGPoint?
    var via = "ax"

    var out: [String: Any] = [
        "task": taskID, "pid": Int(pid), "kind": kind,
        "inject_tier": allowCursor ? "allow" : "notify",
    ]

    do {
        switch kind {
        case "click", "rightclick":
            guard let x = asDouble(event["x"]), let y = asDouble(event["y"]) else {
                throw DriverError("注入点击要给 x/y。")
            }
            point = CGPoint(x: x, y: y)
            try gateMainDisplay(pid, point!)
            if allowCursor {
                try clickAt(point!, button: kind == "rightclick" ? "right" : "left")
                via = "cursor"
            } else {
                guard try axPressAt(point!, pid: pid) else {
                    throw DriverError("notify 档 AX 注入：该坐标上没有可按下的元素（可能被遮挡）。",
                                      code: "ax_press_failed")
                }
                via = "ax"
            }
            out["via"] = via
            out["at"] = [x, y]
        case "type", "text":
            guard let text = event["text"] as? String, !text.isEmpty else {
                throw DriverError("注入打字要给 text。")
            }
            if allowCursor {
                try typeText(text)
                via = "hid"
            } else {
                try typeIntoPid(text, pid: pid)
                via = "pid"
            }
            out["via"] = via
            out["text"] = clip(text, 80)
        case "key":
            guard let chord = event["key"] as? String else {
                throw DriverError("注入按键要给 key。")
            }
            if allowCursor { try pressChord(chord) } else { try pressChordToPid(chord, pid: pid) }
            via = allowCursor ? "hid" : "pid"
            out["via"] = via
            out["key"] = chord
        default:
            throw DriverError("不认识的注入 kind \(kind)。可用：click / type / key")
        }

        let ms = Int(Date().timeIntervalSince(started) * 1000)
        ActionFeed.shared.record(TaskAction(
            ts: Date(), taskID: taskID, op: "inject", target: "\(kind) \(via)",
            channel: via, ok: true, errCode: nil, ms: ms,
            point: point, elementBounds: nil, app: "", pid: pid))
        return out
    } catch {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        let code: String?
        if let de = error as? DriverError { code = de.code }
        else if let te = error as? TaskError { code = te.code }
        else { code = nil }
        ActionFeed.shared.record(TaskAction(
            ts: Date(), taskID: taskID, op: "inject", target: kind,
            channel: via, ok: false, errCode: code ?? "E_ACTION_FAILED", ms: ms,
            point: point, elementBounds: nil, app: "", pid: pid))
        throw error
    }
}

/// 已由窗口绑定取代，勿启用：影子屏（shadow.m / CGVirtualDisplay 造屏 + 搬窗）整套旧路径
/// 保留在此文件与 shadow.m 中供回滚对照，新任务入口（task start）不再调用 Shadow.enter/leave。
func opShadow(_ args: [String: Any]) throws -> Any {
    let action = (args["action"] as? String ?? "status").lowercased()
    let app = findApp(args["app"] as? String)
    switch action {
    case "on", "enter":
        guard let app else { throw DriverError("要指定 app，比如 shadow action=on app=TextEdit。") }
        var out = try Shadow.shared.enter(pid: app.processIdentifier)
        out["app"] = app.localizedName ?? ""
        let real = pid_t(out["pid"] as? Int ?? Int(app.processIdentifier))
        Preview.shared.attach(pid: real, name: app.localizedName ?? "")
        return out
    case "off", "leave":
        guard let app else { throw DriverError("要指定 app。") }
        return Shadow.shared.leave(pid: app.processIdentifier)
    case "off_all", "clear":
        Shadow.shared.leaveAll()
        return ["shadow": false, "display": 0]
    default:
        return ["shadow": Shadow.shared.active, "display": Int(Shadow.shared.displayID)]
    }
}

/// 动作审计包装：成功 / 失败都落一条到 ActionFeed（失败带 errCode）。
func auditWrap(_ req: [String: Any], _ body: () throws -> Any) throws -> Any {
    let started = Date()
    let pid = auditPid(req)
    let taskID = pid.flatMap { TaskRegistry.shared.task(forPid: $0)?.id } ?? "default"
    let op = (req["op"] as? String) ?? ""
    let action = (req["action"] as? String) ?? ""
    let via = (req["via"] as? String)?.lowercased()
    let channel: String = op == "cdp" ? "cdp" : (via == "cursor" ? "cursor" : "ax")
    var point: CGPoint?
    if let x = req["x"] as? Double, let y = req["y"] as? Double { point = CGPoint(x: x, y: y) }
    let target: String
    if let idx = req["index"] { target = "index \(idx)" }
    else if let n = req["name"] as? String, !n.isEmpty { target = n }
    else { target = action }
    let recordOp = op == "write" ? action : op
    // 动作命中元素的矩形由动作实现写进 lastActedElementBounds；这里取一次即清，
    // 避免上一个动作的框串到下一个动作的审计里。
    defer { lastActedElementBounds = nil }

    do {
        let data = try body()
        let elementBounds = lastActedElementBounds
        if op == "write", ["click", "click_at", "doubleclick", "rightclick"].contains(action),
           let owner = (data as? [String: Any])?["pid"] as? Int,
           let center = point ?? elementBounds.map({ CGPoint(x: $0.midX, y: $0.midY) }) {
            Indicator.shared.highlight(pid: pid_t(owner), point: center)
        }
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        ActionFeed.shared.record(TaskAction(
            ts: Date(), taskID: taskID, op: recordOp, target: target, channel: channel,
            ok: true, errCode: nil, ms: ms, point: point, elementBounds: elementBounds,
            app: "", pid: pid ?? 0))
        if pid != nil { TaskRegistry.shared.bumpAction(id: taskID) }
        return data
    } catch {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        let rawCode: String?
        if let de = error as? DriverError { rawCode = de.code }
        else if let te = error as? TaskError { rawCode = te.code }
        else { rawCode = nil }
        // 失败审计行不允许 errCode=null：没带码的异常兜底 E_ACTION_FAILED，保证写法进审计。
        let errCode = rawCode ?? "E_ACTION_FAILED"
        ActionFeed.shared.record(TaskAction(
            ts: Date(), taskID: taskID, op: recordOp, target: target, channel: channel,
            ok: false, errCode: errCode, ms: ms, point: point, elementBounds: lastActedElementBounds,
            app: "", pid: pid ?? 0))
        throw error
    }
}

func actionState(_ result:[String:Any]) -> String {
    if result["verified"] as? Bool == true { return "verified" }
    return result["verified"] as? Bool == false ? "uncertain" : "dispatched"
}

#if CU_ISOLATED_RETEST
// This acceptance build must fail closed even when the launcher drops its environment.
private let testWindowRestriction: String? = ProcessInfo.processInfo.environment["LAJI_CU_TEST_WINDOW"] ?? ""
#else
private let testWindowRestriction = ProcessInfo.processInfo.environment["LAJI_CU_TEST_WINDOW"]
#endif

var hasTestWindowRestriction: Bool { testWindowRestriction != nil }
var missingTestWindowBinding: Bool {
    guard let raw = testWindowRestriction else { return false }
    return TestWindowScope(raw) == nil
}

private func observeTestWindow(_ pid: pid_t) -> TestWindowScope.Observation? {
    guard let app = NSRunningApplication(processIdentifier:pid), !app.isTerminated,
          let bundle = app.bundleIdentifier, bundle == "com.google.Chrome" else { return nil }
    let windows = frameWindows(pid)
    guard windows.count == 1, let front = windows.first,
          let id = front[kCGWindowNumber as String] as? Int,
          let title = front[kCGWindowName as String] as? String else { return nil }
    return .init(pid:app.processIdentifier, bundle:bundle, window:id, title:title, frontmost:isFrontmost(pid))
}

func dispatchOp(_ op: String, _ input: [String: Any]) throws -> Any {
    var req = input
    if let raw = testWindowRestriction, op != "finish" {
        if op == "status" {
            // Never construct opStatus: even a transient snapshot includes unrelated metadata.
            let state = DesktopControl.shared.state(.init(runID:input["run_id"] as? String, taskID:nil))
            return ["restricted":true, "version":VERSION, "ax_trusted":AXIsProcessTrusted(),
                    "screen_capture":CGPreflightScreenCaptureAccess(),
                    "paused":InputGate.shared.isPaused || state == .paused,
                    "stopped":state == .stopped] as [String:Any]
        }
        guard let scope = TestWindowScope(raw),
              let bound = scope.boundRequest(op,input,observe:observeTestWindow) else { throw targetMismatch() }
        if op == "ping" { return scope.receipt }
        req = bound
    }
    let target = DesktopControl.Target(runID: req["run_id"] as? String, taskID: nil)
    if ["read", "write", "cdp", "screenshot", "screen", "sequence", "watch"].contains(op) {
        try DesktopControl.shared.rejectStopped(target)
    }
    if let token = req["source_binding"] as? String, op != "finish" {
        guard let run = req["run_id"] as? String, let source = sourceBindings[run],
              source.token == token else { throw staleSource() }
        try source.validate()
    }
    switch op {
    case "finish":
        DesktopControl.shared.endRun(target.run)
        if let run = req["run_id"] as? String { clearInputGuard(run:run); sourceBindings.removeValue(forKey:run) }
        observedFrame = nil
        Preview.shared.finishCapture(run: target.run)
        if Indicator.started { Indicator.shared.endRun(target.run, confirm: req["confirm"] as? Bool ?? false) }
        return ["finished": true]
    case "sequence": return try opSequence(req)
    case "watch": return try opWatch(req)
    case "status", "ping":
        if op == "status", Indicator.started {
            Indicator.shared.note(target: target, pid: 0, app: "Laji · 电脑操作",
                                  action: AXIsProcessTrusted() ? "已检查桌面权限" : "请开启辅助功能权限")
            Indicator.shared.finished()
        }
        return opStatus(target)
    case "list_apps", "listapps", "apps":
        try beginDesktopAction(req, pid: 0, app: "Laji · 电脑操作", action: "正在查看应用列表")
        return try opListApps()
    case "get_app", "getapp":
        try beginDesktopAction(req, pid: 0, app: "Laji · 电脑操作", action: "正在查找应用")
        return try opGetApp(req)
    case "discover_tabs":
        return try auditWrap(req) { try opDiscoverTabs(req) }
    case "read":
        return try auditWrap(req) {
            try opRead(req, window: req["window"] as? Int ?? 0,
                       maxChars: req["max_chars"] as? Int ?? MAX_CHARS)
        }
    case "write":
        let result = try auditWrap(req) { try opWrite(req) }
        guard var receipt = result as? [String:Any] else { return result }
        receipt["action_state"] = actionState(receipt)
        if receipt["verified"] as? Bool == false { receipt["requires_readback"] = true }
        guard req["observe"] as? Bool == true,
              let pid = receipt["pid"] as? Int else { return receipt }
        var output = receipt
        let snapshotID = (output["target"] as? String)?.split(separator: ":").first.map(String.init)
        let prior = req["action"] as? String == "navigate" ? nil : snapshotID.flatMap { snapshots[$0] } ?? snapshotFor(pid_t(pid))
        let requestedWindow = req["window"] as? Int
        do {
            try DesktopControl.shared.check()
            output["observation"] = try opRead(["pid": pid], window: requestedWindow ?? 0,
                                              maxChars: req["max_chars"] as? Int ?? MAX_CHARS,
                                              preferredWindow: requestedWindow == nil ? prior?.windowElement : nil)
        } catch {
            // 动作已成功；回读失败不能让调用方误以为可以重发动作。
            output["observation_error"] = String(describing: error)
        }
        return output
    case "screenshot", "screen":
        return try auditWrap(req) { try opScreenshot(req) }
    case "frame":
        return try auditWrap(req) { try opFrame(req) }
    case "open", "launch":
        return try auditWrap(req) { try opOpen(req) }
    case "shadow":
        // 影子屏 / CGVirtualDisplay 旧路径已由窗口绑定取代，硬禁用：任何 shadow 调用直接拒，
        // 不再进入 Shadow.enter 造屏。旧代码保留仅作回滚对照，新入口不可达。
        throw DriverError("影子屏（虚拟屏）路径已禁用（E_DISABLED），任务走窗口绑定 + cua 回灌。", code: "E_DISABLED")
    case "cdp":
        return try auditWrap(req) { try opCdp(req) }
    case "task":
        return try opTask(req)
    case "inject":
        return try injectToTask(taskID: (req["id"] as? String) ?? (req["task"] as? String) ?? "", event: req)
    case "policy":
        return try opPolicy(req)
    case "resume", "continue":
        guard DesktopControl.shared.state(target) == .running else {
            throw DriverError("用户已暂停或停止桌面操作，不能通过工具恢复。", code: "E_USER_CONTROL")
        }
        InputGate.shared.resumeFromUser()
        if req["run_id"] == nil { clearInputGuard(run:"") }
        return ["paused": false]
    default:
        throw DriverError("不认识的 op \(op)。可用：status / list_apps / get_app / read / write / screenshot / shadow / cdp / task / policy / resume")
    }
}

func handle(_ req: [String: Any]) -> [String: Any] {
    defer {
        if DesktopControl.shared.finish(), Indicator.started { Indicator.shared.finished() }
    }
    let op = (req["op"] as? String ?? "").lowercased()
    do {
        let data = try dispatchOp(op, req)
        return ["id": req["id"] ?? 0, "ok": true, "data": data]
    } catch let e as TaskError {
        var out: [String: Any] = ["id": req["id"] ?? 0, "ok": false, "error": e.message, "code": e.code]
        if op == "write" { out["action_state"] = "failed" }
        for (k, v) in e.payload { out[k] = v }
        return out
    } catch let e as DriverError {
        var out: [String: Any] = ["id": req["id"] ?? 0, "ok": false, "error": e.message]
        if let code = e.code { out["code"] = code }
        if op == "write" {
            out["action_state"] = e.code == "E_WRITE_UNCERTAIN" ? "uncertain" : "failed"
        }
        return out
    } catch {
        return ["id": req["id"] ?? 0, "ok": false, "error": "\(error)"]
    }
}

/// 进程怎么死都不能把用户的窗口丢在一块不存在的屏上。
///
/// 分三层兜：
/// 1. 正常退出 → atexit；
/// 2. SIGTERM/SIGINT/SIGHUP → DispatchSourceSignal（`signal()` 里跑 Swift 是不安全的，
///    实测那条路会吞掉信号然后什么都不干，进程还赖着）；
/// 3. SIGKILL / 宿主崩 → 落一份状态文件，下次启动先把窗口搬回来。
func installShadowCleanup() {
    GeometryGuard.shared.start()

    // 未捕获 ObjC/Swift 异常：记名称 / 原因 / 栈回溯再退出，别留无 .ips 的静默死亡。
    NSSetUncaughtExceptionHandler { exc in
        cuLog("uncaught exception: \(exc.name.rawValue) reason=\(exc.reason ?? "nil")")
        cuLog("stack:\n" + Thread.callStackSymbols.joined(separator: "\n"))
    }

    atexit {
        cuLog("atexit: process exiting normally")
        Shadow.shared.leaveAll(save: true)
        TaskRegistry.shared.stopAll()
        MonitorDock.shared.teardownPanels()
    }

    // 独立串行队列：headless（LAJI_CU_UI=0）时主线程卡在 readLine()，main 队列根本不泵，
    // 信号 handler 挂 .main 永远跑不到；挂独立队列才能在阻塞的读循环之外被派发。
    let signalQueue = DispatchQueue(label: "laji-cu-signal")
    var cleaned = false
    let signalName: (Int32) -> String = { sig in
        switch sig {
        case SIGTERM: return "SIGTERM"
        case SIGINT: return "SIGINT"
        case SIGHUP: return "SIGHUP"
        default: return "SIG\(sig)"
        }
    }
    let cleanup: (Int32) -> Void = { sig in
        cuLog("received \(signalName(sig)); stack:\n" + Thread.callStackSymbols.joined(separator: "\n"))
        if !cleaned {
            cleaned = true
            TaskRegistry.shared.stopAll()
            Shadow.shared.leaveAll(save: true)
            MonitorDock.shared.teardownPanels()
        }
        exit(0)
    }
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        let src = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
        src.setEventHandler(handler: { cleanup(sig) })
        src.resume()
        shadowSignalSources.append(src)
        signal(sig, SIG_IGN)          // 交给 dispatch source，别再让默认处理插一脚
    }
}

/// 启动前看门狗：pidfile 里记着旧 pid，但进程已不在 → 打 `instance_died`，不静默吞掉。
func watchForDeadInstance(pidfile: String?) {
    guard let pidfile, !pidfile.isEmpty,
          let raw = try? String(contentsOfFile: pidfile, encoding: .utf8),
          let oldPid = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
          oldPid > 0 else { return }
    if kill(oldPid, 0) == -1 && errno == ESRCH {
        cuLog("instance_died: pid \(oldPid) recorded in \(pidfile) is no longer alive before this start")
    } else if kill(oldPid, 0) == 0 {
        cuLog("instance_warning: pid \(oldPid) from pidfile still alive; UI 锁会决定是否降级")
    }
}

var shadowSignalSources: [DispatchSourceSignal] = []

private let responseLock = NSLock()
func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes]),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    responseLock.lock()
    defer { responseLock.unlock() }
    FileHandle.standardOutput.write(line.data(using: .utf8)!)
}

/// stdin 上的 JSONL 请求循环。跑在后台线程——主线程被 NSApplication 占着。
func inputLoop() {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            emit(["id": 0, "ok": false, "error": "请求不是合法 JSON：\(clip(trimmed, 120))"])
            continue
        }
        emit(handle(req))
    }
    // stdin 关了＝宿主不要我们了。先把菜单栏图标收掉再退，别留个孤儿。
    DispatchQueue.main.async { exit(0) }
}
