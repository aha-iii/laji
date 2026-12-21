import AppKit
import CoreMedia

// Only the driver can attach the PID, window, run and approval context.
func checkedSteps(_ request: [String: Any]) throws -> [[String: Any]] {
    guard let steps = request["steps"] as? [[String: Any]], (1...8).contains(steps.count) else {
        throw DriverError("sequence 需要 1–8 步。")
    }
    let keys: Set<String> = ["cmd+f", "cmd+a", "tab", "shift+tab", "escape", "left", "right",
                             "up", "down", "home", "end", "pagedown", "pageup"]
    for step in steps {
        let fields = Set(step.keys)
        switch step["action"] as? String {
        case "type":
            if fields == ["action", "text"], let text = step["text"] as? String,
               (1...512).contains(text.utf8.count), text.rangeOfCharacter(from: .controlCharacters) == nil { continue }
        case "key":
            if fields == ["action", "key"], let key = step["key"] as? String, keys.contains(key) { continue }
        case "click", "wait_for":
            if fields == ["action", "name"], let name = step["name"] as? String,
               !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.count <= 100 { continue }
        default: break
        }
        throw DriverError("队列含不支持的操作或参数，整批未执行。提交类动作须单独确认。")
    }
    return steps
}

private struct BoundWindow {
    let pid: pid_t
    let window: AXUIElement
    let name: String
    let human: Date?

    init(_ request: [String: Any], label: String) throws {
        try requireTrusted()
        guard let app = request["app"] as? String, !app.isEmpty else { throw DriverError("必须明确指定应用。") }
        let target = try resolveTarget(pidArg: nil, appQuery: app, allowFrontmost: false)
        pid = target.pid
        name = target.name
        guard app.caseInsensitiveCompare(name) == .orderedSame || app == target.app?.bundleIdentifier,
              isFrontmost(pid), let raw = axCopy(axApp(pid), "AXFocusedWindow") else {
            throw DriverError("需要准确的前台应用名和已聚焦的窗口。")
        }
        window = raw as! AXUIElement
        try beginDesktopAction(request, pid: pid, app: name, action: label)
        let budget = approvalSeconds(request["timeout_ms"] as? Int)
        try ensureApproval(app: target.app, name: name, deadline:ProcessInfo.processInfo.systemUptime + budget)
        DesktopControl.shared.armTakeover()
        human = InputGate.shared.lastInput
        try check()
    }

    func check() throws {
        try DesktopControl.shared.check()
        guard !InputGate.shared.isPaused, InputGate.shared.lastInput == human,
              isFrontmost(pid), let active = axCopy(axApp(pid), "AXFocusedWindow"),
              CFEqual(window, active) else {
            throw DriverError("用户输入或窗口变化，剩余操作已取消。", code: "E_INTERRUPTED")
        }
    }

    func windowID() throws -> CGWindowID {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        guard let rect = axFrame(window), let all = list as? [[String: Any]] else {
            throw DriverError("窗口位置不可用。")
        }
        let ids = all.compactMap { item -> CGWindowID? in
            guard item[kCGWindowOwnerPID as String] as? pid_t == pid,
                  item[kCGWindowLayer as String] as? Int == 0,
                  let b = item[kCGWindowBounds as String] as? [String: CGFloat],
                  let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"],
                  abs(rect.minX-x) < 3, abs(rect.minY-y) < 3,
                  abs(rect.width-w) < 3, abs(rect.height-h) < 3 else { return nil }
            return item[kCGWindowNumber as String] as? CGWindowID
        }
        let bound = TaskRegistry.shared.task(forPid: pid)?.windowID ?? 0
        guard ids.count == 1, let id = ids.first, bound == 0 || id == bound else {
            throw DriverError("无法唯一确认窗口，已停止。")
        }
        return id
    }
}

func opSequence(_ request: [String: Any]) throws -> Any {
    let steps = try checkedSteps(request)
    let target = try BoundWindow(request, label: "正在核对操作计划")
    let id = try target.windowID()
    let start = ProcessInfo.processInfo.systemUptime
    var done = 0
    var timings = [Int]()
    var unverifiedClick = false
    do {
        for step in steps {
            try target.check()
            let before = ProcessInfo.processInfo.systemUptime
            guard before - start < 12, try target.windowID() == id else {
                throw DriverError("窗口变化或本地执行超时。")
            }
            var args = step
            args["op"] = "write"
            args["pid"] = Int(target.pid)
            args["run_id"] = request["run_id"]
            let action = step["action"] as? String ?? ""
            if unverifiedClick && action != "wait_for" {
                throw DriverError("前一步点击效果未核实，后续输入未执行。请先观察目标窗口。",code:"E_WRITE_UNCERTAIN")
            }
            if let name = step["name"] as? String {
                // Resolve against a new snapshot, never an index from before a click.
                let deadline = before + (action == "wait_for" ? 1.6 : 0.45)
                repeat {
                    try target.check()
                    _ = try opRead(["pid": Int(target.pid)], window: 0, maxChars: MAX_CHARS, preferredWindow: target.window)
                    if let snap = snapshotFor(target.pid) {
                        let matches = snap.elements.indices.filter { snap.elements[$0].name == name }
                        if matches.count > 1 { throw DriverError("同名控件不唯一。") }
                        if let index = matches.first {
                            args["index"] = index
                            args["snapshot"] = snap.id
                            break
                        }
                    }
                    usleep(35_000)
                } while ProcessInfo.processInfo.systemUptime < deadline
                guard args["index"] != nil else { throw DriverError("未找到指定控件。") }
            }
            try target.check()
            if action != "wait_for" {
                let receipt = try auditWrap(args) { try opWrite(args) } as? [String:Any]
                unverifiedClick = action == "click" && receipt?["verified"] as? Bool != true
            } else {
                unverifiedClick = false
            }
            done += 1
            timings.append(Int((ProcessInfo.processInfo.systemUptime-before)*1000))
            emit(["id": request["id"] ?? 0, "event": "step", "done": done, "total": steps.count])
        }
        try target.check()
    } catch {
        let code = (error as? DriverError)?.code ?? (error as? TaskError)?.code
        throw DriverError("已完成 \(done)/\(steps.count)，当前步可能部分执行，勿重放。\(error)", code: code)
    }
    var result: [String: Any] = ["action": "sequence", "completed": done, "ms": timings,
                                  "note": "已完成 \(done) 步，每步毫秒 \(timings)"]
    if unverifiedClick {
        result["verified"] = false
        result["action_state"] = "uncertain"
        result["note"] = "最后一次点击已派发，效果待核实，勿重放。"
    }
    if request["observe"] as? Bool != false {
        do {
            result["observation"] = try opRead(["pid": Int(target.pid)], window: 0, maxChars: 2400, preferredWindow: target.window)
        } catch { result["observation_error"] = String(describing: error) }
    }
    return result
}

private func smallJPEG(_ frame: CGImage) -> String? {
    let width = min(896, frame.width)
    let height = min(1024, max(1, frame.height * width / frame.width))
    guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    ctx.draw(frame, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let image = ctx.makeImage(),
          let data = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.72]),
          data.count <= 512 * 1024 else { return nil }
    return data.base64EncodedString()
}

// Bounded live observation. Frame payloads are not audit events or model history.
func opWatch(_ request: [String: Any]) throws -> Any {
    guard Indicator.started, Preview.shared.enabled, FocusPolicy.shared.canShowPanel,
          CGPreflightScreenCaptureAccess() else { throw DriverError("窗口采集不可用，未发送画面。") }
    let target = try BoundWindow(request, label: "正在观察窗口变化")
    let id = try target.windowID()
    Preview.shared.attach(pid: target.pid, name: target.name, window: id)
    var last = [UInt8]()
    var count = 0
    let deadline = ProcessInfo.processInfo.systemUptime + 1.8
    repeat {
        try target.check()
        guard FocusPolicy.shared.canShowPanel, try target.windowID() == id else { throw DriverError("窗口或显示策略已变。") }
        if let image = Preview.shared.scanFrame(pid: target.pid, window: id, after: .zero) {
            let sample = pageSample(image)
            if (last.isEmpty || pageChanged(last, sample)), let encoded = smallJPEG(image) {
                try target.check()
                last = sample
                count += 1
                emit(["id": request["id"] ?? 0, "event": "frame", "seq": count, "jpeg": encoded])
            }
        }
        for _ in 0..<8 { try DesktopControl.shared.check(); usleep(20_000) }
    } while count < 8 && ProcessInfo.processInfo.systemUptime < deadline
    try target.check()
    guard count > 0 else { throw DriverError("未收到目标窗口画面。") }
    return ["frames": count]
}
