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
            try focusApp(running)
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

private func defaultPort(for scheme: String) -> Int? {
    switch scheme {
    case "http": return 80
    case "https": return 443
    default: return nil
    }
}

private func normalizePath(_ path: String) -> String {
    path.isEmpty ? "/" : path
}

/// Strictly compares an omnibox AXValue against the intended HTTP(S) target URL.
/// Accounts for Chrome's display normalization (omitted scheme, lowercased scheme/host,
/// default port, trailing slash on root path) while rejecting any host, port, path,
/// query, or fragment mismatch.
func navigationURLMatches(_ observedRaw: String, target targetRaw: String) -> Bool {
    guard let target = URLComponents(string: targetRaw),
          let targetScheme = target.scheme?.lowercased(),
          let targetHost = target.host?.lowercased(),
          !targetHost.isEmpty,
          target.user == nil, target.password == nil else {
        return false
    }
    let observed = observedRaw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !observed.isEmpty,
          observed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
        return false
    }
    let candidateString: String
    if observed.range(of: "://") != nil {
        candidateString = observed
    } else {
        candidateString = "\(targetScheme)://\(observed)"
    }
    guard let actual = URLComponents(string: candidateString),
          let actualScheme = actual.scheme?.lowercased(),
          let actualHost = actual.host?.lowercased(),
          !actualHost.isEmpty,
          actual.user == nil, actual.password == nil else {
        return false
    }
    if actualScheme != targetScheme { return false }
    if actualHost != targetHost { return false }
    let targetPort = target.port ?? defaultPort(for: targetScheme)
    let actualPort = actual.port ?? defaultPort(for: actualScheme)
    if targetPort != actualPort { return false }
    if normalizePath(actual.percentEncodedPath) != normalizePath(target.percentEncodedPath) { return false }
    let targetQuery = (target.percentEncodedQuery?.isEmpty ?? true) ? nil : target.percentEncodedQuery
    let actualQuery = (actual.percentEncodedQuery?.isEmpty ?? true) ? nil : actual.percentEncodedQuery
    if actualQuery != targetQuery { return false }
    let targetFragment = (target.percentEncodedFragment?.isEmpty ?? true) ? nil : target.percentEncodedFragment
    let actualFragment = (actual.percentEncodedFragment?.isEmpty ?? true) ? nil : actual.percentEncodedFragment
    if actualFragment != targetFragment { return false }
    return true
}

/// If Chrome's omnibox appended a selected inline-autocomplete suffix after the typed URL,
/// returns true when the unselected prefix matches `target`.
private func hasTrailingAutocompleteSelection(_ field: AXUIElement, observed: String, target: String) -> Bool {
    guard let raw = axCopy(field, kAXSelectedTextRangeAttribute as String),
          CFGetTypeID(raw) == AXValueGetTypeID() else {
        return false
    }
    var range = CFRange()
    guard AXValueGetValue(raw as! AXValue, .cfRange, &range),
          range.location > 0, range.length > 0 else {
        return false
    }
    let utf16 = observed.utf16
    guard range.location + range.length == utf16.count,
          let endIdx = utf16.index(utf16.startIndex, offsetBy: range.location, limitedBy: utf16.endIndex),
          let prefix = String(utf16[..<endIdx]) else {
        return false
    }
    return navigationURLMatches(prefix, target: target)
}

private func sanitizeObservedURL(_ raw: String?) -> String {
    guard let raw else { return "<nil>" }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return "<empty>" }
    if trimmed.count > 96 { return String(trimmed.prefix(96)) + "…" }
    return trimmed
}

func chromeNavigate(_ pid: pid_t, text: String, select: Bool, awaitTitle: Bool = true) throws -> [String: Any] {
    guard validNavigationURL(text), text.utf8.count <= 1024 else {
        throw DriverError("需要完整的 HTTP(S) 网址（最多 1024 字节）。")
    }
    let start = uptime
    let session = try ChromeGuard(pid)
    let oldTitle = axString(session.window, "AXTitle")
    if select {
        try session.check()
        try pressChordToPid("cmd+l", pid: pid)
        // A new tab can replace its temporary omnibox. Require two consecutive
        // samples of the same field before the first write. Never retry Enter.
        var candidate: AXUIElement?
        let settled = try session.wait(0.65) {
            let current = chromeAddressField(pid)
            defer { candidate = current }
            guard let current, let previous = candidate else { return false }
            return CFEqual(current, previous)
        }
        guard settled else {
            throw DriverError("地址栏焦点尚未稳定，未输入。",code:"E_REOBSERVE")
        }
    }
    guard let field = chromeAddressField(pid) else {
        throw DriverError("未确认 Chrome 地址栏焦点，未输入。")
    }

    try session.check()
    var inputMode = "ax_value"
    let axStatus = AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFTypeRef)
    var matched = false
    if axStatus == .success {
        matched = try session.wait(0.25, until: {
            guard let v = readElementValue(field) else { return false }
            return navigationURLMatches(v, target: text)
        })
    }

    if !matched {
        inputMode = "type"
        try session.check()
        guard let activeField = chromeAddressField(pid), CFEqual(activeField, field) else {
            throw DriverError("地址栏已变化，未继续输入或提交。", code:"E_INTERRUPTED")
        }
        if select {
            // Re-select so fallback typing replaces any partial/stale text cleanly.
            try pressChordToPid("cmd+a", pid: pid)
            usleep(20_000)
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
        matched = try session.wait(0.55, until: {
            guard let v = readElementValue(field) else { return false }
            if navigationURLMatches(v, target: text) { return true }
            return hasTrailingAutocompleteSelection(field, observed: v, target: text)
        })
        if matched, let v = readElementValue(field),
           !navigationURLMatches(v, target: text),
           hasTrailingAutocompleteSelection(field, observed: v, target: text) {
            try session.check()
            guard let current = chromeAddressField(pid), CFEqual(field, current) else {
                throw DriverError("地址栏焦点变化，已中断输入。", code: "E_INTERRUPTED")
            }
            try pressChordToPid("delete", pid: pid)
            matched = try session.wait(0.35, until: {
                guard let after = readElementValue(current) else { return false }
                return navigationURLMatches(after, target: text)
            })
        }
    }

    let typedAt = uptime
    guard matched,
          let current = chromeAddressField(pid), CFEqual(field, current),
          let finalValue = readElementValue(current),
          navigationURLMatches(finalValue, target: text) else {
        let observed = sanitizeObservedURL(readElementValue(chromeAddressField(pid) ?? field))
        throw DriverError("未确认地址栏和完整网址，未按回车（实际：\(observed)）。请重新读取窗口。")
    }
    try session.check()
    let returnAt = uptime
    try pressChordToPid("return", pid: pid)
    var result: [String: Any] = ["action": select ? "navigate" : "type_return",
                                 "pid": Int(pid), "via": "pid", "key": "return",
                                 "input_mode": inputMode]
    let gap = Int((returnAt - typedAt) * 1000)
    var note = "输入结束至回车 \(gap) ms（\(inputMode)）"
    if select && awaitTitle {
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
