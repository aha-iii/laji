import AppKit

private let mint = NSColor(srgbRed: 0.43, green: 0.95, blue: 0.79, alpha: 1)
private let coral = NSColor(srgbRed: 1, green: 0.47, blue: 0.47, alpha: 1)

/// 非激活面板上第一次按下就执行。保留 NSButton 的键盘和辅助功能语义。
final class BarButton: NSButton {
    var tint = NSColor.white
    var fill = NSColor.clear
    private var hovered = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        if isEnabled { sendAction(action, to: target) }
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas where area.owner === self { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }

    func configure(_ label: String, symbol: String, tint: NSColor = .white, fill: NSColor = .clear) {
        self.tint = tint
        self.fill = fill
        isBordered = false
        title = label
        setAccessibilityLabel(label)
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)?
            .withSymbolConfiguration(.init(pointSize: 13, weight: .semibold))
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds, xRadius: 11, yRadius: 11)
        fill.setFill()
        path.fill()
        if hovered {
            NSColor.white.withAlphaComponent(0.11).setFill()
            path.fill()
        }
        let label = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: tint
        ])
        let showText = bounds.width > 40 || image == nil
        let iconWidth = image?.size.width ?? 0
        let gap: CGFloat = image != nil && showText ? 5 : 0
        let x = floor((bounds.width - iconWidth - gap - (showText ? label.size().width : 0)) / 2)
        if let image {
            let rect = NSRect(x: x, y: floor(bounds.midY - image.size.height / 2),
                              width: iconWidth, height: image.size.height)
            NSGraphicsContext.current?.cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
            image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            tint.setFill()
            rect.fill(using: .sourceAtop)
            NSGraphicsContext.current?.cgContext.endTransparencyLayer()
        }
        if showText {
            label.draw(at: NSPoint(x: x + iconWidth + gap, y: floor(bounds.midY - label.size().height / 2)))
        }
    }
}

final class ControlBar: NSView {
    static let size = NSSize(width: 476, height: 58)
    let preview = BarButton(frame: NSRect(x: 267, y: 11, width: 36, height: 36))
    let tasks = BarButton(frame: NSRect(x: 209, y: 11, width: 56, height: 36))
    let pause = BarButton(frame: NSRect(x: 316, y: 11, width: 72, height: 36))
    let stop = BarButton(frame: NSRect(x: 394, y: 11, width: 72, height: 36))
    private let title = NSTextField(labelWithString: "")
    private let detail = NSTextField(labelWithString: "")
    private let badge = NSImageView(frame: NSRect(x: 20, y: 19, width: 20, height: 20))
    private var accent = mint

    override var mouseDownCanMoveWindow: Bool { true }

    init() {
        super.init(frame: NSRect(origin: .zero, size: Self.size))
        for label in [title, detail] {
            label.lineBreakMode = .byTruncatingTail
            label.cell?.wraps = false
            label.maximumNumberOfLines = 1
            addSubview(label)
        }
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .white
        detail.font = .systemFont(ofSize: 11.5, weight: .regular)
        detail.textColor = NSColor(white: 0.74, alpha: 1)
        addSubview(badge)
        for button in [preview, tasks, pause, stop] { addSubview(button) }
        stop.configure("停止", symbol: "stop.fill", tint: coral, fill: coral.withAlphaComponent(0.14))
        stop.toolTip = "停止本轮桌面操作"
        tasks.toolTip = "打开任务坞"
    }

    required init?(coder: NSCoder) { fatalError() }

    func update(app: String, action: String, state: DesktopControl.State, count: Int, showingPreview: Bool) {
        let paused = state == .paused
        let stopped = state == .stopped
        accent = paused ? .systemOrange : (stopped ? coral : mint)
        let symbol = paused ? "pause.fill" : (stopped ? "stop.fill" : "cursorarrow.motionlines")
        badge.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Laji")
        badge.contentTintColor = accent
        title.stringValue = app
        detail.stringValue = paused ? "已暂停" : (stopped ? "桌面操作已停止" : action)
        tasks.isHidden = count < 2
        if count > 1 { tasks.configure(String(count), symbol: "square.stack.3d.up") }
        let labelWidth: CGFloat = stopped ? 396 : (count > 1 ? 152 : 206)
        title.frame = NSRect(x: 54, y: 29, width: labelWidth, height: 19)
        detail.frame = NSRect(x: 54, y: 11, width: labelWidth, height: 17)
        title.toolTip = app
        detail.toolTip = detail.stringValue
        pause.configure(paused ? "继续" : "暂停", symbol: paused ? "play.fill" : "pause.fill",
                        tint: paused ? mint : .white, fill: NSColor.white.withAlphaComponent(0.09))
        preview.toolTip = showingPreview ? "收起窗口预览" : "查看窗口预览"
        preview.configure(preview.toolTip ?? "预览", symbol: showingPreview ? "eye.fill" : "eye",
                          tint: showingPreview ? mint : .white)
        for button in [preview, pause, stop] { button.isHidden = stopped }
        if stopped { tasks.isHidden = true }
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 21, yRadius: 21)
        NSColor(srgbRed: 0.065, green: 0.072, blue: 0.09, alpha: 0.78).setFill()
        outline.fill()
        NSColor.white.withAlphaComponent(0.20).setStroke()
        outline.stroke()
        accent.withAlphaComponent(0.16).setFill()
        NSBezierPath(roundedRect: NSRect(x: 12, y: 11, width: 36, height: 36), xRadius: 13, yRadius: 13).fill()
        if !pause.isHidden {
            NSColor.white.withAlphaComponent(0.15).setFill()
            NSRect(x: 308, y: 18, width: 1, height: 22).fill()
        }
    }
}

/// 只有一个主控制面。主线程负责 AppKit，动作线程只发布目标和当前步骤。
final class Indicator: NSObject, NSWindowDelegate {
    static let shared = Indicator()
    private(set) static var started = false
    private var panel: NSPanel?
    private var bar: ControlBar?
    private var pulse: NSPanel?
    private lazy var glow = WindowGlow()
    private var observedWindow: CGWindowID = 0
    private var glowMode: WindowGlow.Mode? = nil
    private var hideWork: DispatchWorkItem?
    private var target: DesktopControl.Target?
    private var pid: pid_t = 0
    private var app = ""
    private var action = ""
    private var taskCount = 0
    private var manuallyPositioned = false
    private var lastAction = Date.distantPast
    private var tuckedAway = false
    private var busy = false
    var isBusy: Bool { busy }
    func allowsPreview(pid: pid_t) -> Bool {
        self.pid == pid && state != .stopped
    }
    private let rectLock = NSLock()
    private var rect = CGRect.zero
    var hitRect: CGRect {
        rectLock.lock()
        defer { rectLock.unlock() }
        return rect
    }

    func start() {
        let bar = ControlBar()
        let blur = NSVisualEffectView(frame: bar.bounds)
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.appearance = NSAppearance(named: .darkAqua)
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 21
        blur.layer?.masksToBounds = true
        blur.addSubview(bar)
        let panel = NSPanel(contentRect: bar.bounds, styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.contentView = blur
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.sharingType = ProcessInfo.processInfo.environment["LAJI_CU_PREVIEW_SHARE"] == "0" ? .none : .readOnly
        panel.delegate = self
        self.panel = panel
        Indicator.started = true
        self.bar = bar
        bar.preview.target = self
        bar.preview.action = #selector(togglePreview)
        bar.tasks.target = self
        bar.tasks.action = #selector(showTasks)
        bar.pause.target = self
        bar.pause.action = #selector(togglePause)
        if InputGate.shared.tapInstalled { bar.stop.toolTip = "停止本轮桌面操作（连按两次 Esc）" }
        bar.stop.target = self
        bar.stop.action = #selector(stop)
        InputGate.shared.onPause = { [weak self] _ in self?.refresh() }
        InputGate.shared.onResume = { [weak self] in self?.refresh() }
        _ = FocusPolicy.shared.observe { [weak self] _ in
            DispatchQueue.main.async { self?.refresh() }
        }
    }

    func windowWillMove(_ notification: Notification) { manuallyPositioned = true }
    func windowDidMove(_ notification: Notification) { syncRect() }

    private func syncRect() {
        rectLock.lock()
        defer { rectLock.unlock() }
        guard let panel, panel.isVisible else { rect = .zero; return }
        let f = panel.frame
        rect = CGRect(x: f.minX, y: (NSScreen.screens.first?.frame.maxY ?? 0) - f.maxY,
                      width: f.width, height: f.height)
    }

    func note(target: DesktopControl.Target, pid: pid_t, app: String, action: String, observing: Bool = false) {
        DispatchQueue.main.async {
            guard self.panel != nil else { return }
            if self.pid != pid { Preview.shared.clearOtherTarget(pid: pid) }
            self.target = target
            self.observedWindow = 0
            self.glowMode = observing ? .observing : .acting
            self.pid = pid
            self.app = app
            self.action = action
            self.tuckedAway = false
            self.busy = true
            self.lastAction = Date()
            self.refresh()
        }
    }

    func bindGlow(pid: pid_t, window: CGWindowID) {
        DispatchQueue.main.async {
            guard self.pid == pid else { return }
            self.observedWindow = window
            self.refresh()
        }
    }

    func endRun(_ run: String, confirm: Bool) {
        DispatchQueue.main.async {
            guard self.target?.run == run else { return }
            self.glowMode = confirm ? .waiting : nil
            if confirm { self.action = "等待确认" }
            self.refresh()
        }
    }

    func setDisplayCapture(_ active: Bool) {
        if Thread.isMainThread { glow.setCapturing(active) }
        else { DispatchQueue.main.sync { self.glow.setCapturing(active) } }
    }

    func finished() {
        DispatchQueue.main.async {
            self.busy = false
            self.lastAction = Date()
            self.refresh()
        }
    }

    func syncTasks(_ tasks: [TaskState]) {
        let previousCount = taskCount
        taskCount = tasks.count
        if let id = target?.task, !tasks.contains(where: { $0.id == id }) {
            target = nil
            hide()
        }
        let idle = !busy && target?.task == nil && Date().timeIntervalSince(lastAction) > 10
        if let first = tasks.first, target == nil || idle {
            tuckedAway = false
            target = DesktopControl.Target(runID: nil, taskID: first.id)
            observedWindow = first.windowID
            glowMode = .acting
            pid = first.pid
            app = first.appName
            action = first.label
        }
        if let id = target?.task, let task = tasks.first(where: { $0.id == id }) {
            if !task.stepText.isEmpty { action = task.stepText }
            refresh()
        } else if previousCount != taskCount { refresh() }
    }

    private var state: DesktopControl.State {
        guard let target else { return .stopped }
        let manual = DesktopControl.shared.state(target)
        guard manual == .running else { return manual }
        if let id = target.task, TaskRegistry.shared.task(id: id)?.status == .paused { return .paused }
        return InputGate.shared.isPaused ? .paused : .running
    }

    private var pointerScreen: NSScreen? {
        let point = NSEvent.mouseLocation
        return NSScreen.screens.first { $0.frame.contains(point) } ?? NSScreen.main ?? NSScreen.screens.first
    }

    func reportPreview() {
        guard let panel else { return }
        let info = "控制条 visible=\(panel.isVisible) activeSpace=\(panel.isOnActiveSpace) onscreen=\(panel.occlusionState.contains(.visible)) frame=\(panel.frame) screen=\(panel.screen?.localizedName ?? "未知")"
        FileHandle.standardError.write(Data((info + "\n").utf8))
    }

    func refresh() {
        guard let panel, let bar, let target, let screen = pointerScreen,
              FocusPolicy.shared.canShowPanel else { hide(); return }
        let mode = state
        hideWork?.cancel()
        let expired = target.task == nil && !busy && Date().timeIntervalSince(lastAction) > 10
        if tuckedAway || (expired && DesktopControl.shared.state(target) != .paused) {
            hide()
            return
        }
        let prefs = readDesktopPreferences()
        bar.update(app: app, action: action, state: mode, count: taskCount, showingPreview: Preview.shared.isOpen)
        let task = target.task.flatMap { TaskRegistry.shared.task(id: $0) }
        if prefs.showGlow, mode == .running, task?.humanTakeover != true, let glowMode, pid > 0 {
            let bound = task?.windowID ?? 0
            glow.track(pid: pid, window: bound == 0 ? observedWindow : bound,
                       mode: task?.status == .waiting ? .waiting : glowMode)
        } else { glow.hide() }
        if !prefs.showControlBar {
            panel.orderOut(nil)
            syncRect()
            return
        }
        bar.preview.isHidden = pid <= 0 || mode == .stopped || !Preview.shared.enabled
        if !panel.isVisible || !panel.isOnActiveSpace || panel.screen == nil {
            if !manuallyPositioned || !NSScreen.screens.contains(where: { $0.visibleFrame.contains(panel.frame) }) {
                let visible = screen.visibleFrame
                panel.setFrameOrigin(NSPoint(x: round(visible.midX - panel.frame.width / 2),
                                              y: visible.maxY - panel.frame.height - 14))
            }
            panel.orderFrontRegardless()
            syncRect()
        }
        if mode == .stopped || (!busy && target.task == nil && mode == .running) {
            let work = DispatchWorkItem { [weak self] in self?.hide() }
            hideWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + (mode == .stopped ? 1.2 : 10), execute: work)
        }
    }

    private func hide() {
        glow.hide()
        panel?.orderOut(nil)
        syncRect()
    }

    func addMenuItems(to menu: NSMenu) {
        guard target != nil, state != .stopped else { return }
        let visible = panel?.isVisible == true
        let entries = [(visible ? "收起控制条" : "显示控制条", #selector(toggleBar)),
                       (state == .paused ? "继续" : "暂停", #selector(togglePause)),
                       ("停止桌面操作", #selector(stop))]
        for (title, selector) in entries {
            let item = NSMenuItem(title: title, action: selector, keyEquivalent: "")
            item.target = self
            menu.addItem(item)
        }
        menu.addItem(.separator())
    }

    @objc private func toggleBar() {
        tuckedAway = panel?.isVisible == true
        lastAction = Date()
        refresh()
    }

    func pauseForPanic() {
        if let target, target.task == nil {
            DesktopControl.shared.set(.paused, for: target)
            refresh()
        }
    }

    @objc func togglePause() {
        guard let target, state != .stopped else { return }
        let resume = state == .paused
        if let id = target.task {
            do {
                if resume { try TaskRegistry.shared.resume(id) }
                else { try TaskRegistry.shared.pause(id) }
            } catch { cuLog("切换暂停失败 \(error)"); return }
        } else {
            DesktopControl.shared.set(resume ? .running : .paused, for: target)
        }
        if resume { InputGate.shared.resumeFromUser() }
        tuckedAway = false
        lastAction = Date()
        refresh()
    }

    func reflectStop(_ stopped: DesktopControl.Target) {
        guard target == stopped else { return }
        stop()
    }

    @objc func stop() {
        guard let target else { return }
        tuckedAway = false
        DesktopControl.shared.set(.stopped, for: target)
        if let id = target.task {
            do { try TaskRegistry.shared.stop(id) }
            catch { cuLog("停止任务失败 \(error)") }
        }
        pulse?.orderOut(nil)
        Preview.shared.endCapture(pid: pid)
        refresh()
    }

    @objc private func togglePreview() {
        Preview.shared.toggle(pid: pid, name: app, window: target?.task.flatMap { TaskRegistry.shared.task(id: $0)?.windowID })
        lastAction = Date()
        refresh()
    }

    @objc private func showTasks() { MonitorDock.shared.openIdle() }

    /// 只标出当前前台窗口上可见的真实落点，浮层不参与鼠标命中。
    func highlight(pid: pid_t, point: CGPoint) {
        DispatchQueue.main.async {
            guard self.panel?.isVisible == true, self.pid == pid, self.state == .running,
                  isFrontmost(pid), topmostOwnerPid(at: point) == pid,
                  let top = NSScreen.screens.first?.frame.maxY else { return }
            let ring = self.pulse ?? NSPanel(contentRect: NSRect(x: 0, y: 0, width: 36, height: 36),
                                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            ring.level = .floating
            ring.isOpaque = false
            ring.backgroundColor = .clear
            ring.ignoresMouseEvents = true
            ring.hasShadow = false
            ring.sharingType = .none
            ring.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            let view = ring.contentView
            view?.wantsLayer = true
            view?.layer?.cornerRadius = 18
            view?.layer?.borderWidth = 2.5
            view?.layer?.borderColor = mint.cgColor
            view?.layer?.backgroundColor = mint.withAlphaComponent(0.18).cgColor
            ring.setFrameOrigin(NSPoint(x: point.x - 18, y: top - point.y - 18))
            ring.alphaValue = 1
            ring.orderFrontRegardless()
            self.pulse = ring
            NSAnimationContext.runAnimationGroup { context in
                context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.12 : 0.42
                ring.animator().alphaValue = 0
            }
        }
    }
}
