// taskcore.swift —— R2-A：任务上下文 + 每任务独立虚拟屏 + 动作流水/审计 + 窗口徽标 + 几何守卫。
//
// 与 helper.swift 同模块编译，可直接复用 AX / 进程解析那套基础函数；
// 本文件只放任务模型、显示分配、审计落盘、徽标面板和后台几何轮询。
// 监视器坞 / 菜单栏 UI / 打扰三档留给后续棒次，这里只把 snapshot / observe /
// displayID / cursorInsideDisplay 留成可直接订阅的接口。

import Foundation
import AppKit
import ApplicationServices
import Security

// ---------------------------------------------------------------------------
// 错误（带附加载荷，回包时由 helper 合并进 data / 顶层字段）
// ---------------------------------------------------------------------------

struct TaskError: Error, CustomStringConvertible {
    let code: String
    let message: String
    var payload: [String: Any] = [:]
    var description: String { message }
}

// ---------------------------------------------------------------------------
// 任务模型（契约 2.1，类型名 / 字段名不得改）
// ---------------------------------------------------------------------------

enum TaskStatus: String {
    case idle, running, paused, waiting, failed, done
}

struct TaskState {
    var id: String
    var label: String
    var appName: String
    var pid: pid_t
    var status: TaskStatus
    var actionCount: Int
    var startedAt: Date
    var displayID: CGDirectDisplayID
    var displayBounds: CGRect
    var fifoPath: String
    var logPath: String
    /// 光标是否正落在本任务屏边界内（只标记，不拦截；给监视器高亮用）。
    var cursorInsideDisplay: Bool
    /// plan 进度（来自 task start 的 plan_total 与 progress op）；没有 plan 时为 nil，坞内进度行隐藏。
    var planStep: Int? = nil
    var planTotal: Int? = nil
    /// 自由文本步骤句（一句话，如「正在读取第 2 条结果」）；空串时坞面不占位、不显示占位符。
    var stepText: String = ""
    /// 身份：编号（dev-01）+ 固定任务色 hex，全生命周期不变。
    var code: String = ""
    var colorHex: String = ""
    /// 搬入校验通过、守卫已 arm 之后才置 true；此前守卫不驱逐本屏任何窗口。
    var armed: Bool = false
    /// 该虚拟屏上是否没有任何本任务白名单内窗口（空屏占位用）。
    var screenEmpty: Bool = true
    /// 人正在接管这台任务：置位后所有自动动作直接拒绝（E_HUMAN_TAKEOVER），退出接管才恢复。
    var humanTakeover: Bool = false
    /// 搬入后是否成功把目标窗 AX 铺满虚拟屏可用区；双失败则 false，格子上标「窗口未铺满」。
    var windowMaximized: Bool = false
    /// 窗口绑定模式（取代虚拟屏）：true = 任务绑 (pid, window_id)，不造屏、不搬窗。
    /// 虚拟屏路径整套保留、默认不可达；此标志为 false 时走旧 display 绑定。
    var windowBound: Bool = false
    /// 窗口绑定模式下记录的目标窗 CGWindowID；0 = 尚未解析到窗口。
    var windowID: UInt32 = 0

    var dict: [String: Any] {
        var row: [String: Any] = [
            "id": id,
            "label": label,
            "app": appName,
            "pid": Int(pid),
            "status": status.rawValue,
            "actionCount": actionCount,
            "startedAt": Self.iso(startedAt),
            "displayID": Int(displayID),
            "displayBounds": [
                Int(displayBounds.origin.x), Int(displayBounds.origin.y),
                Int(displayBounds.size.width), Int(displayBounds.size.height),
            ],
            "fifoPath": fifoPath,
            "logPath": logPath,
            "cursorInsideDisplay": cursorInsideDisplay,
            "code": code,
            "color": colorHex,
            "armed": armed,
            "screenEmpty": screenEmpty,
            "humanTakeover": humanTakeover,
            "windowMaximized": windowMaximized,
            "windowBound": windowBound,
            "windowID": Int(windowID),
        ]
        if let planStep, let planTotal {
            row["planStep"] = planStep
            row["planTotal"] = planTotal
        }
        row["step_text"] = stepText
        return row
    }

    static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func iso(_ d: Date) -> String { isoFormatter.string(from: d) }
}

// ---------------------------------------------------------------------------
// 动作流水（契约 2.2）：内存环 + audit.jsonl + 观察者订阅，三者同源。
// ---------------------------------------------------------------------------

struct TaskAction {
    var ts: Date
    var taskID: String
    var op: String            // click / type / key / read / eval / geometry …
    var target: String        // 元素描述或 selector
    var channel: String        // "ax" | "cdp" | "cursor" | "direct" | "system"
    var ok: Bool
    var errCode: String?
    var ms: Int
    var point: CGPoint?
    var elementBounds: CGRect?
    var app: String = ""
    var pid: pid_t = 0
}

final class ActionFeed {
    static let shared = ActionFeed()

    private let lock = NSLock()
    private var recent: [String: [TaskAction]] = [:]
    private var observers: [UUID: (TaskAction) -> Void] = [:]
    private let ringCap = 500

    func record(_ a: TaskAction) {
        lock.lock()
        var arr = recent[a.taskID] ?? []
        arr.append(a)
        if arr.count > ringCap { arr.removeFirst(arr.count - ringCap) }
        recent[a.taskID] = arr
        let cbs = Array(observers.values)
        lock.unlock()

        appendAuditLine(a)
        for cb in cbs { cb(a) }
    }

    func recent(taskID: String, limit: Int = 50) -> [TaskAction] {
        lock.lock(); defer { lock.unlock() }
        let arr = recent[taskID] ?? []
        return Array(arr.suffix(limit))
    }

    func observe(_ cb: @escaping (TaskAction) -> Void) {
        lock.lock(); observers[UUID()] = cb; lock.unlock()
    }

    // MARK: audit.jsonl

    private func appendAuditLine(_ a: TaskAction) {
        guard !a.taskID.isEmpty else { return }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let dir = home.appendingPathComponent(".laji/tasks/\(a.taskID)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("audit.jsonl")

        var row: [String: Any] = [
            "ts": TaskState.iso(a.ts),
            "task": a.taskID,
            "app": a.app,
            "pid": Int(a.pid),
            "op": a.op,
            "target": a.target,
            "channel": a.channel,
            "ok": a.ok,
            "ms": a.ms,
        ]
        if let err = a.errCode { row["errCode"] = err } else { row["errCode"] = NSNull() }
        if let p = a.point { row["point"] = [Int(p.x), Int(p.y)] }
        if let b = a.elementBounds {
            row["bounds"] = [Int(b.origin.x), Int(b.origin.y), Int(b.size.width), Int(b.size.height)]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: row, options: [.withoutEscapingSlashes]),
              var line = String(data: data, encoding: .utf8) else { return }
        line += "\n"
        if let h = try? FileHandle(forWritingTo: file) {
            h.seekToEndOfFile()
            h.write(line.data(using: .utf8)!)
            try? h.close()
        } else {
            try? line.write(to: file, atomically: true, encoding: .utf8)
        }
    }
}

// ---------------------------------------------------------------------------
// 显示分配（契约 2.3）：每次都实时枚举，禁止缓存 / 写死坐标。
// ---------------------------------------------------------------------------

final class DisplayAllocator {
    static let shared = DisplayAllocator()

    private let lock = NSLock()
    private var handleByDisplay: [CGDirectDisplayID: UInt64] = [:]

    struct DisplayInfo {
        let id: CGDirectDisplayID
        let bounds: CGRect
        let main: Bool
    }

    /// 实时枚举活动显示列表。
    func enumerate() -> [DisplayInfo] {
        var n: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &n)
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
        CGGetActiveDisplayList(n, &ids, &n)
        return ids.map { id in
            DisplayInfo(id: id, bounds: CGDisplayBounds(id), main: CGDisplayIsMain(id) != 0)
        }
    }

    func mainDisplayBounds() -> CGRect {
        enumerate().first(where: { $0.main })?.bounds ?? CGRect(x: 0, y: 0, width: 1920, height: 1080)
    }

    /// 与主屏相交即 true（含点落在主屏内）。
    func isOnMain(_ rect: CGRect) -> Bool {
        mainDisplayBounds().intersects(rect)
    }

    func isPointOnMain(_ p: CGPoint) -> Bool {
        mainDisplayBounds().contains(p)
    }

    /// 分配一块互不重叠的任务屏。真实 bounds 以创建后重新枚举的实测值为准。
    func allocate(size: CGSize) throws -> (CGDirectDisplayID, CGRect) {
        let before = Set(enumerate().map { $0.id })
        let main = mainDisplayBounds()
        let k = handleByDisplay.count
        // 计划槽位：沿主屏左侧水平排开。仅用于描述与串行号；OS 实际摆放以枚举实测为准，
        // 代码不假设新屏一定落在这个坐标上。
        let plannedX = main.minX - size.width * CGFloat(k + 1)
        let serial: UInt32 = 200 + UInt32(k)

        let handle = laji_shadow_create_multi(UInt32(size.width), UInt32(size.height), serial)
        guard handle != 0 else {
            throw TaskError(code: "E_NO_DISPLAY", message: "创建虚拟屏失败：系统拒绝了 CGVirtualDisplay（serial \(serial)）。")
        }

        var newID: CGDirectDisplayID = 0
        for _ in 0..<20 {
            usleep(50_000)
            if let n = enumerate().first(where: { !before.contains($0.id) }) { newID = n.id; break }
        }
        guard newID != 0 else {
            laji_shadow_destroy_multi(handle)
            throw TaskError(code: "E_NO_DISPLAY", message: "虚拟屏已创建但未出现在活动显示列表。")
        }

        let bounds = CGDisplayBounds(newID)
        // 互不重叠校验：与已登记的任务屏求交，重叠就如实记日志（OS 自动排布实测为左侧并排）。
        lock.lock()
        for (otherID, _) in handleByDisplay where otherID != newID {
            if bounds.intersects(CGDisplayBounds(otherID)) {
                NSLog("[allocator] 警告：新屏 %u 与任务屏 %u 重叠", newID, otherID)
            }
        }
        handleByDisplay[newID] = handle
        lock.unlock()

        NSLog("[allocator] 分配 display %u bounds=(%.0f,%.0f,%.0f,%.0f) plannedX=%.0f",
              newID, bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height, plannedX)
        return (newID, bounds)
    }

    func handle(forDisplay id: CGDirectDisplayID) -> UInt64 {
        lock.lock(); defer { lock.unlock() }
        return handleByDisplay[id] ?? 0
    }

    func release(_ id: CGDirectDisplayID) {
        lock.lock()
        let h = handleByDisplay.removeValue(forKey: id)
        lock.unlock()
        if let h { laji_shadow_destroy_multi(h) }
    }

    func releaseAll() {
        lock.lock()
        let hs = Array(handleByDisplay.values)
        handleByDisplay.removeAll()
        lock.unlock()
        hs.forEach { laji_shadow_destroy_multi($0) }
    }
}

/// #rrggbb → NSColor；解析失败回落灰。
func colorFromHex(_ hex: String) -> NSColor {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("#") { s.removeFirst() }
    guard let v = Int(s, radix: 16), s.count == 6 else { return .gray }
    let r = CGFloat((v >> 16) & 0xff) / 255
    let g = CGFloat((v >> 8) & 0xff) / 255
    let b = CGFloat(v & 0xff) / 255
    return NSColor(red: r, green: g, blue: b, alpha: 1)
}

// ---------------------------------------------------------------------------
// 窗口徽标：目标窗口右上角内侧 8pt 的非激活 NSPanel，鼠标点穿，不进 Dock / Cmd+Tab。
// 底色用任务身份色，文案 `Laji · dev-01`；窗口移动 / 缩放由轮询跟随。
// ---------------------------------------------------------------------------

final class BadgeOverlay: NSObject {
    private let pid: pid_t
    private let displayID: CGDirectDisplayID
    private let colorHex: String
    private let text: String
    private var panel: NSPanel!
    private var label: NSTextField!
    private var installed = false
    private var timer: Timer?
    private var visible = false

    private let badgeW: CGFloat = 156
    private let badgeH: CGFloat = 26

    init(pid: pid_t, displayID: CGDirectDisplayID, taskBounds: CGRect, colorHex: String, text: String) {
        self.pid = pid
        self.displayID = displayID
        self.colorHex = colorHex
        self.text = text
        super.init()
    }

    private func screenForDisplay() -> NSScreen? {
        NSScreen.screens.first {
            let num = ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
            return num == self.displayID
        }
    }

    /// AppKit 面板只能在主线程建；输入循环在后台线程跑 task start，
    /// 因此延迟到第一次 show/hide/poll 切主线程时再装面板。
    private func install() {
        guard !installed else { return }
        installed = true

        let targetScreen = screenForDisplay()
        panel = NSPanel(contentRect: .zero,
                        styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false,
                        screen: targetScreen)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true            // 鼠标点穿到下面的窗口
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let box = NSView(frame: NSRect(x: 0, y: 0, width: badgeW, height: badgeH))
        box.wantsLayer = true
        box.layer?.backgroundColor = colorFromHex(colorHex).withAlphaComponent(0.85).cgColor
        box.layer?.cornerRadius = badgeH / 2

        label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        label.textColor = .white
        label.lineBreakMode = .byClipping
        label.cell?.wraps = false
        label.frame = NSRect(x: 12, y: 5, width: badgeW - 20, height: 16)

        box.addSubview(label)
        panel.contentView = box
    }

    func show() {
        // 窗口绑定模式：主屏上不画 `Laji · dev-0N` 浮标（原贴虚拟屏右上角，换绑定后会糊到用户屏上）。
        if let rec = TaskRegistry.shared.recordFor(pid: pid), rec.state.windowBound {
            visible = false
            return
        }
        // 打扰档位闸门：none 档不创建 / 不显示徽标（面板已在 init 建好，这里只控显隐）。
        guard FocusPolicy.shared.canShowBadge else { visible = false; NSLog("[badge] hide: canShowBadge=false"); return }
        visible = true
        DispatchQueue.main.async {
            self.install()
            self.place(bounds: CGDisplayBounds(self.displayID))
            self.panel.orderFrontRegardless()
            NSLog("[badge] show display=%d text=%@", self.displayID, self.text)
        }
        startTimer()
    }

    func hide() {
        visible = false
        timer?.invalidate()
        timer = nil
        DispatchQueue.main.async {
            self.install()
            self.panel.orderOut(nil)
        }
    }

    // MARK: 跟随轮询（250ms）

    private func startTimer() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in self?.poll() }
        timer = t
        // 跑在独立线程的 runloop 上，避免依赖主线程是否被输入循环堵住。
        Thread.detachNewThread {
            RunLoop.current.add(t, forMode: .common)
            RunLoop.current.run()
        }
    }

    private func readWindowRect() -> CGRect? {
        let wins = axWindows(axApp(pid))
        guard let win = wins.first,
              let p = axPoint(win, kAXPositionAttribute as String),
              let s = axSize(win, kAXSizeAttribute as String) else { return nil }
        return CGRect(x: p.x, y: p.y, width: s.width, height: s.height)
    }

    private func poll() {
        guard visible else { return }
        let bounds = CGDisplayBounds(displayID)
        guard let rect = readWindowRect() else {
            NSLog("[badge] poll: AX 读不到窗口 rect，保持原位不 orderOut")
            DispatchQueue.main.async { self.install() }
            return
        }
        let onTask = bounds.intersects(rect)
        DispatchQueue.main.async {
            guard self.visible else { return }
            self.install()
            if onTask {
                self.place(bounds: bounds)
                self.panel.orderFrontRegardless()
            } else {
                // 窗口回到主屏 / 别的屏：不画徽标。
                NSLog("[badge] poll: 窗口不在任务屏，orderOut")
                self.panel.orderOut(nil)
            }
        }
    }

    /// 贴在该屏右上角：菜单栏（约 26px）下方 12px，右对齐，不跟窗口左上角走。
    /// NSScreen.frame 已是 Cocoa 左下原点，直接用其 maxX/maxY 定位。
    private func place(bounds: CGRect) {
        guard installed else { return }
        let frame = screenForDisplay()?.frame ?? bounds
        let menuBar: CGFloat = 26
        let inset: CGFloat = 12
        let x = frame.maxX - badgeW - inset
        let topInset = menuBar + inset
        let y = frame.maxY - topInset - badgeH
        panel.setFrame(NSRect(x: x, y: y, width: badgeW, height: badgeH), display: true)
        NSLog("[badge] place screen=%@ frame=%@", String(describing: screenForDisplay()?.localizedName), NSStringFromRect(panel.frame))
    }
}

// ---------------------------------------------------------------------------
// CuaDriver 后台调用桥（任务绑定解析 pid / window_id 用；与 monitor.swift 内的
// 私有 cuaCall 并行存在，任务注册这一侧独立一份，避免跨类暴露）
// ---------------------------------------------------------------------------

enum CuaBridge {
    static let binary = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
    static let socket = NSHomeDirectory() + "/Library/Caches/cua-driver/cua-driver.sock"
    static let session = "laji"

    static func available() -> Bool {
        FileManager.default.fileExists(atPath: binary) && FileManager.default.fileExists(atPath: socket)
    }

    @discardableResult
    static func call(_ tool: String, _ args: [String: Any]) -> [String: Any]? {
        guard FileManager.default.fileExists(atPath: binary) else { return nil }
        var a = args; a["session"] = session
        let json = (try? JSONSerialization.data(withJSONObject: a)) ?? Data()
        let argStr = String(data: json, encoding: .utf8) ?? "{}"
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: binary)
        proc.arguments = ["call", tool, argStr]
        let out = Pipe(); let err = Pipe()
        proc.standardOutput = out; proc.standardError = err
        let sem = DispatchSemaphore(value: 0)
        do {
            try proc.run()
            DispatchQueue.global().async { proc.waitUntilExit(); sem.signal() }
            _ = sem.wait(timeout: .now() + 1.5)
            if proc.isRunning { proc.terminate() }
            let data = out.fileHandleForReading.readDataToEndOfFile()
            return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        } catch { return nil }
    }

    /// 从 windows 数组挑 layer-0 主窗：跳过 window_sharing_indicator；优先在屏窗，再按 z_index 最大。
    static func pickMainWindow(_ arr: [[String: Any]]) -> (id: UInt32, bounds: CGRect)? {
        let filtered = arr.filter { ($0["kind"] as? String) != "window_sharing_indicator" }
        guard !filtered.isEmpty else { return nil }
        func bounds(of w: [String: Any]) -> CGRect {
            let b = w["bounds"] as? [String: Any] ?? [:]
            return CGRect(x: b["x"] as? CGFloat ?? 0, y: b["y"] as? CGFloat ?? 0,
                          width: b["width"] as? CGFloat ?? 0, height: b["height"] as? CGFloat ?? 0)
        }
        let onScreen = filtered.filter { ($0["is_on_screen"] as? Bool) ?? true }
        let pool = onScreen.isEmpty ? filtered : onScreen
        let win = pool.max(by: { ($0["z_index"] as? Int ?? 0) < ($1["z_index"] as? Int ?? 0) }) ?? pool[0]
        guard let wid = win["window_id"] as? Int else { return nil }
        return (UInt32(wid), bounds(of: win))
    }

    static func mainWindow(pid: pid_t) -> (id: UInt32, bounds: CGRect)? {
        guard let wins = call("list_windows", ["pid": Int(pid)]),
              let arr = wins["windows"] as? [[String: Any]] else { return nil }
        return pickMainWindow(arr)
    }
}

// ---------------------------------------------------------------------------
// 任务注册表（契约 2.1）
// ---------------------------------------------------------------------------

final class TaskRecord {
    var state: TaskState
    var handle: UInt64
    var savedFrame: CGRect?
    var bundle: String?
    var badge: BadgeOverlay?
    /// 停止打断标记：置位后本任务后续动作一律拒绝（真打断，不等队列跑完）。
    var cancelled: Bool = false

    init(state: TaskState, handle: UInt64, savedFrame: CGRect?, bundle: String?, badge: BadgeOverlay?) {
        self.state = state
        self.handle = handle
        self.savedFrame = savedFrame
        self.bundle = bundle
        self.badge = badge
    }
}

final class TaskRegistry {
    static let shared = TaskRegistry()

    private let lock = NSLock()
    private var records: [String: TaskRecord] = [:]
    private var seq = 0
    private let lockTimeout: TimeInterval = 2.0

    /// 2s 内拿不到锁就放弃本次操作并打日志，绝不把 stdin 输入循环楔死（看门狗）。
    private func tryLock(_ who: String) -> Bool {
        if lock.lock(before: Date(timeIntervalSinceNow: lockTimeout)) { return true }
        cuLog("[registry] 锁等待超时 \(lockTimeout)s（\(who)），放弃本次操作")
        return false
    }

    /// 身份色板：按启动顺序绑定，暂停 / 恢复不变。
    private let paletteHex: [String] = [
        "#ff9f0a", "#0a84ff", "#30d158", "#ff453a",
        "#bf5af2", "#64d2ff", "#ffd60a", "#ff375f",
    ]

    // MARK: 查询

    func snapshot() -> [TaskState] {
        guard tryLock("snapshot") else { return [] }
        defer { lock.unlock() }
        // 每次取快照都实时读屏 bounds，不信启动分配时的旧快照（虚拟屏位置可能被 OS 重排）。
        for rec in records.values {
            // 窗口绑定模式无任务屏，不回读 CGDisplayBounds(0)；bounds 用启动时解析的窗口 frame。
            if rec.state.windowBound { continue }
            rec.state.displayBounds = CGDisplayBounds(rec.state.displayID)
        }
        return records.values.map { $0.state }
    }

    func task(forPid pid: pid_t) -> TaskState? {
        guard tryLock("task(forPid:)") else { return nil }
        defer { lock.unlock() }
        return records.values.first { $0.state.pid == pid }?.state
    }

    func task(id: String) -> TaskState? {
        guard tryLock("task(id:)") else { return nil }
        defer { lock.unlock() }
        return records[id]?.state
    }

    func recordFor(pid: pid_t) -> TaskRecord? {
        guard tryLock("recordFor(pid:)") else { return nil }
        defer { lock.unlock() }
        return records.values.first { $0.state.pid == pid }
    }

    func recordFor(id: String) -> TaskRecord? {
        guard tryLock("recordFor(id:)") else { return nil }
        defer { lock.unlock() }
        return records[id]
    }

    // MARK: 生命周期

    func start(label: String, app: String?, pid pidArg: pid_t?, fifoPath: String? = nil,
               planTotal: Int? = nil) throws -> TaskState {
        // 1. 解析目标 pid / 名字 / bundle。
        var pid: pid_t
        var appName: String
        var bundle: String?
        var launchWindows: [[String: Any]]?
        if let pidArg {
            guard pidAlive(pidArg) else {
                throw TaskError(code: "E_TARGET_NOT_FOUND",
                                message: "目标 pid \(pidArg) 已不在运行（kill(pid,0) 失败）。")
            }
            pid = pidArg
            let ra = NSRunningApplication(processIdentifier: pidArg)
            appName = ra?.localizedName ?? "pid \(pidArg)"
            bundle = ra?.bundleIdentifier
        } else if let q = app, !q.isEmpty {
            if let found = findApp(q) {
                pid = found.processIdentifier
                appName = found.localizedName ?? q
                bundle = found.bundleIdentifier
            } else {
                // 未在运行：走 cua launch_app 后台起（不抢焦点），回执直接带 pid + windows。
                guard CuaBridge.available(),
                      let resp = CuaBridge.call("launch_app", ["name": q, "creates_new_application_instance": true]),
                      let lp = resp["pid"] as? Int, pidAlive(pid_t(lp)) else {
                    throw TaskError(code: "E_TARGET_NOT_FOUND",
                                    message: "没找到 \(q)，后台启动也未成功；先用 list_apps 核对，或直接给 pid。")
                }
                pid = pid_t(lp)
                appName = (resp["name"] as? String) ?? q
                bundle = resp["bundle_id"] as? String
                launchWindows = resp["windows"] as? [[String: Any]]
            }
        } else {
            throw TaskError(code: "E_TARGET_NOT_FOUND", message: "task start 要给 pid 或 app。")
        }

        // 2. 应用占用锁：同一 pid / bundle 已被别的 task 持有 → E_APP_BUSY，带持有者。
        guard tryLock("start:busy") else {
            throw TaskError(code: "E_REGISTRY_BUSY", message: "任务注册表锁超时，本次 start 已放弃，请重试。")
        }
        for rec in records.values {
            if rec.state.pid == pid { lock.unlock(); throw busyError(rec, reason: "pid") }
            if let b = bundle, !b.isEmpty, rec.bundle == b { lock.unlock(); throw busyError(rec, reason: "bundle") }
        }
        lock.unlock()

        // 3. 窗口绑定：解析 (pid, window_id)。本入口不再分配虚拟屏、不再搬窗、不再造
        //    CGVirtualDisplay。
        // 已由窗口绑定取代，勿启用：DisplayAllocator.allocate / move_in_handle_v2 /
        // CGVirtualDisplay 整套旧路径保留在 stop / GeometryGuard / shadow.m 中，新入口不调用。
        var winID: UInt32 = 0
        var winFrame: CGRect = .zero
        if let launchWindows, let picked = CuaBridge.pickMainWindow(launchWindows) {
            winID = picked.id; winFrame = picked.bounds
        } else if let picked = CuaBridge.mainWindow(pid: pid) {
            winID = picked.id; winFrame = picked.bounds
        }
        guard winID != 0 else {
            throw TaskError(code: "E_WINDOW_NOT_FOUND",
                            message: "pid \(pid)（\(appName)）没解析到可绑定的顶层窗口。",
                            payload: ["pid": Int(pid)])
        }
        // 拿不到窗口 frame 时回落主屏整屏 bounds（取景 / 抓帧的回退路径用）。
        if winFrame.isEmpty {
            winFrame = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        }

        // 4. 审计目录与流水路径（id 先定，目录与 logPath 保持一致）。
        let id = makeId()
        let home = FileManager.default.homeDirectoryForCurrentUser
        let taskDir = home.appendingPathComponent(".laji/tasks/\(id)", isDirectory: true)
        try? FileManager.default.createDirectory(at: taskDir, withIntermediateDirectories: true)
        let logPath = taskDir.appendingPathComponent("audit.jsonl").path

        let code = String(format: "dev-%02d", seq + 1)
        let colorHex = paletteHex[seq % paletteHex.count]
        seq += 1
        var state = TaskState(
            id: id, label: label, appName: appName, pid: pid,
            status: .running, actionCount: 0, startedAt: Date(),
            displayID: 0, displayBounds: winFrame,
            fifoPath: fifoPath ?? "", logPath: logPath,
            cursorInsideDisplay: false
        )
        state.planTotal = planTotal
        state.code = code
        state.colorHex = colorHex
        state.armed = true
        state.screenEmpty = false
        state.windowMaximized = false
        state.windowBound = true
        state.windowID = winID

        let badge = BadgeOverlay(pid: pid, displayID: 0, taskBounds: winFrame,
                                 colorHex: colorHex, text: "Laji · \(code)")
        let rec = TaskRecord(state: state, handle: 0, savedFrame: nil, bundle: bundle, badge: badge)

        guard tryLock("start:insert") else {
            throw TaskError(code: "E_REGISTRY_BUSY", message: "任务注册表锁超时，任务 \(id) 未登记，请重试。")
        }
        records[id] = rec
        lock.unlock()

        badge.show() // 窗口绑定模式下 show() 内部旁路，不贴浮标
        // decorateWallpaper 只服务旧虚拟屏壁纸；窗口绑定不烤壁纸。
        NSLog("[task] start id=%@ pid=%d app=%@ window=%u frame=%@ code=%@",
              id, pid, appName, winID, NSStringFromRect(winFrame), code)
        return state
    }

    func stop(_ id: String) throws {
        guard tryLock("stop") else {
            throw TaskError(code: "E_REGISTRY_BUSY", message: "注册表锁超时，stop \(id) 已放弃。")
        }
        guard let rec = records.removeValue(forKey: id) else {
            lock.unlock()
            throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(id)。")
        }
        DesktopControl.shared.interruptTask(id)
        rec.cancelled = true
        lock.unlock()

        Preview.shared.endCapture(pid: rec.state.pid)
        rec.badge?.hide()
        archiveLog(rec.state)
        if rec.state.windowBound {
            // 窗口绑定：只解绑，不搬窗、不撤屏（旧 move_out / release 路径对本记录不调用）。
            NSLog("[task] stop id=%@ pid=%d 窗口已解绑（未搬窗、未撤屏），日志已归档", id, rec.state.pid)
            return
        }
        if let saved = rec.savedFrame {
            _ = laji_shadow_move_out(rec.state.pid,
                                     Double(saved.origin.x), Double(saved.origin.y),
                                     Double(saved.size.width), Double(saved.size.height))
        }
        DisplayAllocator.shared.release(rec.state.displayID)
        NSLog("[task] stop id=%@ pid=%d 窗口已搬回主屏，虚拟屏已销毁，日志已归档", id, rec.state.pid)
    }

    /// 更新 plan 进度（progress op）；step / total 传 nil 的一侧保持不变。
    func setPlan(id: String, step: Int?, total: Int?) {
        guard tryLock("setPlan") else { return }
        defer { lock.unlock() }
        guard let rec = records[id] else { return }
        if let step { rec.state.planStep = step }
        if let total { rec.state.planTotal = total }
    }

    /// 更新自由文本步骤句（progress op 的 step_text）；空串清空。
    func setStepText(id: String, text: String) {
        guard tryLock("setStepText") else { return }
        defer { lock.unlock() }
        guard let rec = records[id] else { return }
        rec.state.stepText = text
    }

    /// 任务是否已被停止打断（动作前闸门用）。
    func isCancelled(id: String) -> Bool {
        guard tryLock("isCancelled") else { return false }
        defer { lock.unlock() }
        return records[id]?.cancelled ?? false
    }

    /// 给虚拟屏生成壁纸：低饱和中性抽象渐变打底，任务色只做 ≤8% 的薄叠色；
    /// 任务色实体只留在右下角角标（状态点 / 选中描边 / agent 光标在坞 UI 侧出）。
    /// 底部内嵌一条与系统 Dock 同款的半透明玻璃条（圆角 16、50px 图标），
    /// 保证虚拟屏整屏截图里每块屏底都能看到 Dock。
    private func decorateWallpaper(state: TaskState) {
        let dir = URL(fileURLWithPath: state.logPath).deletingLastPathComponent()
        let url = dir.appendingPathComponent("wallpaper.png")
        let w = Int(state.displayBounds.width)
        let h = Int(state.displayBounds.height)
        guard w > 0, h > 0,
              let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 32),
              let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx

        let cg = ctx.cgContext
        // 1) 中性低饱和抽象渐变：深石板蓝灰对角铺底，两块柔和光斑。
        let baseGrad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                  colors: [
                                    NSColor(red: 0.16, green: 0.19, blue: 0.25, alpha: 1).cgColor,
                                    NSColor(red: 0.10, green: 0.12, blue: 0.17, alpha: 1).cgColor,
                                  ] as CFArray, locations: [0, 1])!
        cg.drawLinearGradient(baseGrad, start: CGPoint(x: 0, y: CGFloat(h)),
                              end: CGPoint(x: CGFloat(w), y: 0), options: [])
        let blob1 = NSColor(red: 0.30, green: 0.34, blue: 0.42, alpha: 0.35)
        let blob2 = NSColor(red: 0.22, green: 0.26, blue: 0.34, alpha: 0.30)
        struct Blob { let color: NSColor; let cx: CGFloat; let cy: CGFloat; let r: CGFloat }
        let blobs: [Blob] = [
            Blob(color: blob1, cx: CGFloat(w) * 0.22, cy: CGFloat(h) * 0.72, r: CGFloat(w) * 0.34),
            Blob(color: blob2, cx: CGFloat(w) * 0.85, cy: CGFloat(h) * 0.28, r: CGFloat(w) * 0.30),
        ]
        for blob in blobs {
            let rg = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                colors: [blob.color.cgColor,
                                         NSColor.clear.cgColor] as CFArray,
                                locations: [0, 1])!
            cg.drawRadialGradient(rg, startCenter: CGPoint(x: blob.cx, y: blob.cy),
                                  startRadius: 0, endCenter: CGPoint(x: blob.cx, y: blob.cy),
                                  endRadius: blob.r, options: [])
        }

        // 2) 任务色薄叠色：整屏不超过 8% 不透明度。
        let base = colorFromHex(state.colorHex)
        base.withAlphaComponent(0.08).setFill()
        cg.fill(CGRect(x: 0, y: 0, width: w, height: h))

        // 3) 底部任务条：40px 高、居中、半透明玻璃圆角 12；左侧任务色状态点 + `code · appName`。
        //    不做假 Dock（macOS Dock 只在光标所在屏，虚拟屏上不常驻）。
        let tbLabel = "\(state.code) · \(state.appName)"
        let tbAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.white,
        ]
        let tbText = tbLabel.size(withAttributes: tbAttrs)
        let tbH: CGFloat = 40
        let padX: CGFloat = 16
        let dotR: CGFloat = 6
        let tbW = padX * 2 + dotR * 2 + 10 + tbText.width
        let tbRect = NSRect(x: (CGFloat(w) - tbW) / 2, y: 14, width: tbW, height: tbH)
        let tbPath = NSBezierPath(roundedRect: tbRect, xRadius: 12, yRadius: 12)
        NSColor(white: 1, alpha: 0.16).setFill()
        tbPath.fill()
        NSColor(white: 1, alpha: 0.10).setStroke()
        tbPath.stroke()
        let dotCenter = NSPoint(x: tbRect.minX + padX + dotR, y: tbRect.midY)
        let dotPath = NSBezierPath(ovalIn: NSRect(x: dotCenter.x - dotR, y: dotCenter.y - dotR,
                                                  width: dotR * 2, height: dotR * 2))
        base.withAlphaComponent(0.95).setFill()
        dotPath.fill()
        tbLabel.draw(at: NSPoint(x: dotCenter.x + dotR + 10, y: tbRect.midY - tbText.height / 2 - 1),
                     withAttributes: tbAttrs)

        // 4) 任务徽标由 BadgeOverlay 活面板贴在任务屏右上角；壁纸里不再烤右下角 chip（避免两套并存）。

        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        try? png.write(to: url)
        guard let screen = NSScreen.screens.first(where: {
            let num = $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32
            return num == state.displayID
        }) else { return }
        try? NSWorkspace.shared.setDesktopImageURL(url, for: screen, options: [:])
    }

    /// 停止时把 audit.jsonl 复制进同目录 archive/ 归档，原文件保留便于排查。
    private func archiveLog(_ state: TaskState) {
        let fm = FileManager.default
        let log = URL(fileURLWithPath: state.logPath)
        guard fm.fileExists(atPath: log.path) else { return }
        let dir = log.deletingLastPathComponent().appendingPathComponent("archive", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let stamp = TaskState.iso(Date()).replacingOccurrences(of: ":", with: "-")
        let dest = dir.appendingPathComponent("audit-\(stamp).jsonl")
        try? fm.copyItem(at: log, to: dest)
    }

    func pause(_ id: String) throws {
        guard tryLock("pause") else {
            throw TaskError(code: "E_REGISTRY_BUSY", message: "注册表锁超时，pause \(id) 已放弃。")
        }
        guard let rec = records[id] else {
            lock.unlock()
            throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(id)。")
        }
        DesktopControl.shared.interruptTask(id)
        rec.state.status = .paused
        lock.unlock()
        rec.badge?.hide()
    }

    func resume(_ id: String) throws {
        guard tryLock("resume") else {
            throw TaskError(code: "E_REGISTRY_BUSY", message: "注册表锁超时，resume \(id) 已放弃。")
        }
        guard let rec = records[id] else {
            lock.unlock()
            throw TaskError(code: "E_TASK_NOT_FOUND", message: "找不到 task \(id)。")
        }
        rec.state.status = .running
        lock.unlock()
        rec.badge?.show()
    }

    /// 退出清理：全部任务回搬窗口、撤屏、收徽标。
    func stopAll() {
        guard tryLock("stopAll") else { return }
        let all = Array(records.values)
        records.removeAll()
        lock.unlock()
        for rec in all {
            rec.badge?.hide()
            // 窗口绑定记录只解绑；旧搬回 / 撤屏路径仅对 display 模式记录调用。
            if rec.state.windowBound { continue }
            if let saved = rec.savedFrame {
                _ = laji_shadow_move_out(rec.state.pid,
                                         Double(saved.origin.x), Double(saved.origin.y),
                                         Double(saved.size.width), Double(saved.size.height))
            }
        }
        DisplayAllocator.shared.releaseAll()
    }

    func bumpAction(id: String) {
        guard tryLock("bumpAction") else { return }
        defer { lock.unlock() }
        records[id]?.state.actionCount += 1
    }

    fileprivate func setCursorInside(id: String, _ inside: Bool) {
        guard tryLock("setCursorInside") else { return }
        defer { lock.unlock() }
        records[id]?.state.cursorInsideDisplay = inside
    }

    func setScreenEmpty(id: String, _ empty: Bool) {
        guard tryLock("setScreenEmpty") else { return }
        defer { lock.unlock() }
        records[id]?.state.screenEmpty = empty
    }

    /// 置 / 撤人接管标记。接管期间动作闸门直接拒本任务所有自动动作。
    func setHumanTakeover(id: String, _ on: Bool) {
        guard tryLock("setHumanTakeover") else { return }
        defer { lock.unlock() }
        records[id]?.state.humanTakeover = on
    }

    func isHumanTakeover(id: String) -> Bool {
        guard tryLock("isHumanTakeover") else { return false }
        defer { lock.unlock() }
        return records[id]?.state.humanTakeover ?? false
    }

    func allRecords() -> [TaskRecord] {
        guard tryLock("allRecords") else { return [] }
        defer { lock.unlock() }
        return Array(records.values)
    }

    private func busyError(_ rec: TaskRecord, reason: String) -> TaskError {
        TaskError(
            code: "E_APP_BUSY",
            message: "应用 \(rec.state.appName)（\(reason)）已被 task \(rec.state.id)（\(rec.state.label)）持有，不能重复接管。",
            payload: [
                "owner_task_id": rec.state.id,
                "owner_label": rec.state.label,
                "owner_pid": Int(rec.state.pid),
            ]
        )
    }

    private func makeId() -> String {
        var bytes = [UInt8](repeating: 0, count: 4)
        _ = SecRandomCopyBytes(kSecRandomDefault, 4, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// 已由「按目标窗口取景」方案取代，勿再启用：面板/缩略图直接裁窗口 bounds，不再把窗 AX 铺满整屏。
    /// （历史遗留：此前调用曾触发驱动静默退出，根因仍列为 P0 候选，见 docs/cu-takeover.md。）
    private func maximizeTarget(pid: pid_t, displayBounds: CGRect) -> Bool {
        return false
    }
}

// ---------------------------------------------------------------------------
// 几何守卫（契约 5.6）：1s 轮询。
// 1. 非本任务窗口出现在任务屏 → 搬回主屏并记事件（只搬不拦）。
// 2. 光标进入任务屏边界 → 置 cursorInsideDisplay=true（只标记，不拦截）。
// ---------------------------------------------------------------------------

final class GeometryGuard {
    static let shared = GeometryGuard()

    private var started = false
    private let lock = NSLock()

    func start() {
        lock.lock()
        guard !started else { lock.unlock(); return }
        started = true
        lock.unlock()

        Thread.detachNewThread {
            let timer = Timer(timeInterval: 1.0, repeats: true) { _ in Self.shared.tick() }
            RunLoop.current.add(timer, forMode: .common)
            RunLoop.current.run()
        }
    }

    /// 白名单 pid：各任务目标 pid + 其派生子孙进程（sheet / 对话框 / 子助手窗口同属一家人，永不搬）。
    private func allowedPids(records: [TaskRecord]) -> Set<pid_t> {
        var roots = Set<pid_t>(records.map { $0.state.pid })
        roots.insert(ProcessInfo.processInfo.processIdentifier)
        // 系统外壳进程不参与驱逐判定。
        roots.insert(159)   // Window Server
        roots.insert(1644)  // 程序坞

        // ps 快照 pid → ppid，向下 walk 出所有子孙。
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-axo", "pid=,ppid="]
        let pipe = Pipe()
        ps.standardOutput = pipe
        ps.standardError = Pipe()
        do { try ps.run() } catch { return roots }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        ps.waitUntilExit()
        guard let text = String(data: data, encoding: .utf8) else { return roots }
        var children: [pid_t: [pid_t]] = [:]
        for line in text.split(separator: "\n") {
            let parts = line.split(separator: " ", omittingEmptySubsequences: true)
            guard parts.count == 2,
                  let p = pid_t(parts[0]), let q = pid_t(parts[1]) else { continue }
            children[q, default: []].append(p)
        }
        var allowed = roots
        var queue = Array(roots)
        while let cur = queue.popLast() {
            for child in children[cur] ?? [] where !allowed.contains(child) {
                allowed.insert(child)
                queue.append(child)
            }
        }
        return allowed
    }

    func tick() {
        let records = TaskRegistry.shared.allRecords()
        guard !records.isEmpty else { return }

        let main = DisplayAllocator.shared.mainDisplayBounds()
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                    kCGNullWindowID) as? [[String: Any]] else { return }

        let allowed = allowedPids(records: records)

        // 1. 逐屏：白名单窗口留在本屏；第三方窗口闯入才搬回主屏。
        for rec in records {
            // 窗口绑定模式：没有任务屏，守卫不做任何驱逐（否则会把用户自己的窗口当闯入者搬走）。
            if rec.state.windowBound { continue }
            // 每次实时读屏 bounds，不信分配时缓存的旧值。
            let bounds = CGDisplayBounds(rec.state.displayID)
            var hasOwnWindow = false

            for w in list {
                guard let owner = w[kCGWindowOwnerPID as String] as? pid_t, owner != 0 else { continue }
                // 只认普通应用窗口（layer 0）；菜单栏 / 状态栏 / 桌面层残留不参与驱逐判定。
                let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
                guard layer == 0 else { continue }
                guard let b = w[kCGWindowBounds as String] as? [String: CGFloat],
                      let x = b["X"], let y = b["Y"], let wd = b["Width"], let ht = b["Height"],
                      wd > 40, ht > 40 else { continue }
                let rect = CGRect(x: x, y: y, width: wd, height: ht)
                // 与搬入校验同一口径：窗口中心必须落进屏内才算闯入；贴着边缘的边角相交不算。
                let center = CGPoint(x: rect.midX, y: rect.midY)
                guard bounds.contains(center) else { continue }

                if allowed.contains(owner) {
                    hasOwnWindow = true
                    continue
                }
                // 未 arm（窗口还没搬入校验通过）期间不驱逐，避免把刚搬的自己人赶回去。
                guard rec.state.armed else { continue }
                let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
                NSLog("[geometry] 第三方 pid=%d(%@) rect=%@ 中心=%@ 落在 %@ 屏内，搬回主屏",
                      owner, ownerName, NSStringFromRect(rect),
                      NSStringFromPoint(center), NSStringFromRect(bounds))
                evictToMain(owner: owner, rect: rect, main: main)
                ActionFeed.shared.record(TaskAction(
                    ts: Date(), taskID: rec.state.id, op: "geometry",
                    target: "有窗口闯进 \(rec.state.code) 的屏，已搬回主屏", channel: "ax",
                    ok: true, errCode: nil, ms: 0, point: nil, elementBounds: rect,
                    app: ownerName, pid: owner))
            }

            if rec.state.armed {
                TaskRegistry.shared.setScreenEmpty(id: rec.state.id, !hasOwnWindow)
            }
        }

        // 2. 光标落在哪块任务屏（只标记）。
        let loc = NSEvent.mouseLocation
        let cg = CGPoint(x: loc.x, y: main.maxY - loc.y)
        for rec in records {
            let bounds = CGDisplayBounds(rec.state.displayID)
            TaskRegistry.shared.setCursorInside(id: rec.state.id, bounds.contains(cg))
        }
    }

    /// 把外部窗口挪回主屏的空闲位置（不记原位置——这是别人的窗口，不归我们管）。
    private func evictToMain(owner: pid_t, rect: CGRect, main: CGRect) {
        let axAppEl = axApp(owner)
        let wins = axWindows(axAppEl)
        guard let win = wins.first else { return }
        var to = CGPoint(x: main.minX + 40, y: main.minY + 60)
        guard let pv = AXValueCreate(.cgPoint, &to) else { return }
        AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, pv)
        NSLog("[geometry] 把 pid %d 的窗口从任务屏搬回主屏 %@", owner, NSStringFromPoint(to))
    }
}
