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
    let role: String
    let name: String
    let value: String?
}

final class Snapshot {
    let id: String
    let pid: pid_t
    let window: Int
    let windowElement: AXUIElement
    var elements: [ObservedControl] = []
    var rows: [String] = []

    init(id: String, pid: pid_t, window: Int, windowElement: AXUIElement) {
        self.id = id
        self.pid = pid
        self.window = window
        self.windowElement = windowElement
    }
}

var snapshots: [String: Snapshot] = [:]
var snapshotOrder: [String] = []
var snapshotSeq = 0
var lastSnapshotId: String?

func newSnapshot(pid: pid_t, window: Int, windowElement: AXUIElement) -> Snapshot {
    snapshotSeq += 1
    let id = "s\(snapshotSeq)"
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
    if let hit = apps.first(where: { ($0.bundleIdentifier ?? "").lowercased() == lower }) {
        return hit
    }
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

/// 最近一次通过 op=open 启动的目标应用，用于模型在后续 read/screenshot/write 漏传 app、
/// 且用户切回 Laji 看进度导致前台变成宿主 Electron 时，自动粘滞到真正打开的目标应用。
var lastOpenedApp: String?
var lastOpenedAt: Double = 0

func resolveTarget(pidArg: pid_t?, appQuery: String?, allowFrontmost: Bool) throws -> ResolvedTarget {
    if let pid = pidArg {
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
            guard pidAlive(v) else {
                throw DriverError("查询 \(q) 被当作 pid，但进程 \(v) 已不在运行。", code: "target_not_found")
            }
            let app = NSRunningApplication(processIdentifier: v)
            return ResolvedTarget(pid: v, app: app,
                                  name: app?.localizedName ?? "pid \(v)", source: "app-pid")
        }
        guard let app = findApp(q) else {
            throw DriverError("没找到 \(q)。按名字 / bundle 查「\(q)」在运行进程里无匹配；先用 list_apps 核对，或直接给 pid。",
                               code: "target_not_found")
        }
        return ResolvedTarget(pid: app.processIdentifier, app: app,
                              name: app.localizedName ?? q, source: "app")
    }
    guard allowFrontmost, let front = NSWorkspace.shared.frontmostApplication else {
        throw DriverError("要指定 pid 或 app；当前也读不到前台应用。", code: "target_not_found")
    }
    let frontName = (front.localizedName ?? "").lowercased()
    let frontBundle = (front.bundleIdentifier ?? "").lowercased()
    let frontIsHostLaji = frontName == "electron" || frontName == "laji"
        || frontBundle.contains("com.github.electron") || frontBundle.contains("laji")
    if frontIsHostLaji,
       let recent = lastOpenedApp,
       (ProcessInfo.processInfo.systemUptime - lastOpenedAt) < 120.0,
       let opened = findApp(recent) {
        return ResolvedTarget(pid: opened.processIdentifier, app: opened,
                              name: opened.localizedName ?? recent, source: "last-opened")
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
    return axString(el, kAXValueAttribute as String)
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

func readFocusedValue(pid: pid_t) -> String? {
    guard let f = axCopy(axApp(pid), kAXFocusedUIElementAttribute as String) else { return nil }
    return axString(f as! AXUIElement, kAXValueAttribute as String)
}

/// 坐标处最上层窗口的 owner pid（CGWindowList 按从顶到底排序）。读不到返回 nil。
func topmostOwnerPid(at point: CGPoint) -> pid_t? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else { return nil }
    for w in list {
        guard let bounds = w[kCGWindowBounds as String] as? [String: CGFloat],
              let x = bounds["X"], let y = bounds["Y"],
              let wd = bounds["Width"], let ht = bounds["Height"],
              wd > 0, ht > 0 else { continue }
        let rect = CGRect(x: x, y: y, width: wd, height: ht)
        guard rect.contains(point) else { continue }
        return w[kCGWindowOwnerPID as String] as? pid_t
    }
    return nil
}

/// 隔离口径：驱动不主动 activate / 抬窗 / 抢前台。这里只做「目标是否已是前台」的判定，
/// 前台需求路径（cursor 点击、HID 键盘/按键/滚动）在目标非前台时直接拒绝，由调用方报错。
func frontAppName() -> String {
    let f = NSWorkspace.shared.frontmostApplication
    return "\(f?.localizedName ?? "")（pid=\(f?.processIdentifier ?? -1)）"
}

func axApp(_ pid: pid_t) -> AXUIElement {
    AXUIElementCreateApplication(pid)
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

func label(_ el: AXUIElement) -> (role: String, name: String, value: String?) {
    let role = axString(el, kAXRoleAttribute as String) ?? "AXUnknown"
    var name = axString(el, kAXTitleAttribute as String) ?? ""
    if name.isEmpty { name = axString(el, kAXDescriptionAttribute as String) ?? "" }
    // 刻意不回退到 AXIdentifier：AppKit 控件的 identifier 长成 `_NS:29`，
    // 对模型毫无信息量，却会挤掉真正该出现的那一行。
    if name.hasPrefix("_NS:") { name = "" }
    var value = axString(el, kAXValueAttribute as String)
    if let v = value, v.trimmingCharacters(in: .whitespaces).isEmpty { value = nil }
    return (role, name, value)
}

func walk(_ el: AXUIElement, depth: Int, snap: Snapshot, nodes: inout Int,
          chars: inout Int, truncated: inout Bool, indent: String, limit: Int) throws {
    try DesktopControl.shared.check()
    if nodes >= MAX_NODES || chars >= limit || depth > MAX_DEPTH {
        if !truncated { truncated = true }
        return
    }
    nodes += 1

    let (role, name, value) = label(el)
    let kids = axChildren(el)
    let acts = axActions(el)
    let interactive = INTERACTIVE.contains(role)
    let clickable = acts.contains(kAXPressAction as String) || acts.contains("AXConfirm")

    // 只留下「有名字」或「能点」的节点。容器（pane/group/scrollArea）不带名字时
    // 整层塌掉，只保留缩进语义——UIA 那套动辄 78k 字符的树就是这么来的。
    if !name.isEmpty || interactive || clickable || value != nil {
        var line = "\(indent)[\(snap.elements.count)] \(shortRole(role))"
        if !name.isEmpty { line += " \"\(clip(name))\" " }
        if let v = value, !v.isEmpty { line += " value=\"\(clip(v))\" " }
        if clickable && !acts.contains(kAXPressAction as String) { line += " [\(acts.prefix(2).joined(separator: "/"))]" }
        if line.count + chars < limit {
            snap.elements.append(ObservedControl(element: el, role: role, name: name, value: value))
            snap.rows.append(line.trimmingCharacters(in: .whitespaces))
            chars += line.count + 1
        } else {
            truncated = true
            chars = limit
            return
        }
    }

    for kid in kids {
        try walk(kid, depth: depth + 1, snap: snap, nodes: &nodes, chars: &chars,
             truncated: &truncated, indent: indent + "  ", limit: limit)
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
    "comma": 43, "period": 47, "slash": 44, "semicolon": 41, "quote": 39,
    "leftbracket": 33, "rightbracket": 30, "backslash": 42, "grave": 50,
]

func typeText(_ text: String) throws {
    let src = CGEventSource(stateID: .hidSystemState)
    let units = Array(text.utf16)
    var i = 0
    while i < units.count {
        try DesktopControl.shared.check()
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

func pressChord(_ chord: String) throws {
    var flags: CGEventFlags = []
    var key: String?
    for raw in chord.split(separator: "+") {
        let part = raw.trimmingCharacters(in: .whitespaces).lowercased()
        switch part {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "opt", "option", "alt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: key = part
        }
    }
    guard let name = key, let code = KEYCODES[name] else {
        throw DriverError("不认识的按键 \(chord)。可用：cmd/shift/opt/ctrl + 单字母/数字，或 return/tab/esc/space/delete/left/right/up/down/f1…f12")
    }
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
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
}

/// 和弦直投指定进程（direct 策略）：不走 HID 前台投递，不抢焦点。
func pressChordToPid(_ chord: String, pid: pid_t) throws {
    var flags: CGEventFlags = []
    var key: String?
    for raw in chord.split(separator: "+") {
        let part = raw.trimmingCharacters(in: .whitespaces).lowercased()
        switch part {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "opt", "option", "alt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: key = part
        }
    }
    guard let name = key, let code = KEYCODES[name] else {
        throw DriverError("不认识的按键 \(chord)。可用：cmd/shift/opt/ctrl + 单字母/数字，或 return/tab/esc/space/delete/left/right/up/down/f1…f12")
    }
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
    down.postToPid(pid)
    usleep(20_000)
    up.postToPid(pid)
}

func clickAt(_ p: CGPoint, button: String) throws {
    let src = CGEventSource(stateID: .hidSystemState)
    let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton) =
        button == "right" ? (.rightMouseDown, .rightMouseUp, .right)
        : (button == "middle" ? (.otherMouseDown, .otherMouseUp, .center) : (.leftMouseDown, .leftMouseUp, .left))
    for (type, pause) in [(CGEventType.mouseMoved, 0), (downType, 15_000), (upType, 25_000)] {
        let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: cgButton)
        ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        if type != upType { try DesktopControl.shared.check() }
        ev?.post(tap: .cghidEventTap)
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
    return [
        "version": VERSION,
        "ax_trusted": AXIsProcessTrusted(),
        "screen_capture": CGPreflightScreenCaptureAccess(),
        "os": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
        "snapshots": snapshotOrder,
        "paused": InputGate.shared.isPaused || DesktopControl.shared.state(target) == .paused,
        "desktop_control": DesktopControl.shared.state(target).rawValue,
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

func opGetApp(_ args: [String: Any]) throws -> Any {
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    let windows = axWindows(axApp(pid)).map { windowDesc($0) }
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
    let wins = axWindows(axApp(pid))
    guard !wins.isEmpty else {
        throw DriverError("\(target.name) 没有可读窗口（可能最小化或还没加载完）。")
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
    let budget = max(1_200, min(maxChars, MAX_CHARS))
    var nodes = 0
    var chars = 0
    var truncated = false
    do {
        try walk(win, depth: 0, snap: snap, nodes: &nodes, chars: &chars,
                 truncated: &truncated, indent: "", limit: budget)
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
        "nodes": nodes,
        "rows": snap.rows.count,
        "truncated": truncated,
        "text": text,
    ]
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
        if AXUIElementPerformAction(el, action as CFString) == .success {
            lastActedElementBounds = axFrame(el)
            return true
        }
    }
    return false
}

func validateObservedControl(_ control: ObservedControl, in snap: Snapshot, pid: pid_t) throws -> AXUIElement {
    let stale = DriverError("快照 \(snap.id) 的目标窗口或控件已变化。请重新 read，再使用新快照里的控件。",
                            code: "stale_control")
    guard snap.pid == pid,
          axWindows(axApp(pid)).contains(where: { CFEqual($0, snap.windowElement) }) else {
        throw stale
    }
    let element = control.element
    if let window = axCopy(element, kAXWindowAttribute as String), !CFEqual(window, snap.windowElement) {
        throw stale
    }
    let current = label(element)
    guard current.role != "AXUnknown", current.role == control.role, current.name == control.name,
          !control.name.isEmpty || current.value == control.value else {
        throw stale
    }
    return element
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
        return (try validateObservedControl(snap.elements[idx], in: snap, pid: pid), "\(snap.id):\(idx)")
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
    for (i, control) in snap.elements.enumerated() {
        let r = control.role
        let n = control.name
        let roleOk = role.isEmpty || shortRole(r).lowercased() == role || r.lowercased() == role
        let nameOk = name.isEmpty || n.contains(name)
        if roleOk && nameOk {
            return (try validateObservedControl(control, in: snap, pid: pid), "\(snap.id):\(i)")
        }
    }
    throw DriverError("在 \(snap.id) 里没找到 role=\(role.isEmpty ? "*" : role) name=\(name)。先 read 看当前界面。")
}

/// 该动作是否抢全局资源（受全局人接管暂停约束）：cursor 点击、HID 键盘注入、activate、scroll。
/// AX 元素动作、CDP、postToPid 直投不抢前台，不算全局资源。
func isGlobalResource(action: String, args: [String: Any], kbPolicy: String) -> Bool {
    switch action {
    case "focus", "activate", "scroll": return true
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

/// 审批弹窗钩子：由 MonitorDock 启动时挂上；headless / 自测下为 nil，按本次放行不挂起。
/// 返回 nil 视同「允许一次」。
var approvalPrompt: ((_ key: String, _ name: String) -> ApprovalDecision?)?

/// app 审批闸门：白名单 always 放行；denied 拒绝；未审批弹一次审批浮层。
func ensureApproval(app: NSRunningApplication?, name: String) throws {
    let key = app?.bundleIdentifier?.isEmpty == false ? app!.bundleIdentifier! : name
    let policy = FocusPolicy.shared
    if let d = policy.approval(forKey: key) {
        if d == .denied {
            throw TaskError(code: "E_APP_DENIED",
                            message: "已拒绝 \(name) 的操作授权；在坞齿轮里可恢复。",
                            payload: ["app": key])
        }
        return
    }
    // 无 UI（headless / 自测）不弹审批，按本次放行，避免回归挂起。
    guard MonitorDock.started, let cb = approvalPrompt else { return }
    let decision = cb(key, name) ?? .once
    policy.setApproval(decision, forKey: key)
    if decision == .denied {
        throw TaskError(code: "E_APP_DENIED",
                        message: "本次拒绝了 \(name) 的操作授权。",
                        payload: ["app": key])
    }
}

/// 审计用 pid 解析：显式 pid > app 名/bundle 查活进程；查不到返回 nil。
func auditPid(_ args: [String: Any]) -> pid_t? {
    if let p = parsePid(args) { return p }
    if let q = args["app"] as? String, !q.isEmpty { return findApp(q)?.processIdentifier }
    return nil
}

func focusApp(_ app: NSRunningApplication) {
    if #available(macOS 14.0, *) {
        app.activate()
    } else {
        app.activate(options: [.activateIgnoringOtherApps])
    }
    // 等它真的到前台再动手。`activate()` 是异步的，Electron 应用还会把激活后的
    // 第一次点击吃掉当作「切窗口」——不等这一步，第一次 click_at 必然无声无息地消失。
    let deadline = Date().addingTimeInterval(0.6)
    while Date() < deadline {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
            break
        }
        usleep(15_000)
    }
    usleep(60_000)
}

func opWrite(_ args: [String: Any]) throws -> Any {
    try requireTrusted()
    let action = (args["action"] as? String ?? "click").lowercased()
    defer { Preview.shared.actionFinished() }

    // 统一目标解析：显式 pid > app > 缺省退前台；给了却找不到直接报错，不退化成前台。
    let pidArg = parsePid(args)
    let target = try resolveTarget(pidArg: pidArg, appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    try beginDesktopAction(args, pid: pid, app: target.name, action: actionDescription(action, args, pid: pid))
    try ensureApproval(app: target.app, name: target.name)
    try DesktopControl.shared.check()

    // direct（默认）：postToPid 定向投递，不抢焦点、不换前台；
    // activate：先激活目标等一小段，再走 HID typeText。
    let kbPolicy = ((args["keyboard_policy"] as? String) ?? "direct").lowercased()
    let via = (args["via"] as? String)?.lowercased()

    // 打扰档位闸门：none/notify 档下 focus/activate、via=cursor、全局 scroll 等需要
    // 全局资源的路径在这里统一过闸，不抬窗、不发真光标事件；抛 E_FOCUS_REQUIRED。
    try PolicyGate.check(action: action, via: via, keyboardPolicy: kbPolicy)

    // 动作前窗口归位校验：目标窗口 frame 与任务屏 bound 不相交 → 先搬；搬不动报错。
    try ensureOnTaskScreen(pid: pid)

    // 暂停闸门分级（不一刀切）：
    //   - 任务暂停：本任务所有动作拦，其它任务不受影响；
    //   - 全局人接管：只拦抢全局资源的动作（cursor 点击 / HID 键盘 / activate / scroll），
    //     AX 元素动作、CDP、影子屏内直投不抢前台，照常放行。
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
    let globalResource = isGlobalResource(action: action, args: args, kbPolicy: kbPolicy)
    if InputGate.shared.isPaused, (args["force"] as? Bool) != true, globalResource {
        throw DriverError("""
        user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有点。等你点了浮层上的「继续」再发一次；确实要我盖上去就传 force=true。
        """)
    }
    // 自己动手的这段时间里，别把自己挪光标带出来的事件当成「人接管」。
    InputGate.shared.ignore(for: 0.6)

    try DesktopControl.shared.check()
    Preview.shared.attach(pid: pid, name: target.name, window: taskRec?.state.windowID)

    switch action {
    case "focus", "activate":
        try DesktopControl.shared.check()
        if let app = target.app {
            focusApp(app)
        } else if let app = NSRunningApplication(processIdentifier: pid) {
            focusApp(app)
        }
        return ["action": "focus", "pid": Int(pid), "app": target.name,
                "frontmost": isFrontmost(pid)]

    case "key", "hotkey":
        guard let chord = args["key"] as? String else { throw DriverError("key 动作要给 key，例如 cmd+s。") }
        if kbPolicy == "activate" {
            // 隔离口径：activate 策略需要先抢前台，驱动不主动激活；目标已是前台才放行。
            guard isFrontmost(pid) else {
                throw DriverError("""
                keyboard_policy=activate 需要先激活目标前台；按工作区隔离口径，驱动不主动 activate/抢前台。\
                目标 pid=\(pid)（\(target.name)）当前非前台（前台 \(frontAppName())）。先用显式 focus 动作切到目标，\
                或用默认 direct 定向投递。
                """, code: "activate_rejected_isolation")
            }
            try pressChord(chord)
            return ["action": "key", "key": chord, "via": "activate", "pid": Int(pid)]
        }
        try pressChordToPid(chord, pid: pid)
        return ["action": "key", "key": chord, "via": "pid", "pid": Int(pid)]

    case "navigate", "type_return":
        guard args["window"] == nil, args["index"] == nil, args["name"] == nil else {
            throw DriverError("Chrome 导航仅针对当前前台窗口，不能指定其他控件或窗口。")
        }
        return try chromeNavigate(pid, text: args["text"] as? String ?? "", select: action == "navigate")
    case "switch_tab":
        let rawQ = ((args["text"] as? String) ?? (args["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawQ.isEmpty else { throw DriverError("switch_tab 要给 text 或 name（标签页标题关键词）。") }
        let appEl = axApp(pid)
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        guard let win = axWindows(appEl).first else {
            throw DriverError("\(target.name) 没有可读窗口。")
        }
        var queue: [AXUIElement] = [win]
        var head = 0
        var visited = 0
        var matched: AXUIElement?
        var matchedTitle = ""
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
        guard let tabEl = matched else {
            throw DriverError("未找到标题包含「\(rawQ)」的标签页。")
        }
        try DesktopControl.shared.check()
        if !isFrontmost(pid), FocusPolicy.shared.level != .none,
           let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
            focusApp(app)
            usleep(120_000)
        }
        let err = AXUIElementPerformAction(tabEl, kAXPressAction as CFString)
        if err != .success, let p = center(tabEl) {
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
        let before = readElementValue(element) ?? readFocusedValue(pid: pid)

        let route: String
        // 若目标已在前台，优先走 HID typeText（兼容 Electron/Chromium 中文与富文本 contenteditable）；
        // 后台时走 direct postToPid，不抢焦点。
        if kbPolicy == "activate" || isFrontmost(pid) {
            if kbPolicy == "activate" && !isFrontmost(pid) {
                if FocusPolicy.shared.level != .none,
                   let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
                    focusApp(app)
                    let deadline = ProcessInfo.processInfo.systemUptime + 0.3
                    while ProcessInfo.processInfo.systemUptime < deadline && !isFrontmost(pid) {
                        usleep(20_000)
                    }
                }
            }
            if let el = element {
                try DesktopControl.shared.check()
                AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                usleep(40_000)
            }
            try typeText(text)
            route = "hid"
        } else {
            // direct（后台）：直投 pid，不抢前台。
            if let el = element {
                try DesktopControl.shared.check()
                AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                usleep(40_000)
            }
            try typeIntoPid(text, pid: pid)
            route = "pid"
        }

        // 回读校验：对原生 AX 输入框做短回读；对于不暴露 AXValue 的富文本/Electron 输入框（before == nil 且走 HID 前台注入），
        // 不因回读不到而误报错或死等 400ms。
        func currentValue() -> String? {
            readElementValue(element) ?? readFocusedValue(pid: pid)
        }
        var after = currentValue()
        if route == "pid" || before != nil {
            let deadline = Date().addingTimeInterval(route == "hid" ? 0.15 : 0.35)
            while Date() < deadline {
                let changed: Bool
                if let before, let after { changed = after != before }
                else { changed = after != nil }
                if changed { break }
                usleep(30_000)
                after = currentValue()
            }
        }
        let added: Int
        let verified: Bool
        if let before, let after {
            added = max(0, after.count - before.count)
            verified = after != before
        } else if let after {
            added = after.count
            verified = true
        } else if route == "hid" && isFrontmost(pid) {
            // 前台 HID 注入到了不暴露 AXValue 的富文本/网页编辑器，视为已下发。
            added = text.count
            verified = true
        } else {
            added = 0
            verified = false
        }

        if !verified {
            throw DriverError("""
            输入未被目标接受（pid=\(pid)，\(target.name)，via=\(route)）：回读不到新增字符。\
            direct 路径下目标窗口可能不是 key window，或该进程不吃 postToPid；\
            若目标已是前台可试 keyboard_policy=activate，否则先显式 focus 切到目标。未打到前台应用。
            """, code: "type_unverified")
        }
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
        guard err == .success else {
            throw DriverError("设值失败（AXError \(err.rawValue)）。这个控件可能只读，改用 type。")
        }
        return ["action": "set_value", "target": token, "pid": Int(pid), "value": clip(text)]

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
            focusApp(app)
            let deadline = ProcessInfo.processInfo.systemUptime + 0.3
            while ProcessInfo.processInfo.systemUptime < deadline && !isFrontmost(pid) {
                usleep(20_000)
            }
        }
        let dy = args["dy"] as? Int ?? -300
        let dx = args["dx"] as? Int ?? 0
        try DesktopControl.shared.check()
        if let sx = asDouble(args["x"]), let sy = asDouble(args["y"]) {
            moveMouse(to: CGPoint(x: sx, y: sy))
            usleep(25_000)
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
            focusApp(app)
            let deadline = ProcessInfo.processInfo.systemUptime + 0.3
            while ProcessInfo.processInfo.systemUptime < deadline && !isFrontmost(pid) {
                usleep(20_000)
            }
        }
        try DesktopControl.shared.check()
        moveMouse(to: point)
        return ["action": "hover", "at": [x, y], "pid": Int(pid)]

    case "click", "doubleclick", "rightclick", "click_at":
        if action == "click_at" || (args["x"] != nil && args["y"] != nil && args["index"] == nil && args["name"] == nil) {
            guard let x = args["x"] as? Double, let y = args["y"] as? Double else {
                throw DriverError("click_at 要给 x/y（屏幕坐标）。")
            }
            let point = CGPoint(x: x, y: y)
            try gateMainDisplay(pid, point)
            let via = (args["via"] as? String ?? "auto").lowercased()
            if via == "cursor" {
                if !isFrontmost(pid), FocusPolicy.shared.level != .none,
                   let app = target.app ?? NSRunningApplication(processIdentifier: pid) {
                    focusApp(app)
                    let deadline = ProcessInfo.processInfo.systemUptime + 0.3
                    while ProcessInfo.processInfo.systemUptime < deadline && !isFrontmost(pid) {
                        usleep(20_000)
                    }
                }
                if action == "doubleclick" {
                    try clickAt(point, button: "left")
                    usleep(80_000)
                    try clickAt(point, button: "left")
                } else {
                    try clickAt(point, button: action == "rightclick" ? "right" : "left")
                }
                return ["action": action, "at": [x, y], "via": "cursor", "pid": Int(pid)]
            }
            // via=ax / auto：只走 AX 坐标命中，不碰真实光标；命不中如实报错。
            if action != "rightclick", try axPressAt(point, pid: pid) {
                return ["action": action, "at": [x, y], "via": "ax", "pid": Int(pid)]
            }
            throw DriverError("这个坐标上没能按下去：目标应用没暴露无障碍元素（Electron 关着无障碍时常见），或者这位置本来就没有可点的元素。改用 via=cursor 会挪光标真点。",
                              code: "ax_press_failed")
        }
        let (el, token) = try resolveElement(args, pid: pid)
        lastActedElementBounds = axFrame(el)
        if action == "click" {
            // 先试语义动作 AXPress：不抢焦点、不依赖坐标，Electron / 原生控件都吃。
            try DesktopControl.shared.check()
            let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if err == .success {
                return ["action": "click", "target": token, "via": "axpress", "pid": Int(pid)]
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
            try clickAt(p, button: "left")
            usleep(80_000)
            try clickAt(p, button: "left")
        } else {
            try clickAt(p, button: "right")
        }
        return ["action": action, "target": token, "at": [p.x, p.y], "pid": Int(pid)]

    default:
        throw DriverError("不认识的 action \(action)。可用：click / doubleclick / rightclick / click_at / type / key / set_value / scroll / focus")
    }
}

func opScreenshot(_ args: [String: Any]) throws -> Any {
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    try beginDesktopAction(args, pid: pid, app: target.name, action: "正在获取窗口画面")
    var windowNumber = 0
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
            return ["path": out.path, "bytes": png.count, "window": wid, "pid": Int(pid),
                    "app": target.name, "capture": "stream"]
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
    return ["path": out.path, "bytes": bytes, "window": windowNumber,
            "pid": Int(pid), "app": target.name]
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

/// 极速抓取窗口帧：优先从 ScreenCaptureKit 流缓存拿，缩放到长边 ≤ max_edge 并编码为 JPEG base64，
/// 同时返回窗口在 macOS 逻辑坐标系的 origin/size，供流式视觉引擎做 0–1000 归一化坐标映射。
/// 若找不到目标单窗口（如 Electron 壳窗、Spotlight 或应用刚启动），自动回退抓取主屏画面。
func opFrame(_ args: [String: Any]) throws -> Any {
    let target = try? resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target?.pid ?? 0
    let appName = target?.name ?? "Desktop"
    try beginDesktopAction(args, pid: pid, app: appName, action: "正在采集画面")
    var windowNumber = 0
    var originX: Double = 0
    var originY: Double = 0
    var logicalW: Double = 0
    var logicalH: Double = 0
    var winTitle = ""
    if pid != 0,
       let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] {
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
    try DesktopControl.shared.check()
    var cgImage: CGImage?
    var captureSource = "stream"
    var frameChanged = false
    var waitedMs = 0

    if let wid = CGWindowID(exactly: windowNumber), wid != 0, pid != 0 {
        if Indicator.started { Indicator.shared.bindGlow(pid: pid, window: wid) }
        Preview.shared.attach(pid: pid, name: appName, window: wid)
        let waitChange = (args["wait_change"] as? Bool) ?? false
        let timeoutMs = (args["timeout_ms"] as? Int) ?? 450
        let settleMs = (args["settle_ms"] as? Int) ?? 40
        if waitChange,
           let waited = Preview.shared.waitForChangedFrame(
               pid: pid,
               window: wid,
               timeoutMs: timeoutMs,
               settleMs: settleMs
           ) {
            cgImage = waited.image
            frameChanged = waited.changed
            waitedMs = waited.waitedMs
            captureSource = waited.changed ? "stream_change" : "stream_timeout"
        } else {
            cgImage = Preview.shared.recentFrame(pid: pid, window: wid)
            if cgImage == nil,
               let waited = Preview.shared.waitForChangedFrame(
                   pid: pid,
                   window: wid,
                   timeoutMs: 160,
                   settleMs: 0
               ) {
                cgImage = waited.image
                waitedMs = waited.waitedMs
            }
        }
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
            if let data = try? Data(contentsOf: tmp),
               let nsImg = NSImage(data: data),
               let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                cgImage = cg
            }
        }
    }

    // 窗口抓不到时（如 Spotlight、弹窗、未匹配到主窗），自动回退截取主屏整屏，绝不卡死。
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

    guard let rawImage = cgImage else {
        throw DriverError("画面采集失败。请确认已授予「屏幕录制」权限。", code: "capture_failed")
    }
    let maxEdge = (args["max_edge"] as? Int) ?? 1280
    let scaled = downscaleCGImage(rawImage, maxEdge: maxEdge) ?? rawImage
    let rep = NSBitmapImageRep(cgImage: scaled)
    guard let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: NSNumber(value: 0.72)]) else {
        throw DriverError("JPEG 编码失败。", code: "encode_failed")
    }
    var uiSummary = ""
    if (args["include_ui"] as? Bool) == true, pid != 0, logicalW > 1, logicalH > 1, AXIsProcessTrusted() {
        uiSummary = compactGroundedUI(pid: pid, originX: originX, originY: originY, logicalW: logicalW, logicalH: logicalH)
    }
    return [
        "jpeg": jpegData.base64EncodedString(),
        "bytes": jpegData.count,
        "width": scaled.width,
        "height": scaled.height,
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
    ]
}

/// 极轻量结构化 UI 摘要（带 0..1000 归一化中心坐标），供流式视觉引擎精确理解页面功能与按钮位置。
/// 自动对 Electron/Chromium 应用开启 AXManualAccessibility 以暴露完整 DOM 控件树。
private func compactGroundedUI(
    pid: pid_t,
    originX: Double,
    originY: Double,
    logicalW: Double,
    logicalH: Double
) -> String {
    let appEl = axApp(pid)
    _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard let win = axWindows(appEl).first else { return "" }
    let interactiveRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXSearchField",
        "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox",
        "AXRadioButton", "AXTab", "AXStaticText", "AXRow", "AXOutlineRow", "AXCell"
    ]
    var lines: [String] = []
    var chars = 0
    var visited = 0
    let deadline = ProcessInfo.processInfo.systemUptime + 0.18
    var queue: [AXUIElement] = [win]
    var head = 0
    while head < queue.count && lines.count < 55 && chars < 2200 && visited < 450 {
        if ProcessInfo.processInfo.systemUptime >= deadline { break }
        let el = queue[head]
        head += 1
        visited += 1
        let role = axString(el, kAXRoleAttribute as String) ?? ""
        if interactiveRoles.contains(role) {
            let title = (axString(el, kAXTitleAttribute as String)
                ?? axString(el, kAXDescriptionAttribute as String)
                ?? axString(el, kAXValueAttribute as String)
                ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty, let p = center(el) {
                let nx = Int(((Double(p.x) - originX) / logicalW * 1000.0).rounded())
                let ny = Int(((Double(p.y) - originY) / logicalH * 1000.0).rounded())
                if (0...1000).contains(nx) && (0...1000).contains(ny) {
                    let shortRole = role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
                    let clean = title.replacingOccurrences(of: "\n", with: " ").prefix(48)
                    let row = "\(shortRole) \"\(clean)\" @ \(nx),\(ny)"
                    lines.append(row)
                    chars += row.count + 1
                }
            }
        }
        if let children = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for c in children.prefix(40) {
                if queue.count >= 600 { break }
                queue.append(c)
            }
        }
    }
    return lines.joined(separator: "\n")
}

/// 启动任意已安装的 macOS 应用或打开 HTTP(S) 网址，并短暂等待其切到前台。
func opOpen(_ args: [String: Any]) throws -> Any {
    if FocusPolicy.shared.level == .none {
        throw DriverError("当前打扰档位为 none（只读），禁止启动应用。", code: "E_FOCUS_REQUIRED")
    }
    let raw = ((args["app"] as? String) ?? (args["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else {
        throw DriverError("open 需要提供应用名、Bundle ID 或 HTTP(S) 网址。")
    }
    try DesktopControl.shared.check()
    try beginDesktopAction(args, pid: 0, app: raw, action: "正在打开 \(raw)")
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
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
        fallback.arguments = ["-a", raw]
        try fallback.run()
        fallback.waitUntilExit()
        if fallback.terminationStatus != 0 {
            throw DriverError("未能打开「\(raw)」，请确认该应用已安装或名称正确。")
        }
    } else if proc.terminationStatus != 0 {
        throw DriverError("未能打开「\(raw)」，请确认该应用已安装或名称正确。")
    }
    // 短暂等待应用进入前台（最多 800ms）
    let deadline = ProcessInfo.processInfo.systemUptime + 0.8
    while ProcessInfo.processInfo.systemUptime < deadline {
        if let front = NSWorkspace.shared.frontmostApplication,
           let name = front.localizedName,
           name.localizedCaseInsensitiveContains(raw)
            || (front.bundleIdentifier?.localizedCaseInsensitiveContains(raw) == true) {
            break
        }
        usleep(40_000)
    }
    let front = NSWorkspace.shared.frontmostApplication
    if !raw.hasPrefix("http://") && !raw.hasPrefix("https://") {
        lastOpenedApp = raw
        lastOpenedAt = ProcessInfo.processInfo.systemUptime
    }
    return [
        "opened": raw,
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

    func noteHuman() {
        // 默认不接管（pause_on_human=false）：人和 agent 各干各的，只记一下手时间，
        // 模型可以据此判断该不该等；不置 paused、不拦 write。
        guard FocusPolicy.shared.pauseOnHuman else {
            lock.lock(); lastHuman = Date(); lock.unlock()
            return
        }
        lock.lock()
        let now = Date()
        lastHuman = now
        let quiet = now < quietUntil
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
        let timestamp = event.timestamp
        DispatchQueue.main.async { Indicator.shared.escape(at: timestamp) }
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
    if Preview.shared.hitRect.contains(p) || Indicator.shared.hitRect.contains(p) {
        return Unmanaged.passUnretained(event)
    }
    DesktopControl.shared.humanInput()
    InputGate.shared.noteHuman()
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

private final class WindowFrameStream: NSObject, SCStreamOutput, SCStreamDelegate {
    struct Frame {
        let image: CGImage
        let capturedAt: CMTime
        let seq: UInt64
        let sample: [UInt8]
    }

    let queue = DispatchQueue(label: "laji-cu.window-frames")
    private let context = CIContext()
    private let cond = NSCondition()
    private var frame: Frame?
    private var seq: UInt64 = 0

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
            if Date() >= deadline {
                return nil
            }
            cond.wait(until: deadline)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        cond.lock()
        frame = nil
        cond.broadcast()
        cond.unlock()
        DispatchQueue.main.async { Preview.shared.captureFailed(self) }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let metadata = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false)
                  as? [[SCStreamFrameInfo: Any]],
              metadata.first?[.status] as? Int == SCFrameStatus.complete.rawValue,
              let pixels = buffer.imageBuffer else { return }
        let source = CIImage(cvPixelBuffer: pixels)
        guard let image = context.createCGImage(source, from: source.extent) else { return }
        guard previewHasContent(image) else {
            cond.lock()
            frame = nil
            cond.broadcast()
            cond.unlock()
            return
        }
        let sample = pageSample(image)
        cond.lock()
        seq &+= 1
        frame = Frame(image: image, capturedAt: buffer.presentationTimeStamp, seq: seq, sample: sample)
        cond.broadcast()
        cond.unlock()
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
    private var capture: WindowFrameStream?
    private var generation = 0
    private var lastDisplayed = CMTime.invalid
    private var retryAfter = Date.distantPast
    private var nextStill = Date.distantPast
    private var stillPending = false
    private let frameLock = NSLock()
    private var publishedCapture: (pid: pid_t, window: CGWindowID, output: WindowFrameStream)?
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

    func attach(pid: pid_t, name: String, window: CGWindowID? = nil) {
        guard enabled, Indicator.started, FocusPolicy.shared.canShowPanel else { return }
        let explicitWindow = window.flatMap { $0 == 0 ? nil : $0 }
        DispatchQueue.main.async {
            guard Indicator.shared.allowsPreview(pid: pid) else { return }
            let wid = explicitWindow ?? self.frontWindowID(of: pid)
            self.bind(pid: pid, name: name, window: wid)
            if self.isOpen { self.titleLabel?.stringValue = name }
        }
    }

    private func bind(pid: pid_t, name: String, window: CGWindowID) {
        if windowID != window || ownerPID != pid { resetCapture() }
        appName = name
        ownerPID = pid
        windowID = window
        hideAt = Date().addingTimeInterval(10)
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
        if !FocusPolicy.shared.canShowPanel || (Date() > hideAt && !Indicator.shared.isBusy) {
            stop()
            return
        }
        startCaptureIfNeeded()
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
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: 12)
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
        frameLock.unlock()
    }

    fileprivate func captureFailed(_ output: WindowFrameStream) {
        guard capture === output else { return }
        resetCapture()
        placeholder?.stringValue = "暂时无法获取窗口画面"
        retryAfter = Date().addingTimeInterval(2)
    }

    private func resetCapture() {
        generation += 1
        publishCapture(nil)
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

    func recentFrame(pid: pid_t, window: CGWindowID) -> CGImage? {
        frameLock.lock()
        defer { frameLock.unlock() }
        guard let current = publishedCapture, current.pid == pid, current.window == window,
              let frame = current.output.latest(), frame.capturedAt.isNumeric,
              !lastAction.isValid || frame.capturedAt > lastAction else { return nil }
        let age = CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), frame.capturedAt).seconds
        return (0...0.25).contains(age) ? frame.image : nil
    }

    /// 事件驱动变化帧 + 防抖稳定（Change + Quiet Settle）：
    /// 由 SCStream 回调直接唤醒，先等画面相对基线发生像素变化，再等待短防抖窗口内无进一步变化，
    /// 彻底替代固定 sleep，既不白等也不抓半渲染帧。
    func waitForChangedFrame(
        pid: pid_t,
        window: CGWindowID,
        timeoutMs: Int,
        settleMs: Int
    ) -> (image: CGImage, changed: Bool, waitedMs: Int)? {
        let start = Date()
        let deadline = start.addingTimeInterval(Double(max(50, timeoutMs)) / 1000.0)
        // 等待 publishedCapture 挂上该窗口（首次 attach 后异步起流）
        var output: WindowFrameStream?
        var actionTime = CMTime.invalid
        while Date() < deadline {
            frameLock.lock()
            if let current = publishedCapture, current.pid == pid, current.window == window {
                output = current.output
                actionTime = lastAction
            }
            frameLock.unlock()
            if output != nil { break }
            usleep(10_000)
        }
        guard let stream = output else { return nil }

        // 基线帧：如果有动作前/当前帧则拿它做像素对比
        let baseline = stream.latest()
        var lastSeq: UInt64 = baseline?.seq ?? 0
        var latestFrame = baseline
        var changed = false

        // 阶段 1：事件驱动等待画面变化（或动作之后的第一帧）
        while Date() < deadline {
            guard let next = stream.waitNext(afterSeq: lastSeq, until: deadline) else {
                break
            }
            lastSeq = next.seq
            latestFrame = next
            let afterAction = !actionTime.isValid || (next.capturedAt.isNumeric && next.capturedAt > actionTime)
            if let base = baseline {
                if afterAction && pageChanged(base.sample, next.sample) {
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
                if let p = prev, !pageChanged(p.sample, next.sample) {
                    break // 新帧像素已无变化 → 稳定
                }
            }
        }

        guard let finalFrame = latestFrame ?? stream.latest() else { return nil }
        let waitedMs = Int(Date().timeIntervalSince(start) * 1000.0)
        return (finalFrame.image, changed, waitedMs)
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

    private func stop() {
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

func dispatchOp(_ op: String, _ req: [String: Any]) throws -> Any {
    let target = DesktopControl.Target(runID: req["run_id"] as? String, taskID: nil)
    if ["read", "write", "cdp", "screenshot", "screen", "sequence", "watch"].contains(op) {
        try DesktopControl.shared.rejectStopped(target)
    }
    switch op {
    case "finish":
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
    case "read":
        return try auditWrap(req) {
            try opRead(req, window: req["window"] as? Int ?? 0,
                       maxChars: req["max_chars"] as? Int ?? MAX_CHARS)
        }
    case "write":
        let result = try auditWrap(req) { try opWrite(req) }
        guard req["observe"] as? Bool == true,
              var output = result as? [String: Any],
              let pid = output["pid"] as? Int else { return result }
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
        for (k, v) in e.payload { out[k] = v }
        return out
    } catch let e as DriverError {
        var out: [String: Any] = ["id": req["id"] ?? 0, "ok": false, "error": e.message]
        if let code = e.code { out["code"] = code }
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

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes]),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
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
