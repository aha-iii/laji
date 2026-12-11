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

final class Snapshot {
    let id: String
    let pid: pid_t
    let window: Int
    var elements: [AXUIElement] = []
    var rows: [String] = []

    init(id: String, pid: pid_t, window: Int) {
        self.id = id
        self.pid = pid
        self.window = window
    }
}

var snapshots: [String: Snapshot] = [:]
var snapshotOrder: [String] = []
var snapshotSeq = 0
var lastSnapshotId: String?

func newSnapshot(pid: pid_t, window: Int) -> Snapshot {
    snapshotSeq += 1
    let id = "s\(snapshotSeq)"
    let snap = Snapshot(id: id, pid: pid, window: window)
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
          chars: inout Int, truncated: inout Bool, indent: String) {
    if nodes >= MAX_NODES || chars >= MAX_CHARS || depth > MAX_DEPTH {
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
        if line.count + chars < MAX_CHARS {
            snap.elements.append(el)
            snap.rows.append(line.trimmingCharacters(in: .whitespaces))
            chars += line.count + 1
        } else {
            truncated = true
        }
    }

    for kid in kids {
        walk(kid, depth: depth + 1, snap: snap, nodes: &nodes, chars: &chars,
             truncated: &truncated, indent: indent + "  ")
        if nodes >= MAX_NODES || chars >= MAX_CHARS { break }
    }
}

// ---------------------------------------------------------------------------
// 输入
// ---------------------------------------------------------------------------

let KEYCODES: [String: CGKeyCode] = [
    "return": 36, "enter": 76, "tab": 48, "space": 49, "escape": 53, "esc": 53,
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

func typeText(_ text: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    let units = Array(text.utf16)
    var i = 0
    while i < units.count {
        let end = min(i + 16, units.count)          // 一次最多 20 个 UTF-16 单元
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

/// 往指定进程里打键盘，不走 HID：前台应用不换、用户正在打的字不被打断。
/// 实测 AppKit 应用吃这套（后台 TextEdit 收到整段文字），Chromium 系待验。
func typeIntoPid(_ text: String, pid: pid_t) {
    let src = CGEventSource(stateID: .hidSystemState)
    for unit in Array(text.utf16) {
        var c = unit
        for down in [true, false] {
            guard let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
            ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
            ev.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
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
    down.postToPid(pid)
    usleep(20_000)
    up.postToPid(pid)
}

func clickAt(_ p: CGPoint, button: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton) =
        button == "right" ? (.rightMouseDown, .rightMouseUp, .right)
        : (button == "middle" ? (.otherMouseDown, .otherMouseUp, .center) : (.leftMouseDown, .leftMouseUp, .left))
    for (type, pause) in [(CGEventType.mouseMoved, 0), (downType, 15_000), (upType, 25_000)] {
        let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: cgButton)
        ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        ev?.post(tap: .cghidEventTap)
        if pause > 0 { usleep(useconds_t(pause)) }
    }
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
        （开发态是终端 / iTerm，打包后是 Laji Agent）勾上，然后重跑。这一步只能用户自己点。
        """)
    }
}

func opStatus() -> [String: Any] {
    let os = ProcessInfo.processInfo.operatingSystemVersion
    return [
        "version": VERSION,
        "ax_trusted": AXIsProcessTrusted(),
        "screen_capture": CGPreflightScreenCaptureAccess(),
        "os": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
        "snapshots": snapshotOrder,
        "paused": InputGate.shared.isPaused,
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

func opRead(_ args: [String: Any], window: Int, maxChars: Int) throws -> Any {
    try requireTrusted()
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    let wins = axWindows(axApp(pid))
    guard !wins.isEmpty else {
        throw DriverError("\(target.name) 没有可读窗口（可能最小化或还没加载完）。")
    }
    let idx = min(max(window, 0), wins.count - 1)
    let win = wins[idx]

    let snap = newSnapshot(pid: pid, window: idx)
    var nodes = 0
    var chars = 0
    var truncated = false
    walk(win, depth: 0, snap: snap, nodes: &nodes, chars: &chars,
         truncated: &truncated, indent: "")

    var text = snap.rows.joined(separator: "\n")
    let budget = max(1_200, min(maxChars, MAX_CHARS * 2))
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
func axPressAt(_ p: CGPoint, pid: pid_t) -> Bool {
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
        if AXUIElementPerformAction(el, action as CFString) == .success {
            lastActedElementBounds = axFrame(el)
            return true
        }
    }
    return false
}

func resolveElement(_ args: [String: Any], pid: pid_t? = nil) throws -> (AXUIElement, String) {
    if let idx = args["index"] as? Int {
        let snapId = args["snapshot"] as? String ?? snapshotFor(pid)?.id
        guard let id = snapId, let snap = snapshots[id] else {
            throw DriverError("没有可用的快照。先 read，再把返回行首的编号（如 3）传给 index。")
        }
        guard idx >= 0 && idx < snap.elements.count else {
            throw DriverError("编号 \(idx) 超出 \(snap.id) 的范围（0…\(snap.elements.count - 1)）。界面变了就重新 read。")
        }
        return (snap.elements[idx], "\(snap.id):\(idx)")
    }
    // name/role 定位：只在当前最近一次快照里找，找不到就让模型先 read。
    let name = (args["name"] as? String ?? "").trimmingCharacters(in: .whitespaces)
    let role = (args["role"] as? String ?? "").lowercased()
    guard !name.isEmpty || !role.isEmpty else {
        throw DriverError("要指定 index，或 name/role。")
    }
    guard let snap = snapshotFor(pid) else {
        throw DriverError("还没有这个应用的快照。先 read 一次，再按 name 操作。")
    }
    for (i, el) in snap.elements.enumerated() {
        let (r, n, _) = label(el)
        let roleOk = role.isEmpty || shortRole(r).lowercased() == role || r.lowercased() == role
        let nameOk = name.isEmpty || n.contains(name)
        if roleOk && nameOk { return (el, "\(snap.id):\(i)") }
    }
    throw DriverError("在 \(snap.id) 里没找到 role=\(role.isEmpty ? "*" : role) name=\(name)。先 read 看当前界面。")
}

/// 该动作是否抢全局资源（受全局人接管暂停约束）：cursor 点击、HID 键盘注入、activate、scroll。
/// AX 元素动作、CDP、postToPid 直投不抢前台，不算全局资源。
func isGlobalResource(action: String, args: [String: Any], kbPolicy: String) -> Bool {
    switch action {
    case "focus", "activate", "scroll": return true
    case "key", "type":
        if kbPolicy == "activate" { return true }
        return (args["via"] as? String)?.lowercased() == "cursor"
    default:
        return (args["via"] as? String)?.lowercased() == "cursor"
    }
}

/// 主屏硬闸门：解析出的点落在主屏 → E_ON_MAIN_DISPLAY，不执行、不降级。
/// 窗口绑定模式旁路：目标窗留在主屏，点击落在主屏是合法的（已由窗口绑定取代虚拟屏隔离口径）。
func gateMainDisplay(_ pid: pid_t, _ p: CGPoint) throws {
    if let rec = TaskRegistry.shared.recordFor(pid: pid), rec.state.windowBound { return }
    if DisplayAllocator.shared.isPointOnMain(p) {
        throw DriverError("坐标 \(Int(p.x)),\(Int(p.y)) 落在主屏：按主屏零操作硬闸门拒绝执行，未点击。",
                          code: "E_ON_MAIN_DISPLAY")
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

    // 统一目标解析：显式 pid > app > 缺省退前台；给了却找不到直接报错，不退化成前台。
    let pidArg = parsePid(args)
    let target = try resolveTarget(pidArg: pidArg, appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
    try ensureApproval(app: target.app, name: target.name)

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

    Indicator.shared.note(app: target.name, action: "\(actionVerb(action)) \(target.name)")
    Preview.shared.attach(pid: pid, name: target.name)

    switch action {
    case "focus", "activate":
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
        if kbPolicy == "activate" {
            // 隔离口径：activate 策略需要先抢前台，驱动不主动激活；目标已是前台才放行。
            // 无论是否在影子屏，非前台一律拒绝，不被 shadow 直投分支绕过。
            guard isFrontmost(pid) else {
                throw DriverError("""
                keyboard_policy=activate 需要先激活目标前台；按工作区隔离口径，驱动不主动 activate/抢前台。\
                目标 pid=\(pid)（\(target.name)）当前非前台（前台 \(frontAppName())）。先用显式 focus 动作切到目标，\
                或用默认 direct 定向投递。
                """, code: "activate_rejected_isolation")
            }
            if let el = element {
                AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                usleep(60_000)
            }
            typeText(text)
            route = "activate"
        } else {
            // direct（默认）：影子桌面或后台都直投 pid，绝不抢前台。
            if let el = element {
                AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                usleep(40_000)
            }
            typeIntoPid(text, pid: pid)
            route = "pid"
        }

        // 回读校验：typed 是实际新增字符数，不是入参长度；回读不到就 verified:false 报错。
        // postToPid / HID 事件到 AppKit 提交有几十~几百毫秒延迟，短轮询等字符落地，
        // 避免把"还没提交"误判成"没收到"。
        func currentValue() -> String? {
            readElementValue(element) ?? readFocusedValue(pid: pid)
        }
        var after = currentValue()
        let deadline = Date().addingTimeInterval(0.4)
        while Date() < deadline {
            let changed: Bool
            if let before, let after { changed = after != before }
            else { changed = after != nil }
            if changed { break }
            usleep(40_000)
            after = currentValue()
        }
        let added: Int
        let verified: Bool
        if let before, let after {
            added = max(0, after.count - before.count)
            verified = after != before
        } else if let after {
            added = after.count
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
        // HID 滚轮只落到当前前台窗口；目标不是前台就报错，不许偷偷滚到遮挡窗口上。
        guard isFrontmost(pid) else {
            let front = NSWorkspace.shared.frontmostApplication
            throw DriverError("""
            scroll 走全局 HID 滚轮，只落到当前前台窗口；目标 pid=\(pid)（\(target.name)）不是前台\
            （前台 pid=\(front?.processIdentifier ?? -1) \(front?.localizedName ?? "")）。先 focus 目标再滚，\
            或对前台窗口发 scroll。
            """, code: "target_not_frontmost")
        }
        let dy = args["dy"] as? Int ?? -300
        let dx = args["dx"] as? Int ?? 0
        scroll(dy: dy, dx: dx)
        return ["action": "scroll", "dy": dy, "dx": dx, "pid": Int(pid)]

    case "click", "doubleclick", "rightclick", "click_at":
        if action == "click_at" || (args["x"] != nil && args["y"] != nil && args["index"] == nil && args["name"] == nil) {
            guard let x = args["x"] as? Double, let y = args["y"] as? Double else {
                throw DriverError("click_at 要给 x/y（屏幕坐标）。")
            }
            let point = CGPoint(x: x, y: y)
            // 主屏硬闸门：点落在主屏直接拒，不分 cursor / ax 路径。
            try gateMainDisplay(pid, point)
            let via = (args["via"] as? String ?? "auto").lowercased()
            // 隔离口径先行：via=cursor 要挪真实光标并合成全局鼠标事件，必须先确认目标已是前台，
            // 不做任何 AX 探测、不抬窗、不抢前台；非前台直接拒绝并给原因码。
            if via == "cursor" {
                guard isFrontmost(pid) else {
                    throw DriverError("""
                    via=cursor 要移动真实光标并合成全局鼠标事件；目标 pid=\(pid)（\(target.name)）不是当前前台\
                    （前台 \(frontAppName())）。驱动不主动抬窗/抢前台：先单独发 focus，或改用 via=ax / index 按元素点。
                    """, code: "target_not_frontmost")
                }
                let owner = topmostOwnerPid(at: point)
                if owner != pid {
                    throw DriverError("""
                    坐标 \(Int(x)),\(Int(y)) 处最上层窗口属于 pid=\(owner ?? -1)，不是目标 pid=\(pid)（\(target.name)）；\
                    未点击。先 focus 目标确认它在最前，或改用 via=ax / index 按元素点。
                    """, code: "target_not_frontmost")
                }
                clickAt(point, button: action == "rightclick" ? "right" : "left")
                return ["action": action, "at": [x, y], "via": "cursor", "pid": Int(pid)]
            }
            // via=ax / auto：只走 AX 坐标命中，不碰真实光标；命不中如实报错。
            if action != "rightclick", axPressAt(point, pid: pid) {
                return ["action": action, "at": [x, y], "via": "ax", "pid": Int(pid)]
            }
            throw DriverError("这个坐标上没能按下去：目标应用没暴露无障碍元素（Electron 关着无障碍时常见），或者这位置本来就没有可点的元素。改用 via=cursor 会挪光标真点。",
                              code: "ax_press_failed")
        }
        let (el, token) = try resolveElement(args, pid: pid)
        lastActedElementBounds = axFrame(el)
        if action == "click" {
            // 先试语义动作 AXPress：不抢焦点、不依赖坐标，Electron / 原生控件都吃。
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
                clickAt(p, button: "left")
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
            clickAt(p, button: "left")
            usleep(80_000)
            clickAt(p, button: "left")
        } else {
            clickAt(p, button: "right")
        }
        return ["action": action, "target": token, "at": [p.x, p.y], "pid": Int(pid)]

    default:
        throw DriverError("不认识的 action \(action)。可用：click / doubleclick / rightclick / click_at / type / key / set_value / scroll / focus")
    }
}

func opScreenshot(_ args: [String: Any]) throws -> Any {
    let target = try resolveTarget(pidArg: parsePid(args), appQuery: args["app"] as? String, allowFrontmost: true)
    let pid = target.pid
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
        if want < mine.count, let n = mine[want][kCGWindowNumber as String] as? Int {
            windowNumber = n
        }
    }
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("laji-cu", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let out = dir.appendingPathComponent("shot-\(Int(Date().timeIntervalSince1970))-\(windowNumber).png")
    Preview.shared.attach(pid: pid, name: target.name)
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = windowNumber > 0
        ? ["-x", "-o", "-l", String(windowNumber), out.path]
        : ["-x", "-o", out.path]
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
        // 指针一路移过来时，途中几个点落在小窗外面，已经把我们判成「人接管」了。
        // 点在自家按钮上，等于用户只是在跟 Laji 的界面打交道，把这次暂停撤掉。
        if type == .leftMouseDown || type == .rightMouseDown { InputGate.shared.resumeFromUser() }
        return Unmanaged.passUnretained(event)
    }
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

/// 顶部那条提示。做成一条浅色小药丸，跟豆包同一种观感：
/// 一个色块图标 + 一行字，暂停时右边多一颗「继续」。
final class Indicator: NSObject {
    /// 浮层自己占的那块（左上原点），EventTap 用它区分"在点我的按钮"和"接管了应用"。
    private(set) var hitRect: CGRect = .zero
    static let shared = Indicator()

    private var statusItem: NSStatusItem?
    private var panel: NSPanel?
    private var container: NSView?
    private var badge: NSView?
    private var badgeLabel: NSTextField?
    private var titleLabel: NSTextField?
    private var button: HitView?
    private var buttonLabel: NSTextField?
    private var monitor: Any?
    private var currentApp = "桌面"
    private var enabled = true
    private var placeholder: NSTextField?
    private var dot: NSView?
    private var hideWork: DispatchWorkItem?

    private let height: CGFloat = 36
    private let pad: CGFloat = 12

    func start() {
        enabled = ProcessInfo.processInfo.environment["LAJI_CU_UI"] != "0"
        guard enabled else { return }
        InputGate.shared.onPause = { _ in
            // 最近 10 秒有过动作才提示。没有在办的活就不打扰，
            // 否则人一动鼠标屏幕上就冒一句"你正在操作"，看着像卡住了。
            let since = Indicator.shared.lastActionAt.map { Date().timeIntervalSince($0) } ?? .greatestFiniteMagnitude
            guard since < 10 else { return }
            self.render(paused: true)
            Preview.shared.compact()
        }
        InputGate.shared.onResume = {
            self.settle()
            Preview.shared.expand()
        }
        buildStatusItem()
        buildPanel()
        installClickSafetyNet()
    }

    // MARK: 菜单栏

    private func buildStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let sym = NSImage(systemSymbolName: "cursorarrow.motionlines", accessibilityDescription: "操作电脑") {
            sym.size = NSSize(width: 16, height: 16)
            sym.isTemplate = true
            item.button?.image = sym
            item.button?.imagePosition = .imageLeading
        } else {
            item.button?.title = "Laji"
        }
        item.button?.toolTip = "Laji 的桌面手"
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "暂停 / 继续", action: #selector(togglePause), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "收起提示", action: #selector(hidePanel), keyEquivalent: ""))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "退出 laji-cu", action: #selector(quit), keyEquivalent: "q"))
        for entry in menu.items where entry.action != nil { entry.target = self }
        item.menu = menu
        statusItem = item
    }

    // MARK: 浮层

    private func buildPanel() {
        let panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: height),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = false

        let box = NSView(frame: NSRect(x: 0, y: 0, width: 200, height: height))
        box.wantsLayer = true
        box.layer?.backgroundColor = NSColor(calibratedWhite: 0.985, alpha: 0.98).cgColor
        box.layer?.cornerRadius = height / 2
        box.layer?.borderWidth = 0.5
        box.layer?.borderColor = NSColor(calibratedWhite: 0, alpha: 0.08).cgColor

        // 左侧小色块，代替 avatar
        let badge = NSView(frame: NSRect(x: pad, y: (height - 20) / 2, width: 20, height: 20))
        badge.wantsLayer = true
        badge.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
        badge.layer?.cornerRadius = 6
        let mark = NSImageView(frame: NSRect(x: 3, y: 3, width: 14, height: 14))
        mark.image = NSImage(systemSymbolName: "cursorarrow.motionlines",
                             accessibilityDescription: "操作电脑")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
        mark.contentTintColor = .white
        badge.addSubview(mark)
        box.addSubview(badge)
        self.badge = badge
        self.badgeLabel = nil

        let title = NSTextField(labelWithString: "")
        title.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        title.textColor = NSColor(calibratedWhite: 0.12, alpha: 1)
        title.lineBreakMode = .byClipping
        title.cell?.wraps = false
        box.addSubview(title)
        titleLabel = title

        let btn = HitView(frame: NSRect(x: 0, y: (height - 24) / 2, width: 56, height: 24))
        btn.wantsLayer = true
        btn.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
        btn.layer?.cornerRadius = 12
        btn.onClick = { [weak self] in self?.onContinue() }
        let btitle = NSTextField(labelWithString: "继续")
        btitle.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        btitle.textColor = .white
        btitle.alignment = .center
        btitle.frame = NSRect(x: 0, y: 4, width: 56, height: 16)
        btn.addSubview(btitle)
        btn.isHidden = true
        box.addSubview(btn)
        button = btn
        buttonLabel = btitle

        panel.contentView = box
        container = box
        self.panel = panel
    }

    /// 兜底：即使点击没被视图收到（面板没激活、别的地方吞了第一下），
    /// 只要人在「继续」上按下，也一样恢复。
    private func installClickSafetyNet() {
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] _ in
            guard let self, InputGate.shared.isPaused,
                  let btn = self.button, !btn.isHidden,
                  let panel = self.panel else { return }
            let inWindow = btn.convert(btn.bounds, to: nil)
            let rect = inWindow.offsetBy(dx: panel.frame.origin.x, dy: panel.frame.origin.y)
            if rect.contains(NSEvent.mouseLocation) { self.onContinue() }
        }
    }

    private func layout(on screen: NSScreen) {
        guard let panel, let container, let title = titleLabel, let btn = button else { return }
        title.sizeToFit()                       // 让 label 按自己的字体算，别手搓宽度
        let textWidth = ceil(title.frame.width) + 2
        let paused = !btn.isHidden
        let width = pad + 20 + 8 + textWidth + pad + (paused ? 56 + 10 : 0)
        let frame = NSRect(x: 0, y: 0, width: width, height: height)
        container.frame = frame
        container.layer?.cornerRadius = height / 2
        title.frame = NSRect(x: pad + 20 + 8, y: (height - 17) / 2, width: textWidth + 2, height: 17)
        btn.frame = NSRect(x: width - pad - 56, y: (height - 24) / 2, width: 56, height: 24)
        badge?.frame = NSRect(x: pad, y: (height - 20) / 2, width: 20, height: 20)
        buttonLabel?.frame = NSRect(x: 0, y: 4, width: 56, height: 16)

        let visible = screen.visibleFrame
        panel.setFrame(
            NSRect(x: visible.midX - width / 2, y: visible.maxY - height - 8, width: width, height: height),
            display: true
        )
        panel.invalidateShadow()
        let f = panel.frame
        let screenH = NSScreen.screens.first?.frame.height ?? 0
        hitRect = CGRect(x: f.minX, y: screenH - f.maxY, width: f.width, height: f.height)
    }

    // MARK: 渲染

    /// 最近一次真的给 agent 干活的时间。只在这个窗口内才值得提示"你一动我就停"：
    /// 早就没活了还挂着告示，等于在屏幕上留一句假话。
    private(set) var lastActionAt: Date?

    func note(app: String?, action: String) {
        guard enabled else { return }
        lastActionAt = Date()
        let name = (app?.isEmpty == false ? app! : (NSWorkspace.shared.frontmostApplication?.localizedName ?? ""))
        DispatchQueue.main.async {
            if !name.isEmpty { self.currentApp = name }
            self.render(paused: InputGate.shared.isPaused)
        }
    }

    private func render(paused: Bool, action: String? = nil) {
        guard enabled, let panel, let title = titleLabel, let btn = button else { return }
        hideWork?.cancel()

        // 人接管了，但活是在影子桌面里干——那不冲突，别报"已暂停"，否则界面在骗人。
        let inShadowOnly = paused && Shadow.shared.active
        title.stringValue = paused
            ? (inShadowOnly ? "你继续用，影子桌面里照常干" : "你正在操作，Laji 已暂停")
            : "Laji 正在操作 \(currentApp)"
        btn.isHidden = !paused || inShadowOnly
        if let button = statusItem?.button { button.title = paused && !inShadowOnly ? "已暂停" : "" }

        layout(on: NSScreen.main ?? NSScreen.screens[0])
        panel.orderFrontRegardless()

        if !paused {
            // 平时只是打个招呼，三秒自己走，不挡人。
            let work = DispatchWorkItem { [weak self] in
                guard !InputGate.shared.isPaused else { return }
                self?.panel?.orderOut(nil)
            }
            hideWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0, execute: work)
        }
    }

    /// 放行了就收起来，别还杵在屏幕上。
    private func settle() {
        hideWork?.cancel()
        button?.isHidden = true
        statusItem?.button?.title = ""
        panel?.orderOut(nil)
    }

    // MARK: 交互

    @objc private func onContinue() {
        // 点「继续」的这几下本身也是人事件，不挡一下，刚放行 20ms 又被按回去。
        InputGate.shared.ignore(for: 1.2)
        InputGate.shared.resumeFromUser()
        settle()
    }

    @objc private func togglePause() {
        if InputGate.shared.isPaused { onContinue() } else { InputGate.shared.noteHuman() }
    }

    @objc private func hidePanel() {
        hideWork?.cancel()
        panel?.orderOut(nil)
    }

    @objc private func quit() {
        panel?.orderOut(nil)
        if let monitor { NSEvent.removeMonitor(monitor) }
        exit(0)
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

final class Preview {
    static let shared = Preview()

    private var panel: NSPanel?
    private var imageView: NSImageView?
    private var titleLabel: NSTextField?
    private var windowID: CGWindowID = 0
    private var ownerPID: pid_t = 0
    private var appName = ""
    private var timer: Timer?
    private var busy = false
    private var suppressed = false
    private var hideAt = Date.distantPast
    private var enabled = true
    private var placeholder: NSTextField?
    private var dot: NSView?

    private var width: CGFloat = 340
    /// 用户自己拖出来的宽度。紧凑态/展开态切换都回到它，不覆盖用户的选择。
    private var userWidth: CGFloat = 340
    private var userResized = false
    /// 小窗自己占的那块（左上原点，屏幕坐标）。EventTap 线程拿它判断
    /// "这一下是在动我的界面"还是"真的接管了被操作的应用"。
    private(set) var hitRect: CGRect = .zero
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

    func attach(pid: pid_t, name: String) {
        enabled = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW"] != "0"
        guard enabled, !suppressed else { return }
        let wid = frontWindowID(of: pid)
        DispatchQueue.main.async {
            self.appName = name
            self.windowID = wid
            self.ownerPID = pid
            self.hideAt = Date().addingTimeInterval(6)
            self.show()
            self.startTimer()
        }
    }

    /// 暂停时人是主角，画面得留着，不然刚想接手就没了参照。
    func keepAlive() {
        guard enabled, !suppressed else { return }
        DispatchQueue.main.async { self.hideAt = Date().addingTimeInterval(6) }
    }

    /// 人接手了就把自己缩到角落里去：还在，但只占一小块，不挡用户操作。
    func compact() {
        guard enabled, !suppressed else { return }
        DispatchQueue.main.async {
            self.hideAt = Date().addingTimeInterval(6)
            self.compacted = true
            self.resize(to: self.compactWidth, title: "Laji 待命中")
        }
    }

    /// 轮回到它干活，长回正常尺寸。
    func expand() {
        guard enabled, !suppressed else { return }
        DispatchQueue.main.async {
            self.hideAt = Date().addingTimeInterval(6)
            self.compacted = false
            self.resize(to: self.userWidth, title: self.appName.isEmpty ? "Laji 正在操作" : "Laji 正在操作 \(self.appName)")
        }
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
        let t = Timer(timeInterval: 0.7, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func tick() {
        guard let panel, panel.isVisible else { return }
        if InputGate.shared.isPaused { hideAt = Date().addingTimeInterval(6) }
        // 状态以 InputGate 为准：暂停这种事可能发生在回调没接上的时刻，每帧都对一次账。
        syncCompact()
        if Date() > hideAt {
            stop()                       // 手上没动作了，别一直占着屏幕角落
            return
        }
        guard !busy, windowID != 0 else { return }
        busy = true
        let wid = windowID
        let pid = ownerPID
        let w = max(width * 2, 1440)    // 抓 2x（小窗时也得够清楚），放大到 720 时按窗口本身尺寸抓
        Task {
            defer { Task { @MainActor in Preview.shared.busy = false } }
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) else { return }
            let win: SCWindow
            if let exact = content.windows.first(where: { $0.windowID == wid && $0.frame.width > 400 }) {
                win = exact
            } else if let biggest = content.windows
                .filter({ ($0.owningApplication?.processID ?? 0) == pid && $0.frame.width > 400 && $0.frame.height > 300 })
                .max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) {
                win = biggest
            } else { return }
            let filter = SCContentFilter(desktopIndependentWindow: win)
            let cfg = SCStreamConfiguration()
            // 按窗口自己的比例给尺寸：给大了 SCK 会把画面塞在左上角、其余留黑。
            let ratio = win.frame.height / max(win.frame.width, 1)
            let target = min(w, win.frame.width * 2)
            cfg.width = Int(target)
            cfg.height = Int(target * ratio)
            cfg.scalesToFit = true
            cfg.showsCursor = false     // 别把系统光标画进去：用户挪鼠标，小窗里不该跟着动
            guard let cg = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else { return }
            if let savePath = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SAVE"],
               let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) {
                try? png.write(to: URL(fileURLWithPath: savePath))
            }
            let image = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
            await MainActor.run { Preview.shared.apply(image) }
        }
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
        // 别把自己拍进去，不然小窗里会无限镜像；调试看样式时用 LAJI_CU_PREVIEW_SHARE=1 放进来
        if ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SHARE"] != "1" { panel.sharingType = .none }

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
        suppressed = true                 // 同一次会话里关掉就不再弹，别跟用户较劲
        stop()
    }

    private func stop() {
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
    }
}

func actionVerb(_ action: String) -> String {
    switch action {
    case "click": return "点击"
    case "doubleclick": return "双击"
    case "rightclick": return "右键"
    case "click_at": return "点击"
    case "type": return "输入到"
    case "set_value": return "填写"
    case "key": return "按键于"
    case "scroll": return "滚动"
    case "focus": return "切到"
    default: return "操作"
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
                clickAt(point!, button: kind == "rightclick" ? "right" : "left")
                via = "cursor"
            } else {
                guard axPressAt(point!, pid: pid) else {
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
                typeText(text)
                via = "hid"
            } else {
                typeIntoPid(text, pid: pid)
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
        Indicator.shared.note(app: app.localizedName ?? "", action: "搬进影子桌面 \(app.localizedName ?? "")")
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
    let elementBounds = lastActedElementBounds

    do {
        let data = try body()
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
            ok: false, errCode: errCode, ms: ms, point: point, elementBounds: elementBounds,
            app: "", pid: pid ?? 0))
        throw error
    }
}

func dispatchOp(_ op: String, _ req: [String: Any]) throws -> Any {
    switch op {
    case "status", "ping":
        return opStatus()
    case "list_apps", "listapps", "apps":
        return try opListApps()
    case "get_app", "getapp":
        return try opGetApp(req)
    case "read":
        return try auditWrap(req) {
            try opRead(req, window: req["window"] as? Int ?? 0,
                       maxChars: req["max_chars"] as? Int ?? MAX_CHARS)
        }
    case "write":
        return try auditWrap(req) { try opWrite(req) }
    case "screenshot", "screen":
        return try auditWrap(req) { try opScreenshot(req) }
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
        InputGate.shared.resumeFromUser()
        return ["paused": false]
    default:
        throw DriverError("不认识的 op \(op)。可用：status / list_apps / get_app / read / write / screenshot / shadow / cdp / task / policy / resume")
    }
}

func handle(_ req: [String: Any]) -> [String: Any] {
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
