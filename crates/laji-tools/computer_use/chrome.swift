import AppKit
import CoreMedia

// A bounded local sequence. It never switches apps, follows a new window or retries a key.
private var uptime: Double { ProcessInfo.processInfo.systemUptime }

private struct ChromeGuard {
    let pid: pid_t
    let window: AXUIElement
    let human: Date?

    init(_ pid: pid_t) throws {
        guard let running = NSRunningApplication(processIdentifier: pid),
              running.bundleIdentifier == "com.google.Chrome" else {
            throw DriverError("目标不是 Google Chrome，未执行。")
        }
        // 如果 Chrome 不在前台且策略允许，自动激活并短暂等待其获得前台焦点，避免死锁。
        if !isFrontmost(pid) && FocusPolicy.shared.level != .none {
            focusApp(running)
            let deadline = uptime + 0.5
            while uptime < deadline && !isFrontmost(pid) {
                usleep(20_000)
            }
        }
        human = InputGate.shared.lastInput
        guard isFrontmost(pid), let raw = axCopy(axApp(pid), "AXFocusedWindow") else {
            throw DriverError("需前台 Google Chrome 窗口，未执行。请先检查目标或显式 focus。")
        }
        self.pid = pid
        window = raw as! AXUIElement
        if let bound = TaskRegistry.shared.task(forPid: pid)?.windowID, bound != 0,
           visibleChromeWindow(pid) != bound {
            throw DriverError("当前 Chrome 窗口与绑定任务不一致，已中断。")
        }
        try check()
    }

    func check() throws {
        try DesktopControl.shared.check()
        guard !InputGate.shared.isPaused, InputGate.shared.lastInput == human,
              isFrontmost(pid), let current = axCopy(axApp(pid), "AXFocusedWindow"),
              CFEqual(window, current) else {
            throw DriverError("检测到用户输入或焦点变化，已中断。重新观察后再操作。", code: "E_INTERRUPTED")
        }
    }

    func wait(_ seconds: Double, until ready: () -> Bool) throws -> Bool {
        let deadline = uptime + seconds
        repeat {
            try check()
            if ready() { return true }
            usleep(16_000)
        } while uptime < deadline
        return false
    }
}

func chromeNavigate(_ pid: pid_t, text: String, select: Bool) throws -> [String: Any] {
    guard validNavigationURL(text), text.utf8.count <= 1024 else {
        throw DriverError("需要完整的 HTTP(S) 网址（最多 1024 字节）。")
    }
    let start = uptime
    let session = try ChromeGuard(pid)
    let oldTitle = axString(session.window, "AXTitle")
    if select {
        try session.check()
        try pressChordToPid("cmd+l", pid: pid)
        _ = try session.wait(0.6) { chromeAddressField(pid) != nil }
    }
    guard let field = chromeAddressField(pid) else {
        throw DriverError("未确认 Chrome 地址栏焦点，未输入。")
    }
    // One Unicode event per scalar for Chromium. Recheck focus before each chunk.
    var index = 0
    try typeIntoPid(text, pid: pid) {
        defer { index += 1 }
        if index % 8 == 0 {
            try session.check()
            guard let current = chromeAddressField(pid), CFEqual(field, current) else {
                throw DriverError("地址栏焦点变化，已中断输入。", code: "E_INTERRUPTED")
            }
        }
    }
    let typedAt = uptime
    guard try session.wait(0.55, until: { readElementValue(field) == text }),
          let current = chromeAddressField(pid), CFEqual(field, current),
          readElementValue(current) == text else {
        throw DriverError("未确认地址栏和完整网址，未按回车。请重新读取窗口。")
    }
    try session.check()
    let returnAt = uptime
    try pressChordToPid("return", pid: pid)
    var result: [String: Any] = ["action": select ? "navigate" : "type_return",
                                 "pid": Int(pid), "via": "pid", "key": "return"]
    let gap = Int((returnAt - typedAt) * 1000)
    var note = "输入结束至回车 \(gap) ms"
    if select {
        let changed = try session.wait(1.2) {
            guard let title = axString(session.window, "AXTitle") else { return false }
            return !title.isEmpty && title != oldTitle
        }
        note += changed ? "，窗口标题已变化，请核对页面" : "，未确认页面更新，勿重复提交"
    }
    result["note"] = note + "，本地耗时 \(Int((uptime - start) * 1000)) ms"
    return result
}

// Compare a small luminance sample, ignoring the browser toolbar.
func pageSample(_ image: CGImage) -> [UInt8] {
    var pixels = [UInt8](repeating: 0, count: 64 * 48)
    pixels.withUnsafeMutableBytes { buf in
        let ctx = CGContext(data: buf.baseAddress, width: 64, height: 48, bitsPerComponent: 8,
                            bytesPerRow: 64, space: CGColorSpaceCreateDeviceGray(),
                            bitmapInfo: CGImageAlphaInfo.none.rawValue)
        ctx?.draw(image, in: CGRect(x: 0, y: 0, width: 64, height: 48))
    }
    return Array(pixels.prefix(64 * 40))
}

func pageChanged(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    guard a.count == b.count, !a.isEmpty else { return false }
    return zip(a, b).reduce(0) { $0 + (abs(Int($1.0) - Int($1.1)) > 12 ? 1 : 0) } > a.count / 40
}

func pageSheet(_ frames: [CGImage]) -> CGImage? {
    guard let first = frames.first, frames.count <= 4 else { return nil }
    let w = min(first.width, frames.count == 1 ? 1440 : 960)
    let h = max(1, min(1280, w * first.height / first.width))
    let cols = min(2, frames.count), rows = (frames.count + cols - 1) / cols
    guard let ctx = CGContext(data: nil, width: cols * w, height: rows * h, bitsPerComponent: 8,
                              bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    ctx.setFillColor(gray: 0.16, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: cols * w, height: rows * h))
    for (i, frame) in frames.enumerated() {
        let scale = min(CGFloat(w)/CGFloat(frame.width), CGFloat(h)/CGFloat(frame.height))
        ctx.draw(frame, in: CGRect(x: CGFloat(i % cols * w), y: CGFloat((rows - 1 - i / cols) * h),
                                  width: CGFloat(frame.width)*scale, height: CGFloat(frame.height)*scale))
    }
    return ctx.makeImage()
}

private func visibleChromeWindow(_ pid: pid_t) -> CGWindowID? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    guard let windows = list as? [[String: Any]],
          let first = windows.first(where: {
              $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0
          }), let bounds = first[kCGWindowBounds as String] as? [String: CGFloat],
          (bounds["Width"] ?? 0) > 200, (bounds["Height"] ?? 0) > 200 else { return nil }
    return first[kCGWindowNumber as String] as? CGWindowID
}

func chromePageScan(_ pid: pid_t, args: [String: Any]) throws -> [String: Any] {
    let count = args["pages"] as? Int ?? 1
    guard args["window"] == nil, (1...4).contains(count), let path = args["output_path"] as? String,
          Indicator.started, Preview.shared.enabled, FocusPolicy.shared.canShowPanel,
          CGPreflightScreenCaptureAccess() else {
        throw DriverError("page_scan 需要 1–4 页、窗口采集与录屏权限。未翻页。")
    }
    let start = uptime
    let session = try ChromeGuard(pid)
    let bound = TaskRegistry.shared.task(forPid: pid)?.windowID ?? 0
    guard let wid = visibleChromeWindow(pid), bound == 0 || bound == wid else {
        throw DriverError("未确认 Chrome 窗口，未翻页。")
    }
    let title = axString(session.window, "AXTitle")
    Preview.shared.attach(pid: pid, name: "Google Chrome", window: wid)
    let now = { CMClockGetTime(CMClockGetHostTimeClock()) }
    var frame: CGImage?
    guard try session.wait(1.2, until: {
        frame = Preview.shared.scanFrame(pid: pid, window: wid, after: .zero)
        return frame != nil
    }), let initial = frame else { throw DriverError("未获取实时画面，未翻页。请用 read 或 screenshot。") }
    var previous = pageSample(initial)
    var frames: [CGImage] = []
    var sent = 0
    for _ in 0..<count {
        try session.check()
        guard visibleChromeWindow(pid) == wid, axString(session.window, "AXTitle") == title,
              chromeAddressField(pid) == nil else { break }
        try session.check()
        let mark = now()
        try pressChordToPid("pagedown", pid: pid)
        sent += 1
        var candidate: CGImage?
        var last = previous
        var sampled: CGImage?
        var changedAt = uptime
        _ = try session.wait(0.85) {
            if let image = Preview.shared.scanFrame(pid: pid, window: wid, after: mark), image !== sampled {
                sampled = image
                let sample = pageSample(image)
                if pageChanged(last, sample) { changedAt = uptime }
                last = sample
                candidate = pageChanged(previous, sample) ? image : nil
            }
            return candidate != nil && uptime - changedAt >= 0.14
        }
        guard let image = candidate, visibleChromeWindow(pid) == wid,
              axString(session.window, "AXTitle") == title else { break }
        frames.append(image)
        previous = last
    }
    try session.check()
    var note = "Page Down 已发 \(sent) 次，检测到 \(frames.count) 次画面变化"
    if frames.isEmpty { note += "，未确认滚动，请观察当前页面" }
    else if let sheet = pageSheet(frames),
            let png = NSBitmapImageRep(cgImage: sheet).representation(using: .png, properties: [:]) {
        do {
            let url = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try png.write(to: url, options: .atomic)
            note += "，按从左到右、从上到下查看，拼图不可用于坐标点击"
        } catch { note += "，保存画面失败，勿重复翻页" }
    }
    return ["action": "page_scan", "pid": Int(pid), "note": note + "，本地耗时 \(Int((uptime-start)*1000)) ms"]
}
