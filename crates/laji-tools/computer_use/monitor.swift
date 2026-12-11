// monitor.swift —— Spaces 形态 v2：展开横带 / 收起药丸 / 大弹框 / 全屏接管 / 右键菜单 / 审批弹层。
//
// 口径（对照原型 docs/preview/cu-spaces-bar.html）：
//   - 缩略图 200×125（16:10），整屏画面；下方 `code · app` + 状态点；选中 2px 白描边；末尾虚线 `+`，再末尾圆形 `⌄`。
//   - 收起态：38px 药丸 `● ● ● n 台在跑，m 台暂停 ⌃`，点击恢复；手动收起，不自动隐藏。
//   - 点缩略图 → 居中 920 大弹框（遮罩 + 模糊）：顶栏状态点/标题/通道 pill/耗时/步骤/✕；画面 920×575；
//     底栏人话步骤 + `⋯ / 暂停 / 停止 / 接管 ⤢`；点遮罩关闭；Esc 先关弹框。
//   - 接管：全屏铺满，顶栏 `暂停 / 停止 / 归还(Esc)`。
//   - 缩略图与弹框/接管共用同一份抓到的整屏 CGImage（单一渲染源，等比缩放，不做两套画面）。
//   - 暂停整屏压暗 + 左上 `已暂停 · 等你继续`；界面不出现 CPU/内存/网络/成功率等假指标。
//
// 保留对外接线：MonitorDock.started / shared / start / stop / refresh / fold / unfold /
// statusSnapshot / setTier / focusTask / setTakeover / releaseTakeover / isExpanded / currentTier。

import Foundation
import AppKit
import ApplicationServices
import QuartzCore
import ScreenCaptureKit
import Carbon

extension NSWindow {
    /// 面板可见性：NSWindow 没有 isHidden，用 orderOut/orderFront + alpha 兜底。
    var hideState: Bool {
        get { !isVisible }
        set {
            if newValue {
                orderOut(nil)
                alphaValue = 0
            } else {
                alphaValue = 1
                orderFront(nil)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 布局常量
// ---------------------------------------------------------------------------

enum DockMetrics {
    static let gap: CGFloat = 12
    static let pad: CGFloat = 14
    static let thumbW: CGFloat = 200
    static let thumbH: CGFloat = 125
    static let labelH: CGFloat = 22
    static let modalW: CGFloat = 920
    static let modalScreenH: CGFloat = 575
    static let pillH: CGFloat = 38
    static let addW: CGFloat = 92
    static let minFont: CGFloat = 12
}

/// 弹层头像用的产品图标：打包后就是 App 图标（和最新的 logo 同一份），所以不额外带资源文件。
/// 开发态 helper 不在 .app 里，就顺着当前目录找仓库里的 build/icon.png；都找不到返回 nil，由调用处退回渐变 L。
private func lajiApprovalIcon() -> NSImage? {
    var exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    for _ in 0..<5 {
        exe = exe.deletingLastPathComponent()
        if exe.pathExtension == "app" { return NSWorkspace.shared.icon(forFile: exe.path) }
    }
    let roots = [
        URL(fileURLWithPath: FileManager.default.currentDirectoryPath),
        Bundle.main.bundleURL.deletingLastPathComponent(),
    ]
    for root in roots {
        for rel in ["build/icon.png", "apps/laji-agent/build/icon.png"] {
            if let img = NSImage(contentsOf: root.appendingPathComponent(rel)), img.size.width > 0 {
                return img
            }
        }
    }
    return nil
}

/// 审批弹层配色：跟系统明暗走。白卡/深卡两套，字色与按钮都是柔色填充（不用系统 bezel）。
private struct ApprovalPalette {
    let card: NSColor
    let border: NSColor
    let title: NSColor
    let body: NSColor
    let neutralFill: NSColor
    let neutralText: NSColor
    let accentFill: NSColor
    let accentText: NSColor

    static func current() -> ApprovalPalette {
        let dark = NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        if dark {
            return ApprovalPalette(
                card: NSColor(white: 0.14, alpha: 1),
                border: NSColor(white: 1, alpha: 0.1),
                title: NSColor(white: 0.96, alpha: 1),
                body: NSColor(white: 0.68, alpha: 1),
                neutralFill: NSColor(white: 1, alpha: 0.09),
                neutralText: NSColor(white: 0.9, alpha: 1),
                accentFill: NSColor(srgbRed: 0.15, green: 0.34, blue: 0.6, alpha: 1),
                accentText: NSColor(white: 1, alpha: 1))
        }
        return ApprovalPalette(
            card: NSColor(white: 1, alpha: 1),
            border: NSColor(white: 0, alpha: 0.06),
            title: NSColor(white: 0.1, alpha: 1),
            body: NSColor(white: 0.44, alpha: 1),
            neutralFill: NSColor(white: 0.95, alpha: 1),
            neutralText: NSColor(white: 0.24, alpha: 1),
            accentFill: NSColor(srgbRed: 0.9, green: 0.94, blue: 1, alpha: 1),
            accentText: NSColor(srgbRed: 0.09, green: 0.42, blue: 1, alpha: 1))
    }
}

/// 柔色填充按钮：去掉系统 bezel，自己画圆角底；按下时压深一档，悬停是手型光标。
final class ApprovalButton: NSButton {
    var fill: NSColor = .clear {
        didSet { applyFill() }
    }
    private var pressed = false

    override func highlight(_ flag: Bool) {
        super.highlight(flag)
        pressed = flag
        applyFill()
    }

    func applyFill() {
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.masksToBounds = true
        let base = pressed ? (fill.blended(withFraction: 0.16, of: .black) ?? fill) : fill
        layer?.backgroundColor = base.cgColor
    }
}

/// 坞档位（status op 保留；v2 布局不再分档缩放画面）。
enum DockTier: String {
    case s, m, l, xl
    static let `default` = DockTier.l

    var cellSize: CGSize {
        switch self {
        case .s: return CGSize(width: 200, height: 125)
        case .m: return CGSize(width: 200, height: 125)
        case .l: return CGSize(width: 200, height: 125)
        case .xl: return CGSize(width: 200, height: 125)
        }
    }
}

enum DockLayout {
    struct Plan {
        let columns: Int
        let rows: Int
        let cellSize: CGSize
        let dockSize: CGSize
        let frames: [CGRect]
    }

    static func plan(count: Int, tier: DockTier = .default) -> Plan {
        let n = max(0, count)
        let cell = CGSize(width: DockMetrics.thumbW,
                          height: DockMetrics.thumbH + DockMetrics.labelH)
        let w = DockMetrics.pad * 2 + CGFloat(n) * cell.width + CGFloat(max(0, n - 1)) * DockMetrics.gap
        let h = DockMetrics.pad * 2 + cell.height
        var frames: [CGRect] = []
        for i in 0..<n {
            let x = DockMetrics.pad + CGFloat(i) * (cell.width + DockMetrics.gap)
            frames.append(CGRect(x: x, y: DockMetrics.pad, width: cell.width, height: cell.height))
        }
        return Plan(columns: 1, rows: 1, cellSize: cell,
                    dockSize: CGSize(width: w, height: h), frames: frames)
    }
}

// ---------------------------------------------------------------------------
// 状态配色 / 文案
// ---------------------------------------------------------------------------

extension TaskStatus {
    var dotColor: NSColor {
        switch self {
        case .running: return NSColor(red: 0.20, green: 0.82, blue: 0.29, alpha: 1)
        case .paused: return NSColor(red: 1.0, green: 0.84, blue: 0.04, alpha: 1)
        case .waiting: return NSColor(red: 0.36, green: 0.56, blue: 0.93, alpha: 1)
        case .failed: return NSColor(red: 1.0, green: 0.27, blue: 0.23, alpha: 1)
        case .done: return NSColor(red: 0.56, green: 0.56, blue: 0.58, alpha: 1)
        case .idle: return NSColor(red: 0.56, green: 0.56, blue: 0.58, alpha: 1)
        }
    }

    var shortText: String {
        switch self {
        case .running: return "运行"
        case .paused: return "暂停"
        case .waiting: return "等待"
        case .failed: return "失败"
        case .done: return "完成"
        case .idle: return "空闲"
        }
    }
}

// ---------------------------------------------------------------------------
// 整屏截图（ScreenCaptureKit 抓整块任务虚拟屏，不是窗口镜像）。
// ---------------------------------------------------------------------------

enum DisplayCapture {
    /// SCShareableContent 枚举缓存：实测每帧重枚举约 73ms；250ms 内复用同一份，避免每帧搬整屏窗口列表。
    /// 缓存只存一份只读快照，并发读到旧值最多导致多枚举一次，不做加锁（async 上下文里 NSLock 会告警）。
    private static var contentCache: (content: SCShareableContent, at: Date)?

    static func currentContent() async throws -> SCShareableContent {
        if let hit = contentCache, Date().timeIntervalSince(hit.at) < 0.25 { return hit.content }
        let c = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        contentCache = (c, Date())
        return c
    }

    static func image(displayID: CGDirectDisplayID) async -> CGImage? {
        guard displayID != 0 else { return nil }
        let content: SCShareableContent
        do {
            content = try await currentContent()
        } catch {
            NSLog("[capture] display \(displayID) content error: \(error)")
            return nil
        }
        let ids = content.displays.map { $0.displayID }
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
            NSLog("[capture] display \(displayID) 不在 SCK 列表 \(ids)")
            return nil
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let cfg = SCStreamConfiguration()
        let bounds = CGDisplayBounds(displayID)
        cfg.width = max(1, Int(bounds.width))
        cfg.height = max(1, Int(bounds.height))
        cfg.scalesToFit = true
        cfg.showsCursor = false
        do {
            let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            let rep = NSBitmapImageRep(cgImage: img)
            var sum = 0, sum2 = 0, n = 0, nonGray = 0
            if let data = rep.bitmapData {
                let w = img.width, h = img.height, bpr = rep.bytesPerRow
                for y in 0..<h {
                    let row = data.advanced(by: y*bpr)
                    for x in 0..<w {
                        let o = x*4
                        let r = Int(row[o]), g = Int(row[o+1]), b = Int(row[o+2])
                        sum += (r+g+b)/3; sum2 += ((r+g+b)/3)*((r+g+b)/3); n += 1
                        if abs(r-g) > 12 || abs(g-b) > 12 || abs(r-b) > 12 { nonGray += 1 }
                    }
                }
            }
            let mean = n > 0 ? Double(sum)/Double(n) : 0
            let v = n > 0 ? Double(sum2)/Double(n) - mean*mean : 0
            NSLog("[capture] display \(displayID) ok \(img.width)x\(img.height) mean=\(Int(mean)) std=\(Int(max(0,v).squareRoot())) nonGray=\(nonGray)/\(n)")
            return img
        } catch {
            NSLog("[capture] display \(displayID) capture error: \(error)")
            return nil
        }
    }

    /// 窗口级抓帧：只抓目标窗内容（窗口被别的窗完全遮挡时仍由 SCK 合成出窗口内容，
    /// 不做屏幕区域裁切）。复用 currentContent() 枚举缓存；取不到窗返回 nil，由调用方回落整屏。
    static func image(pid: pid_t) async -> CGImage? {
        guard pid != 0 else { return nil }
        let content: SCShareableContent
        do { content = try await currentContent() }
        catch { NSLog("[capture] pid \(pid) content error: \(error)"); return nil }
        guard let scWin = content.windows.first(where: { $0.owningApplication?.processID == pid && $0.isOnScreen })
                ?? content.windows.first(where: { $0.owningApplication?.processID == pid }) else { return nil }
        let filter = SCContentFilter(desktopIndependentWindow: scWin)
        let cfg = SCStreamConfiguration()
        cfg.width = max(1, Int(scWin.frame.width)); cfg.height = max(1, Int(scWin.frame.height))
        cfg.showsCursor = false
        do {
            let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            NSLog("[capture] window pid=\(pid) win=\(scWin.windowID) ok \(img.width)x\(img.height)")
            return img
        } catch {
            NSLog("[capture] window pid=\(pid) capture error: \(error)")
            return nil
        }
    }

    /// 按 owner pid 取 layer-0 主窗几何（top-left 原点）；`in` 给定时只保留落在该屏内的窗。
    static func windowFrame(pid: pid_t, in bounds: CGRect? = nil) -> CGRect? {
        guard pid != 0 else { return nil }
        let arr = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        var best: CGRect?
        var bestArea: CGFloat = 0
        for w in arr {
            let p = w[kCGWindowOwnerPID as String] as? Int ?? 0
            let layer = w[kCGWindowLayer as String] as? Int ?? 0
            guard p == Int(pid), layer == 0 else { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
            let r = CGRect(x: b["X"] as? CGFloat ?? 0, y: b["Y"] as? CGFloat ?? 0,
                           width: b["Width"] as? CGFloat ?? 0, height: b["Height"] as? CGFloat ?? 0)
            guard r.width > 40, r.height > 40 else { continue }
            if let bounds, r.intersection(bounds).width <= 20 { continue }
            let area = r.width * r.height
            if area > bestArea { bestArea = area; best = r }
        }
        return best
    }

    /// 窗口 + inset 留白的取景矩形：裁回屏内，上沿 clamp 到菜单栏下沿（避免带进半条菜单栏）。
    static func cropRect(win: CGRect, displayBounds: CGRect, inset: CGFloat = 24) -> CGRect {
        let menuBarH: CGFloat = 26
        var crop = win.insetBy(dx: -inset, dy: -inset).intersection(displayBounds)
        let topLimit = displayBounds.minY + menuBarH
        if crop.minY < topLimit {
            crop.size.height -= topLimit - crop.minY
            crop.origin.y = topLimit
        }
        guard crop.width > 20, crop.height > 20 else { return .zero }
        return crop
    }

    /// 把整屏截图裁到「目标窗 + inset 留白」矩形；窗口不存在返回 nil。
    static func crop(_ image: CGImage, pid: pid_t, displayBounds: CGRect, inset: CGFloat = 24) -> CGImage? {
        guard let win = windowFrame(pid: pid, in: displayBounds) else { return nil }
        let crop = cropRect(win: win, displayBounds: displayBounds, inset: inset)
        guard crop.width > 20, crop.height > 20 else { return nil }
        let sx = CGFloat(image.width) / max(1, displayBounds.width)
        let sy = CGFloat(image.height) / max(1, displayBounds.height)
        let pix = CGRect(x: (crop.minX - displayBounds.minX) * sx,
                         y: (crop.minY - displayBounds.minY) * sy,
                         width: crop.width * sx, height: crop.height * sy)
        return image.cropping(to: pix)
    }
}

// ---------------------------------------------------------------------------
// HUD 说人话
// ---------------------------------------------------------------------------

enum HudSpeak {
    static func channelLabel(_ channel: String) -> String {
        switch channel.lowercased() {
        case "cdp": return "CDP"
        case "cursor", "hid": return "坐标"
        case "pid", "ax", "axpress": return "AX"
        default: return channel.uppercased()
        }
    }

    static func cleanTarget(_ target: String) -> String {
        var t = target
        if let colon = t.lastIndex(of: ":") { t = String(t.suffix(from: t.index(after: colon))) }
        t = t.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return "目标" }
        return clip(t, 18)
    }

    static func reason(_ a: TaskAction) -> String { a.errCode ?? "未知原因" }

    static func speak(_ a: TaskAction, appName: String) -> (main: String, side: String) {
        let side = "\(channelLabel(a.channel)) · \(a.ms)ms" + (a.ok ? "" : " · \(reason(a))")
        switch a.op.lowercased() {
        case "click", "click_at", "doubleclick", "rightclick":
            if a.ok { return ("在 \(appName) 里点了「\(cleanTarget(a.target))」", side) }
            return ("没点进去：\(reason(a))", side)
        case "type", "text":
            if a.ok { return ("往 \(appName) 里输入了文字", side) }
            return ("输入没被接受：\(reason(a))", side)
        case "key": return ("按了快捷键 \(cleanTarget(a.target))", side)
        case "scroll": return ("滚动了 \(appName)", side)
        case "focus": return ("切到 \(appName)", side)
        case "geometry": return (a.target, "守卫 · \(a.ms)ms")
        case "inject": return ("接管注入：\(cleanTarget(a.target))", side)
        default: return ("\(a.op) \(cleanTarget(a.target))", side)
        }
    }
}

// ---------------------------------------------------------------------------
// 缩略图格（200×125 + 标签行）
// ---------------------------------------------------------------------------

final class ThumbCell: NSView {
    let taskID: String
    private var state: TaskState
    private let frameProvider: ((CGDirectDisplayID) -> CGImage?)?

    private let clipView = NSView()
    let imageView = NSImageView()
    private let dot = NSView()
    private let label = NSTextField(labelWithString: "")
    private let stepLabel = NSTextField(labelWithString: "")
    private let pausedStamp = NSTextField(labelWithString: "已暂停 · 等你继续")
    private let pausedDim = NSView()
    private let emptyStamp = NSTextField(labelWithString: "窗口未搬入")
    private let nonMaxStamp = NSTextField(labelWithString: "窗口未铺满")

    var isSelected = false { didSet { applyBorder() } }

    var onSelect: (() -> Void)?
    var onTakeover: (() -> Void)?
    var onContext: ((NSEvent) -> Void)?

    private var lastImageHash: String?

    init(state: TaskState, frameProvider: ((CGDirectDisplayID) -> CGImage?)? = nil) {
        self.taskID = state.id
        self.state = state
        self.frameProvider = frameProvider
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = .clear

        clipView.wantsLayer = true
        clipView.layer?.cornerRadius = 9
        clipView.layer?.masksToBounds = true
        clipView.layer?.backgroundColor = NSColor(red: 0.08, green: 0.09, blue: 0.12, alpha: 1).cgColor
        clipView.layer?.shadowColor = NSColor.black.cgColor
        clipView.layer?.shadowOpacity = 0.55
        clipView.layer?.shadowRadius = 14
        clipView.layer?.shadowOffset = CGSize(width: 0, height: 6)
        addSubview(clipView)

        // 铺满格子：独立缩放填满 200×125，圆角 9，不缩在中间留底衬。
        imageView.imageScaling = .scaleAxesIndependently
        imageView.imageAlignment = .alignCenter
        imageView.wantsLayer = true
        clipView.addSubview(imageView)

        pausedDim.wantsLayer = true
        pausedDim.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.42).cgColor
        pausedDim.isHidden = true
        clipView.addSubview(pausedDim)

        pausedStamp.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        pausedStamp.textColor = .white
        pausedStamp.isHidden = true
        clipView.addSubview(pausedStamp)

        emptyStamp.font = NSFont.systemFont(ofSize: 17, weight: .semibold)
        emptyStamp.textColor = NSColor(white: 0.86, alpha: 1)
        emptyStamp.alignment = .center
        emptyStamp.isHidden = true
        clipView.addSubview(emptyStamp)

        nonMaxStamp.font = NSFont.systemFont(ofSize: 10, weight: .semibold)
        nonMaxStamp.textColor = NSColor(white: 0.92, alpha: 1)
        nonMaxStamp.alignment = .center
        nonMaxStamp.isHidden = true
        clipView.addSubview(nonMaxStamp)

        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3
        addSubview(dot)

        label.font = NSFont.systemFont(ofSize: DockMetrics.minFont)
        label.textColor = NSColor(calibratedWhite: 0.78, alpha: 1)
        label.lineBreakMode = .byClipping
        label.cell?.wraps = false
        addSubview(label)

        stepLabel.font = NSFont.systemFont(ofSize: 10)
        stepLabel.textColor = NSColor(calibratedWhite: 0.62, alpha: 1)
        stepLabel.lineBreakMode = .byClipping
        stepLabel.cell?.wraps = false
        stepLabel.isHidden = true
        addSubview(stepLabel)

        refresh(state: state, image: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) 不用") }

    func refresh(state: TaskState, image: CGImage?) {
        self.state = state
        dot.layer?.backgroundColor = state.status.dotColor.cgColor
        label.stringValue = "\(state.code) · \(state.appName)"
        label.textColor = isSelected ? .white : NSColor(calibratedWhite: 0.78, alpha: 1)
        let step = state.stepText.trimmingCharacters(in: .whitespacesAndNewlines)
        stepLabel.stringValue = step
        stepLabel.isHidden = step.isEmpty
        stepLabel.textColor = isSelected ? NSColor(white: 0.85, alpha: 1) : NSColor(calibratedWhite: 0.62, alpha: 1)
        pausedDim.isHidden = state.status != .paused
        pausedStamp.isHidden = state.status != .paused
        emptyStamp.isHidden = !state.screenEmpty
        nonMaxStamp.isHidden = state.screenEmpty || state.windowMaximized
        if let image {
            let hash = Self.hash(image)
            if hash != lastImageHash {
                lastImageHash = hash
                // layer.contents 路径在本机不稳（全黑），改回 NSImageView.image，
                // 与面板接管图同一套已验证渲染路径。
                imageView.layer?.contents = nil
                imageView.image = NSImage(cgImage: image, size: .zero)
                imageView.alphaValue = 1
            }
        } else if let provider = frameProvider {
            if let cg = provider(state.displayID) {
                imageView.layer?.contents = nil
                imageView.image = NSImage(cgImage: cg, size: .zero)
                imageView.alphaValue = 1
            }
        }
        applyBorder()
        layoutSubviews()
    }

    private func applyBorder() {
        clipView.layer?.borderWidth = isSelected ? 2 : 0
        clipView.layer?.borderColor = NSColor.white.withAlphaComponent(0.95).cgColor
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        layoutSubviews()
    }

    private func layoutSubviews() {
        let labelH = DockMetrics.labelH
        let imageRect = CGRect(x: 0, y: labelH, width: bounds.width, height: max(0, bounds.height - labelH))
        clipView.frame = imageRect
        imageView.frame = clipView.bounds
        pausedDim.frame = clipView.bounds
        pausedStamp.frame = NSRect(x: 12, y: imageRect.maxY - 26, width: 160, height: 18)
        emptyStamp.frame = clipView.bounds.insetBy(dx: 16, dy: 0)
        nonMaxStamp.frame = NSRect(x: 10, y: imageRect.maxY - 24, width: 86, height: 18)
        dot.frame = NSRect(x: 2, y: 5, width: 6, height: 6)
        if stepLabel.isHidden {
            label.frame = NSRect(x: 14, y: 2, width: bounds.width - 18, height: labelH - 4)
            stepLabel.frame = .zero
        } else {
            label.frame = NSRect(x: 14, y: labelH - 13, width: bounds.width - 18, height: 12)
            stepLabel.frame = NSRect(x: 14, y: 1, width: bounds.width - 18, height: 10)
        }
    }

    private static func hash(_ image: CGImage) -> String {
        "\(image.width)x\(image.height)"
    }

    // MARK: 交互

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if trackingAreas.isEmpty {
            let area = NSTrackingArea(rect: bounds,
                                      options: [.mouseEnteredAndExited, .activeInActiveApp],
                                      owner: self)
            addTrackingArea(area)
        }
    }

    override func mouseEntered(with event: NSEvent) {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.18)
        clipView.layer?.transform = CATransform3DMakeScale(1.035, 1.035, 1)
        clipView.layer?.shadowOpacity = 0.62
        CATransaction.commit()
    }

    override func mouseExited(with event: NSEvent) {
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.18)
        clipView.layer?.transform = CATransform3DIdentity
        clipView.layer?.shadowOpacity = 0.55
        CATransaction.commit()
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount >= 2 { onTakeover?(); return }
        onSelect?()
    }

    override func rightMouseDown(with event: NSEvent) {
        onContext?(event)
    }
}

typealias CellView = ThumbCell

// ---------------------------------------------------------------------------
// 全屏接管面板：无边框但必须能成为 key（不然收不到键盘）；内容视图吃鼠标 / 滚轮 /
// 键盘事件，映射到目标虚拟屏后回灌 CGEvent。
// ---------------------------------------------------------------------------

/// 事件回灌出口：由 MonitorDock 实现，把面板本地坐标 / 按键翻译成投给目标 pid 的事件。
protocol TakeoverEventSink: AnyObject {
    func takeoverMouse(type: CGEventType, button: CGMouseButton, at panelPoint: NSPoint)
    func takeoverScroll(dy: Int, dx: Int, at panelPoint: NSPoint)
    func takeoverKey(event: NSEvent, down: Bool)
    func takeoverFlagsChanged(event: NSEvent)
    func takeoverHover(at panelPoint: NSPoint)
}

final class TakeoverPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class TakeoverContentView: NSView {
    weak var sink: TakeoverEventSink?
    /// 跟踪按下时是否点在面板自己的顶栏按钮上：是则不回灌鼠标。
    var ignoreNextMouse = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        // 顶栏按钮 / 子视图优先；落不到它们身上才回到底层内容视图吃事件。
        let hit = super.hitTest(point)
        if let hit, hit !== self { return hit }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseDown, button: .left, at: event.locationInWindow)
    }
    override func mouseDragged(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseDragged, button: .left, at: event.locationInWindow)
    }
    override func mouseUp(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseUp, button: .left, at: event.locationInWindow)
    }
    override func rightMouseDown(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseDown, button: .right, at: event.locationInWindow)
    }
    override func rightMouseDragged(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseDragged, button: .right, at: event.locationInWindow)
    }
    override func rightMouseUp(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseUp, button: .right, at: event.locationInWindow)
    }
    override func mouseMoved(with event: NSEvent) {
        sink?.takeoverHover(at: event.locationInWindow)
    }
    override func scrollWheel(with event: NSEvent) {
        sink?.takeoverScroll(dy: Int(-event.scrollingDeltaY), dx: Int(-event.scrollingDeltaX), at: event.locationInWindow)
    }
    override func flagsChanged(with event: NSEvent) {
        sink?.takeoverFlagsChanged(event: event)
    }
}

/// 面板内代理光标：纯展示层，`ignoresMouseEvents` + `hitTest` 返回 nil，绝不进命中链。
/// 人操作 = 白色箭头；agent 动作 = 青色箭头 + AI 徽标。点击处出一圈 ~120ms 收敛涟漪。
final class ProxyCursorView: NSView {
    enum Mode { case human, agent }

    var mode: Mode = .human { didSet { needsDisplay = true } }
    var anchor: NSPoint = .zero { didSet { needsDisplay = true } }
    private var rippleStart: Date?
    private var rippleCenter: NSPoint?
    private var timer: Timer?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        isHidden = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func show(at point: NSPoint, mode: Mode, ripple: Bool) {
        anchor = point
        self.mode = mode
        isHidden = false
        if ripple { fireRipple(at: point) }
        needsDisplay = true
    }

    func hide() {
        isHidden = true
        stopTimer()
        rippleStart = nil
        rippleCenter = nil
    }

    private func fireRipple(at point: NSPoint) {
        rippleCenter = point
        rippleStart = Date()
        startTimer()
    }

    private func startTimer() {
        stopTimer()
        timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
            self?.tick()
        }
    }
    private func stopTimer() { timer?.invalidate(); timer = nil }

    private func tick() {
        guard let s = rippleStart else { stopTimer(); return }
        if Date().timeIntervalSince(s) > 0.12 {
            rippleStart = nil; rippleCenter = nil; stopTimer()
        }
        needsDisplay = true
    }

    private var arrowColor: NSColor {
        mode == .human ? .white : NSColor(red: 0.13, green: 0.83, blue: 0.93, alpha: 1)
    }
    private var badgeText: String { mode == .human ? "代" : "AI" }

    override func draw(_ dirtyRect: NSRect) {
        guard !isHidden else { return }
        let a = anchor

        // 点击涟漪：半径 5→17，透明度随 120ms 收敛。
        if let c = rippleCenter, let s = rippleStart {
            let t = min(1, Date().timeIntervalSince(s) / 0.12)
            let r: CGFloat = 5 + 12 * t
            let ring = NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: r * 2, height: r * 2))
            arrowColor.withAlphaComponent(0.55 * (1 - t)).setStroke()
            ring.lineWidth = 1.6
            ring.stroke()
        }

        // 箭头（热点在左上，形体向下延伸；NSView y 向上，故取负偏移）。
        let p = NSBezierPath()
        p.move(to: CGPoint(x: a.x, y: a.y))
        p.line(to: CGPoint(x: a.x, y: a.y - 19))
        p.line(to: CGPoint(x: a.x + 5.5, y: a.y - 13.5))
        p.line(to: CGPoint(x: a.x + 9, y: a.y - 20))
        p.line(to: CGPoint(x: a.x + 11, y: a.y - 19))
        p.line(to: CGPoint(x: a.x + 7.5, y: a.y - 12.5))
        p.line(to: CGPoint(x: a.x + 14, y: a.y - 12.5))
        p.close()
        arrowColor.setFill()
        p.fill()
        NSColor.black.withAlphaComponent(0.4).setStroke()
        p.lineWidth = 0.8
        p.stroke()

        // 右下小徽标。
        let br: CGFloat = 7
        let bc = CGPoint(x: a.x + 13, y: a.y - 13)
        let badge = NSBezierPath(ovalIn: NSRect(x: bc.x - br, y: bc.y - br, width: br * 2, height: br * 2))
        NSColor(red: 0.12, green: 0.13, blue: 0.16, alpha: 1).setFill()
        badge.fill()
        arrowColor.withAlphaComponent(0.9).setStroke()
        badge.lineWidth = 1
        badge.stroke()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 7, weight: .bold),
            .foregroundColor: arrowColor
        ]
        let str = NSAttributedString(string: badgeText, attributes: attrs)
        let sz = str.size()
        str.draw(in: NSRect(x: bc.x - sz.width / 2, y: bc.y - sz.height / 2 - 1, width: sz.width, height: sz.height))
    }
}

/// 面板画面视图：NSImageView 默认会吞掉落在图片区的鼠标 / 键盘事件，
/// 这里把事件原样转给统一的接管转发出口，保证图片区点击也能进面板映射链路。
final class KVMImageForwarder: NSImageView {
    weak var sink: TakeoverEventSink?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        bounds.contains(convert(point, from: superview)) ? self : nil
    }

    override func mouseDown(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseDown, button: .left, at: event.locationInWindow)
    }
    override func mouseDragged(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseDragged, button: .left, at: event.locationInWindow)
    }
    override func mouseUp(with event: NSEvent) {
        sink?.takeoverMouse(type: .leftMouseUp, button: .left, at: event.locationInWindow)
    }
    override func rightMouseDown(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseDown, button: .right, at: event.locationInWindow)
    }
    override func rightMouseDragged(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseDragged, button: .right, at: event.locationInWindow)
    }
    override func rightMouseUp(with event: NSEvent) {
        sink?.takeoverMouse(type: .rightMouseUp, button: .right, at: event.locationInWindow)
    }
    override func mouseMoved(with event: NSEvent) {
        sink?.takeoverHover(at: event.locationInWindow)
    }
    override func scrollWheel(with event: NSEvent) {
        sink?.takeoverScroll(dy: Int(-event.scrollingDeltaY), dx: Int(-event.scrollingDeltaX), at: event.locationInWindow)
    }
    override func flagsChanged(with event: NSEvent) {
        sink?.takeoverFlagsChanged(event: event)
    }
}

/// 全屏透明遮罩：只接弹框 / 接管面板 frame 之外的点击；落在面板内的点返回 nil，
/// 让事件直达面板自身，不许 scrim 把面板点击吞掉。
final class ScrimView: NSView {
    weak var dock: MonitorDock?

    // 非 active app 的窗口第一次点击会被“激活”吃掉，除非放行首鼠；外部点击要落到 scrim 上。
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let dock, let scrim = window else { return self }
        let p = convert(point, to: nil)
        let global = NSPoint(x: scrim.frame.origin.x + p.x,
                             y: scrim.frame.origin.y + p.y)
        if let f = dock.takePanelFrame, f.contains(global) { return nil }
        if let f = dock.modalPanelFrame, f.contains(global) { return nil }
        return self
    }
}

// ---------------------------------------------------------------------------
// 监视器坞
// ---------------------------------------------------------------------------

final class MonitorDock: NSObject {
    static let shared = MonitorDock()
    private(set) static var started = false

    // 面板
    private var stripPanel: NSPanel?
    private var stripContent: NSView?
    private var miniPanel: NSPanel?
    private var miniRow: NSView?
    private var miniLabel: NSTextField?
    private var miniDots: NSView?
    private var scrimPanel: NSPanel?
    private var modalPanel: NSPanel?
    private var modalCard: NSVisualEffectView?
    private var modalImage: NSImageView?
    private var modalTitle: NSTextField?
    private var modalMeta: NSTextField?
    private var modalHud: NSTextField?
    private var modalPauseBtn: NSButton?
    private var modalMoreBtn: NSButton?
    private var modalStopBtn: NSButton?
    private var modalTakeBtn: NSButton?
    private var modalCloseBtn: NSButton?
    private var takePanel: NSPanel?
    private var takeBg: TakeoverContentView?
    private var takeImage: NSImageView?
    private var takeTitle: NSTextField?
    private var takeMeta: NSTextField?
    private var takePauseBtn: NSButton?
    private var takeStopBtn: NSButton?
    private var takeBackBtn: NSButton?
    /// 右上角常驻 ✕ 逃生按钮（独立于归还按钮，最右、最上层）。
    private var takeCloseBtn: NSButton?
    /// 接管白点（替代隐藏的真光标），跟随面板鼠标，位置按屏内坐标映射。
    private var takeDot: NSView?
    private var proxyCursor: ProxyCursorView?
    /// 空屏占位（接管 / 弹框大画面上同一文案）。
    private var takeEmpty: NSTextField?
    private var sheetPanel: NSPanel?
    private var sheetCard: NSView?
    private var sheetAvatar: NSView?
    private var sheetTitle: NSTextField?
    private var sheetDesc: NSTextField?
    private var sheetDenyBtn: ApprovalButton?
    private var sheetOnceBtn: ApprovalButton?
    private var sheetAlwaysBtn: ApprovalButton?

    // 状态
    private var cells: [String: ThumbCell] = [:]
    private var snapshotCache: [TaskState] = []
    private var images: [String: CGImage] = [:]
    private var lastAction: [String: TaskAction] = [:]
    private var timer: Timer?
    private var keyMonitor: Any?
    private var globalKeyMonitor: Any?
    private var globalMouseMonitor: Any?
    /// 全局 panic 热键 ⌃⌥⌘. 的 Carbon 句柄。
    private var panicHotKey: EventHotKeyRef?
    private var panicHandler: EventHandlerRef?

    private var expanded = true
    /// 空坞正常不显示；菜单「打开监视器坞」这类显式来意才放行一次，收一次即复位。
    private var forceIdleShow = false
    private var selectedID: String?
    private var modalID: String?
    private var takeoverID: String?
    private var pendingAppKey: String?
    private var pendingAppName: String?
    private var lastSnapshotKey = ""
    private var recentActionID: String?
    private var tier: DockTier = .default
    private var lastCaptureAt: [String: Date] = [:]

    // 接管运行时：目标 pid / 屏号 / 进接管前的真光标位置（退出时还原）。
    private var takeoverPID: pid_t = 0
    private var takeoverDisplayID: CGDirectDisplayID = 0
    /// 窗口绑定模式：true = 任务绑 (pid, window_id)，无任务屏；取景 / 坐标全部吃窗口 frame。
    private var takeoverWindowBound: Bool = false
    private var takeoverWindowID: UInt32 = 0
    private var savedMouseLocation: CGPoint = .zero
    /// 接管期间捕获到的修饰键状态， rides 到随后的鼠标 / 键盘事件上。
    private var takeoverFlags: CGEventFlags = []
    // 逃生口状态：回灌失败计数 / 最近一次失败时间 / 最近活动时间 / 进入时间。
    private var takeoverPostFail = 0
    private var lastFailAt: Date?
    private var lastTakeoverActivity = Date()
    private var takeoverEnteredAt = Date()
    /// 打开接管面板的时间戳：随后 300ms 内忽略点击，防止打开那一下的 mouseUp 立刻触发点外部关闭。
    private var takeOpenedAt = Date()
    /// fail-open 提示文案（目标已退出 / 连续失败 / 超时自动归还）。
    private var takeoverNotice: NSTextField?
    /// 接管期间回灌次数（用于「连续 5 次回灌后画面仍无变化」fail-open 判定）。
    private var takeoverPostCount = 0
    /// 最近一次捕获画面的采样 / 画面最近发生变化的时间。
    private var lastImageChangeAt = Date()
    /// 最近一次人类（面板）事件时间：3 秒内有人操作则暂停「画面无变化」fail-open 计数。
    private var lastHumanEventAt = Date()
    /// 上一帧区域采样 RGB（扁平 r,g,b 交错），用于差异率比对，避免整帧完全相等才认变化。
    private var lastSampleRGB: [UInt8]?
    /// 进入接管前的前台 app，退出时把激活还给它。
    private var savedFrontmost: NSRunningApplication?
    /// 面板是否已为本轮接管抢到键盘（首次面板 mouseDown 时激活）。
    private var panelActivated = false

    // MARK: CuaDriver 回灌支路（A/B 对照；LAJI_CU_INPUT=cua 启用，默认 native，不删现有实现）

    /// CUA 窗口上下文：window_id / 窗口全局原点 / 最近一次截图 capture_id / AX 元素表，100ms 缓存。
    private struct CuaWindowCtx {
        var windowID: UInt32
        var origin: CGPoint
        var captureID: String?
        var elements: [[String: Any]]
        /// 最近一次 get_window_state 返回的 ui_tree_revision / snapshot_id；revision 不变则复用缓存快照。
        var revision: Int?
        var snapshotID: String?
        var refreshedAt: Date
    }
    private var cuaCtx: CuaWindowCtx?
    /// 目标窗取景矩形缓存（200ms 失效）；whole=true 表示窗口未出来、回落整屏。
    private var winFrameCache: (frame: CGRect, window: CGRect, at: Date, whole: Bool)?
    /// 待批量 type_text 的字符缓冲（CUA 走 AXSetAttribute，不逐字符合成按键）。
    private var cuaTypeBuffer = ""
    private var cuaTypeTimer: Timer?

    // MARK: 端到端帧计时采样（点击 T0 → 下一帧渲染 T1）
    private var clickT0: Date?
    private var frameSamplesMs: [Double] = []
    private var grabMsSamples: [Double] = []
    private var ctxCacheHits = 0
    private var ctxCacheMisses = 0
    private var frameSeq = 0
    private static let cuaBinary = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
    private static let cuaSocket = NSHomeDirectory() + "/Library/Caches/cua-driver/cua-driver.sock"
    private static let cuaSession = "laji"
    /// 回灌后端：默认走 CuaDriver；env `LAJI_CU_INPUT=native` 可显式切回本地 native 对照（旧实现保留不删）。
    private static var usesCuaBackend: Bool {
        (ProcessInfo.processInfo.environment["LAJI_CU_INPUT"] ?? "cua").lowercased() != "native"
    }

    private let margin: CGFloat = 20

    /// 新建任务可选应用（对照原型 APPS）。
    private let appChoices: [(key: String, name: String, color: NSColor)] = [
        ("code",   "VS Code", NSColor(red: 1.00, green: 0.62, blue: 0.04, alpha: 1)),
        ("browser","Chrome",   NSColor(red: 0.36, green: 0.55, blue: 1.00, alpha: 1)),
        ("term",   "终端",     NSColor(red: 0.19, green: 0.82, blue: 0.35, alpha: 1)),
        ("finder", "访达",     NSColor(red: 1.00, green: 0.22, blue: 0.37, alpha: 1)),
        ("mail",   "邮件",     NSColor(red: 0.75, green: 0.35, blue: 0.95, alpha: 1)),
    ]

    private override init() { super.init() }

    // MARK: 生命周期

    func start() {
        Self.started = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.buildPanels()
            self.subscribe()
            self.installKeyMonitor()
            self.installPanicHotKey()
            self.wireApprovalHook()
            self.refreshOnMain()
        }
        let t = Timer(timeInterval: 1.0 / 5, repeats: true) { [weak self] _ in self?.tick() }
        timer = t
        Thread.detachNewThread {
            RunLoop.current.add(t, forMode: .common)
            RunLoop.current.run()
        }
    }

    func stop() {
        timer?.invalidate(); timer = nil
        if let m = keyMonitor { NSEvent.removeMonitor(m) }
        keyMonitor = nil
        if let m = globalKeyMonitor { NSEvent.removeMonitor(m) }
        globalKeyMonitor = nil
        if let m = globalMouseMonitor { NSEvent.removeMonitor(m) }
        globalMouseMonitor = nil
        if let hk = panicHotKey { UnregisterEventHotKey(hk); panicHotKey = nil }
        teardownPanels()
    }

    /// 进程退出 / 信号清理用：同步收掉所有浮层并归还光标，不留僵尸全屏窗。
    func teardownPanels() {
        let act: () -> Void = {
            self.stripPanel?.orderOut(nil)
            self.miniPanel?.orderOut(nil)
            self.scrimPanel?.orderOut(nil)
            self.modalPanel?.orderOut(nil)
            self.takePanel?.orderOut(nil)
            self.sheetPanel?.orderOut(nil)
        }
        if Thread.isMainThread { act() } else { DispatchQueue.main.sync { act() } }
    }

    private func makePanel() -> NSPanel {
        let p = NSPanel(contentRect: .zero,
                        styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isFloatingPanel = true
        p.level = .floating
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        p.isMovableByWindowBackground = false
        return p
    }

    private func buildPanels() {
        // 横带
        let strip = makePanel()
        let stripGlass = NSVisualEffectView()
        stripGlass.material = .hudWindow
        stripGlass.blendingMode = .behindWindow
        stripGlass.state = .active
        stripGlass.appearance = NSAppearance(named: .darkAqua)
        stripGlass.wantsLayer = true
        stripGlass.layer?.cornerRadius = 18
        stripGlass.layer?.masksToBounds = true
        strip.contentView = stripGlass
        let stripContent = NSView()
        stripContent.wantsLayer = true
        stripContent.layer?.backgroundColor = .clear
        stripContent.frame = stripGlass.bounds
        stripContent.autoresizingMask = [.width, .height]
        stripGlass.addSubview(stripContent)
        self.stripPanel = strip
        self.stripContent = stripContent

        // 收起药丸
        let mini = makePanel()
        let miniGlass = NSVisualEffectView()
        miniGlass.material = .hudWindow
        miniGlass.blendingMode = .behindWindow
        miniGlass.state = .active
        miniGlass.appearance = NSAppearance(named: .darkAqua)
        miniGlass.wantsLayer = true
        miniGlass.layer?.cornerRadius = DockMetrics.pillH / 2
        miniGlass.layer?.masksToBounds = true
        mini.contentView = miniGlass
        let miniRow = NSView()
        miniRow.frame = miniGlass.bounds
        miniRow.autoresizingMask = [.width, .height]
        miniGlass.addSubview(miniRow)
        let dots = NSView()
        dots.wantsLayer = true
        miniRow.addSubview(dots)
        let label = NSTextField(labelWithString: "")
        label.font = NSFont.systemFont(ofSize: DockMetrics.minFont)
        label.textColor = .white
        miniRow.addSubview(label)
        let miniClick = NSClickGestureRecognizer(target: self, action: #selector(miniTapped))
        miniRow.addGestureRecognizer(miniClick)
        self.miniPanel = mini
        self.miniRow = miniRow
        self.miniDots = dots
        self.miniLabel = label

        // 遮罩：透明（不压浏览器正文），只用于接住弹框外点击以关闭弹框。
        let scrim = makePanel()
        let scrimView = ScrimView()
        scrimView.dock = self
        scrimView.wantsLayer = true
        scrimView.layer?.backgroundColor = NSColor.clear.cgColor
        scrim.contentView = scrimView
        let scrimClick = NSClickGestureRecognizer(target: self, action: #selector(scrimTapped))
        scrimView.addGestureRecognizer(scrimClick)
        self.scrimPanel = scrim
        // 与接管面板同层：外部点击由 scrim 接住；面板 frame 内 hitTest 已返回 nil 透传。
        scrim.level = .statusBar

        // 大弹框
        let modal = makePanel()
        let modalCard = NSVisualEffectView()
        modalCard.material = .hudWindow
        modalCard.blendingMode = .behindWindow
        modalCard.state = .active
        modalCard.appearance = NSAppearance(named: .darkAqua)
        modalCard.wantsLayer = true
        modalCard.layer?.cornerRadius = 14
        modalCard.layer?.masksToBounds = true
        modal.contentView = modalCard

        let mTitle = NSTextField(labelWithString: "")
        mTitle.font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
        mTitle.textColor = .white
        modalCard.addSubview(mTitle)
        let mMeta = NSTextField(labelWithString: "")
        mMeta.font = NSFont.systemFont(ofSize: 11.5)
        mMeta.textColor = NSColor(calibratedWhite: 0.7, alpha: 1)
        modalCard.addSubview(mMeta)
        let mImage = NSImageView()
        mImage.imageScaling = .scaleAxesIndependently
        mImage.imageAlignment = .alignCenter
        mImage.wantsLayer = true
        mImage.layer?.cornerRadius = 12
        mImage.layer?.masksToBounds = true
        modalCard.addSubview(mImage)
        let mHud = NSTextField(labelWithString: "")
        mHud.font = NSFont.systemFont(ofSize: 11.5)
        mHud.textColor = NSColor(calibratedWhite: 0.72, alpha: 1)
        mHud.lineBreakMode = .byClipping
        modalCard.addSubview(mHud)

        let mMore = NSButton(title: "⋯", target: self, action: #selector(moreClicked(_:)))
        let mPause = NSButton(title: "暂停", target: self, action: #selector(pauseClicked(_:)))
        let mStop = NSButton(title: "停止", target: self, action: #selector(stopClicked(_:)))
        let mTake = NSButton(title: "接管 ⤢", target: self, action: #selector(takeoverClicked(_:)))
        styleActionButton(mMore, ghost: true)
        styleActionButton(mPause, ghost: false)
        styleActionButton(mStop, danger: true)
        styleActionButton(mTake, primary: true)
        modalCard.addSubview(mMore); modalCard.addSubview(mPause)
        modalCard.addSubview(mStop); modalCard.addSubview(mTake)

        let mClose = NSButton(title: "✕", target: self, action: #selector(closeModal))
        mClose.bezelStyle = .rounded
        mClose.font = NSFont.systemFont(ofSize: 12)
        modalCard.addSubview(mClose)

        self.modalPanel = modal
        self.modalCard = modalCard
        self.modalImage = mImage
        self.modalTitle = mTitle
        self.modalMeta = mMeta
        self.modalHud = mHud
        self.modalPauseBtn = mPause
        self.modalMoreBtn = mMore
        self.modalStopBtn = mStop
        self.modalTakeBtn = mTake
        self.modalCloseBtn = mClose

        // 全屏接管
        let take = TakeoverPanel(contentRect: .zero,
                                 styleMask: [.borderless],
                                 backing: .buffered, defer: false)
        take.level = .statusBar
        take.isOpaque = false
        take.backgroundColor = .clear
        take.isFloatingPanel = true
        take.hidesOnDeactivate = false
        take.becomesKeyOnlyIfNeeded = false
        take.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        let takeBg = TakeoverContentView()
        takeBg.wantsLayer = true
        takeBg.layer?.backgroundColor = NSColor(red: 0.02, green: 0.03, blue: 0.04, alpha: 0.92).cgColor
        take.contentView = takeBg
        let tTitle = NSTextField(labelWithString: "")
        tTitle.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        tTitle.textColor = .white
        takeBg.addSubview(tTitle)
        let tMeta = NSTextField(labelWithString: "")
        tMeta.font = NSFont.systemFont(ofSize: 12)
        tMeta.textColor = NSColor(calibratedWhite: 0.7, alpha: 1)
        takeBg.addSubview(tMeta)
        let tImage = KVMImageForwarder()
        tImage.imageScaling = .scaleProportionallyUpOrDown
        tImage.imageAlignment = .alignCenter
        tImage.wantsLayer = true
        tImage.layer?.cornerRadius = 13
        tImage.layer?.masksToBounds = true
        takeBg.addSubview(tImage)
        // 接管白点：隐藏真光标后在面板上跟随的代理指针。
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 6
        dot.layer?.backgroundColor = NSColor.white.cgColor
        dot.layer?.borderColor = NSColor.black.withAlphaComponent(0.35).cgColor
        dot.layer?.borderWidth = 1
        dot.isHidden = true
        takeBg.addSubview(dot)
        let tEmpty = NSTextField(labelWithString: "窗口未搬入")
        tEmpty.font = NSFont.systemFont(ofSize: 26, weight: .semibold)
        tEmpty.textColor = NSColor(white: 0.88, alpha: 1)
        tEmpty.alignment = .center
        tEmpty.isHidden = true
        takeBg.addSubview(tEmpty)
        let tPause = NSButton(title: "暂停", target: self, action: #selector(takePauseClicked(_:)))
        let tStop = NSButton(title: "停止", target: self, action: #selector(takeStopClicked(_:)))
        let tBack = NSButton(title: "归还 (Esc)", target: self, action: #selector(exitTakeover))
        // 常驻 ✕ 逃生钮：最右、最上层，独立于归还按钮；点它无条件退出接管。
        let tClose = NSButton(title: "✕", target: self, action: #selector(exitTakeover))
        tClose.bezelStyle = .rounded
        tClose.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        let tNotice = NSTextField(labelWithString: "")
        tNotice.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        tNotice.textColor = NSColor(red: 1, green: 0.83, blue: 0.4, alpha: 1)
        tNotice.alignment = .center
        tNotice.isHidden = true
        styleActionButton(tPause, ghost: false)
        styleActionButton(tStop, danger: true)
        styleActionButton(tBack, primary: true)
        takeBg.addSubview(tPause); takeBg.addSubview(tStop); takeBg.addSubview(tBack)
        takeBg.addSubview(tNotice)
        takeBg.addSubview(tClose)
        // 代理光标层：独立子视图叠最上层，纯展示、不吃事件。
        let cursorView = ProxyCursorView(frame: .zero)
        takeBg.addSubview(cursorView)
        self.proxyCursor = cursorView
        self.takePanel = take
        self.takeBg = takeBg
        self.takeImage = tImage
        self.takeTitle = tTitle
        self.takeMeta = tMeta
        self.takePauseBtn = tPause
        self.takeStopBtn = tStop
        self.takeBackBtn = tBack
        self.takeCloseBtn = tClose
        self.takeDot = dot
        self.takeEmpty = tEmpty
        self.takeoverNotice = tNotice
        takeBg.sink = self
        tImage.sink = self

        // 审批弹层：版式照系统通知卡（豆包那张）——白卡、圆头像、粗标题、
        // 下行灰字说明，底部并排柔色填充按钮。不再用 hudWindow 材质：那层
        // 深色模糊叠在浅色桌面上会把白字洗成灰，卡片跟着系统明暗走就行。
        let sheet = makePanel()
        sheet.level = .statusBar
        let card = NSView()
        card.wantsLayer = true
        card.layer?.cornerRadius = 16
        card.layer?.masksToBounds = true
        sheet.contentView = card

        let avatar = NSView()
        avatar.wantsLayer = true
        avatar.layer?.cornerRadius = 10
        avatar.layer?.masksToBounds = true
        if let icon = lajiApprovalIcon(),
           let cg = icon.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            // 图标自带深底圆角（≈22%），铺满 44pt 后转角与 App 图标一致，不用再盖图形。
            avatar.layer?.contents = cg
            avatar.layer?.contentsGravity = .resizeAspect
            avatar.layer?.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
        } else {
            let gradient = CAGradientLayer()
            gradient.colors = [
                NSColor(srgbRed: 0.42, green: 0.66, blue: 1, alpha: 1).cgColor,
                NSColor(srgbRed: 0.16, green: 0.42, blue: 0.8, alpha: 1).cgColor,
            ]
            gradient.startPoint = CGPoint(x: 0.2, y: 1)
            gradient.endPoint = CGPoint(x: 0.85, y: 0)
            gradient.frame = NSRect(x: 0, y: 0, width: 44, height: 44)
            avatar.layer?.addSublayer(gradient)
            let avatarLabel = NSTextField(labelWithString: "L")
            avatarLabel.font = NSFont.systemFont(ofSize: 20, weight: .bold)
            avatarLabel.textColor = .white
            avatarLabel.alignment = .center
            avatarLabel.frame = NSRect(x: 0, y: 11, width: 44, height: 24)
            avatar.addSubview(avatarLabel)
        }
        card.addSubview(avatar)

        let sTitle = NSTextField(labelWithString: "")
        sTitle.font = NSFont.systemFont(ofSize: 14.5, weight: .semibold)
        sTitle.lineBreakMode = .byTruncatingTail
        card.addSubview(sTitle)

        let sDesc = NSTextField(labelWithString: "")
        sDesc.font = NSFont.systemFont(ofSize: 12.5)
        // 说明只留一行（参考系统通知那种一句话），不再挤两行小字。
        sDesc.lineBreakMode = .byTruncatingTail
        sDesc.maximumNumberOfLines = 1
        sDesc.cell?.wraps = false
        sDesc.cell?.usesSingleLineMode = true
        card.addSubview(sDesc)

        let sDeny = ApprovalButton(title: "拒绝", target: self, action: #selector(sheetDeny))
        let sOnce = ApprovalButton(title: "允许一次", target: self, action: #selector(sheetOnce))
        let sAlways = ApprovalButton(title: "总是允许", target: self, action: #selector(sheetAlways))
        for btn in [sDeny, sOnce, sAlways] {
            btn.isBordered = false
            btn.bezelStyle = .regularSquare
            btn.alignment = .center
            card.addSubview(btn)
        }

        self.sheetPanel = sheet
        self.sheetCard = card
        self.sheetAvatar = avatar
        self.sheetTitle = sTitle
        self.sheetDesc = sDesc
        self.sheetDenyBtn = sDeny
        self.sheetOnceBtn = sOnce
        self.sheetAlwaysBtn = sAlways
        applySheetPalette()
    }

    /// 柔色填充按钮：无 bezel，圆角底自己画；主按钮淡蓝底 + 蓝字，其余淡灰底 + 深色字。
    private func styleApprovalButton(_ btn: ApprovalButton, title: String, fill: NSColor, text: NSColor, bold: Bool) {
        let font = NSFont.systemFont(ofSize: 12.5, weight: bold ? .semibold : .regular)
        btn.title = title
        btn.font = font
        btn.fill = fill
        btn.attributedTitle = NSAttributedString(string: title, attributes: [
            .foregroundColor: text,
            .font: font,
        ])
        btn.applyFill()
    }

    /// 每次弹之前重刷一遍配色：系统切明暗后不必重启 helper。
    private func applySheetPalette() {
        let p = ApprovalPalette.current()
        sheetCard?.layer?.backgroundColor = p.card.cgColor
        sheetCard?.layer?.borderWidth = 1
        sheetCard?.layer?.borderColor = p.border.cgColor
        sheetTitle?.textColor = p.title
        sheetDesc?.textColor = p.body
        if let btn = sheetDenyBtn {
            styleApprovalButton(btn, title: "拒绝", fill: p.neutralFill, text: p.neutralText, bold: false)
        }
        if let btn = sheetOnceBtn {
            styleApprovalButton(btn, title: "允许一次", fill: p.neutralFill, text: p.neutralText, bold: false)
        }
        if let btn = sheetAlwaysBtn {
            styleApprovalButton(btn, title: "总是允许", fill: p.accentFill, text: p.accentText, bold: true)
        }
    }

    private func styleActionButton(_ btn: NSButton, ghost: Bool = false, danger: Bool = false, primary: Bool = false) {
        btn.bezelStyle = .rounded
        btn.font = NSFont.systemFont(ofSize: DockMetrics.minFont)
        if primary { btn.contentTintColor = .white }
    }

    private func layoutMini() {
        guard let row = miniRow, let dots = miniDots else { return }
        let b = row.bounds
        dots.subviews.forEach { $0.removeFromSuperview() }
        let colors = snapshotCache.map { $0.status.dotColor }
        for (i, c) in colors.enumerated() {
            let d = NSView()
            d.wantsLayer = true
            d.layer?.cornerRadius = 3
            d.layer?.backgroundColor = c.cgColor
            d.frame = NSRect(x: CGFloat(i) * 14, y: (b.height - 6) / 2, width: 6, height: 6)
            dots.addSubview(d)
        }
        dots.frame = NSRect(x: 18, y: 0, width: CGFloat(max(1, colors.count)) * 14, height: b.height)
        miniLabel?.frame = NSRect(x: dots.frame.maxX + 8, y: 0,
                                  width: b.width - dots.frame.maxX - 34, height: b.height)
    }

    private func layoutModal() {
        guard let card = modalCard else { return }
        let b = card.bounds
        let pad: CGFloat = 18
        modalTitle?.frame = NSRect(x: pad, y: b.height - 32, width: 300, height: 20)
        modalMeta?.frame = NSRect(x: 320, y: b.height - 32, width: 320, height: 20)
        modalCloseBtn?.frame = NSRect(x: b.width - pad - 26, y: b.height - 32, width: 26, height: 26)
        let footH: CGFloat = 52
        modalImage?.frame = NSRect(x: pad, y: footH, width: b.width - pad * 2,
                                   height: b.height - footH - pad - 36)
        modalHud?.frame = NSRect(x: pad, y: 16, width: 380, height: 20)
        var bx = b.width - pad
        let specs: [(NSButton?, CGFloat)] = [
            (modalTakeBtn, 104), (modalStopBtn, 76), (modalPauseBtn, 76), (modalMoreBtn, 40)
        ]
        for (btn, w) in specs {
            guard let btn else { continue }
            bx -= w
            btn.frame = NSRect(x: bx, y: 14, width: w, height: 26)
            bx -= 10
        }
    }

    private func layoutTakeover() {
        guard let bg = takeBg else { return }
        let b = bg.bounds
        takeTitle?.frame = NSRect(x: 24, y: b.height - 40, width: 320, height: 22)
        takeMeta?.frame = NSRect(x: 360, y: b.height - 40, width: 380, height: 20)
        takeoverNotice?.frame = NSRect(x: 360, y: b.height - 64, width: 520, height: 18)
        // 最右留给常驻 ✕；归还 / 停止 / 暂停排在它左边。
        let closeW: CGFloat = 36
        var bx = b.width - 24 - closeW - 10
        let specs: [(NSButton?, CGFloat)] = [(takeBackBtn, 110), (takeStopBtn, 76), (takePauseBtn, 76)]
        for (btn, w) in specs {
            guard let btn else { continue }
            bx -= w
            btn.frame = NSRect(x: bx, y: b.height - 42, width: w, height: 28)
            bx -= 10
        }
        takeCloseBtn?.frame = NSRect(x: b.width - 24 - closeW, y: b.height - 42, width: closeW, height: 28)
        let headH: CGFloat = 64
        takeImage?.frame = NSRect(x: 40, y: 24, width: b.width - 80, height: b.height - headH - 48)
        takeEmpty?.frame = takeImage?.frame.insetBy(dx: 24, dy: 0) ?? .zero
        proxyCursor?.frame = b
    }

    private func layoutSheet() {
        guard let card = sheetCard else { return }
        let b = card.bounds
        let pad: CGFloat = 16
        let avatar: CGFloat = 44
        let avatarTop = b.height - pad - avatar
        sheetAvatar?.frame = NSRect(x: pad, y: avatarTop, width: avatar, height: avatar)
        let textX = pad + avatar + 12
        let textW = b.width - textX - pad
        sheetTitle?.frame = NSRect(x: textX, y: avatarTop + 12, width: textW, height: 22)
        sheetDesc?.frame = NSRect(x: textX, y: 64, width: textW, height: 18)
        // 按钮并排等宽，主按钮在最右（和系统通知的「忽略 / 去查看」同序）。
        let gap: CGFloat = 10
        let buttons = [sheetDenyBtn, sheetOnceBtn, sheetAlwaysBtn]
        let count = CGFloat(buttons.count)
        let btnW = floor((b.width - pad * 2 - gap * (count - 1)) / count)
        for (i, btn) in buttons.enumerated() {
            guard let btn else { continue }
            btn.frame = NSRect(x: pad + CGFloat(i) * (btnW + gap), y: pad, width: btnW, height: 34)
        }
    }

    private func subscribe() {
        ActionFeed.shared.observe { [weak self] a in
            DispatchQueue.main.async { self?.handleAction(a) }
        }
    }

    /// 挂审批闸门钩子：首次操作某 app 时弹审批层。
    private func wireApprovalHook() {
        approvalPrompt = { [weak self] key, name in
            DispatchQueue.main.sync {
                self?.pendingAppKey = key
                self?.pendingAppName = name
                self?.showApprovalSheet(appName: name)
            }
            // 演示期未做模态阻塞轮询；默认按 once 放行，决策落盘由按钮回填。
            return .once
        }
    }

    // MARK: 任务同步

    func refresh() { DispatchQueue.main.async { self.refreshOnMain() } }

    private func mainScreen() -> NSScreen? {
        let mainID = CGMainDisplayID()
        return NSScreen.screens.first {
            let n = ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)
            return n?.uint32Value == mainID
        } ?? NSScreen.main
    }

    private func refreshOnMain() {
        let all = TaskRegistry.shared.snapshot().sorted { $0.code < $1.code }
        snapshotCache = all
        if !all.isEmpty { forceIdleShow = false }
        guard FocusPolicy.shared.canShowDock else {
            stripPanel?.orderOut(nil); miniPanel?.orderOut(nil)
            return
        }
        if selectedID == nil || !(all.contains { $0.id == selectedID }) {
            selectedID = all.first?.id
        }

        rebuildStrip(all)
        layoutStrip(all)

        layoutMini()

        if let modalID, all.contains(where: { $0.id == modalID }) {
            renderModal()
        } else {
            closeModal()
        }
        if let takeoverID, all.contains(where: { $0.id == takeoverID }) {
            renderTakeover()
        } else {
            exitTakeover()
        }
        positionPanels(all: all)
        applyVisibility()
    }

    /// 面板可见性唯一裁决点：弹框/接管打开时藏横带与药丸，其余按展开/收起态。
    /// NSWindow 的 orderFront/orderOut 只能在主线程调用，否则 AppKit 内部断言崩溃（SIGTRAP）。
    private func applyVisibility() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.applyVisibility() }
            return
        }
        let hidden = modalID != nil || takeoverID != nil
        // 任务清空后不该在屏幕上留一块空坞：没人接手它就自己收走，下次有任务再出来。
        let idle = snapshotCache.isEmpty && !forceIdleShow
        stripPanel?.hideState = hidden || idle || !expanded
        miniPanel?.hideState = hidden || idle || expanded
        scrimPanel?.hideState = modalID == nil && takeoverID == nil
        modalPanel?.hideState = modalID == nil
        takePanel?.hideState = takeoverID == nil
        if hidden {
            if modalID != nil { scrimPanel?.orderFront(nil); modalPanel?.orderFront(nil) }
            if takeoverID != nil { scrimPanel?.orderFront(nil); takePanel?.orderFront(nil) }
        } else if idle {
            stripPanel?.orderOut(nil); miniPanel?.orderOut(nil)
        } else if expanded {
            stripPanel?.orderFront(nil)
        } else {
            miniPanel?.orderFront(nil)
        }
    }

    private func rebuildStrip(_ all: [TaskState]) {
        guard let stripContent else { return }
        // 清掉旧格
        for cell in cells.values { cell.removeFromSuperview() }
        cells.removeAll(keepingCapacity: true)

        for state in all {
            let cell = ThumbCell(state: state)
            cell.onSelect = { [weak self] in self?.selectTask(id: state.id); self?.takeover(id: state.id) }
            cell.onTakeover = { [weak self] in self?.selectTask(id: state.id); self?.takeover(id: state.id) }
            cell.onContext = { [weak self] event in self?.selectTask(id: state.id); self?.openContextMenu(event: event, id: state.id) }
            cells[state.id] = cell
            stripContent.addSubview(cell)
        }
    }

    private func layoutStrip(_ all: [TaskState]) {
        let plan = DockLayout.plan(count: all.count, tier: tier)
        for (i, state) in all.enumerated() {
            guard let cell = cells[state.id], i < plan.frames.count else { continue }
            cell.frame = plan.frames[i]
            cell.isSelected = selectedID == state.id
            cell.refresh(state: state, image: images[state.id])
        }

        // 末尾 `+` 与圆形 `⌄` 收起钮，紧跟最后一格。
        let addBtn = stripContent?.viewWithTag(901) as? NSButton ?? makeAddButton()
        let foldBtn = stripContent?.viewWithTag(902) as? NSButton ?? makeFoldButton()
        let lastFrame = plan.frames.last ?? .zero
        let addX = lastFrame.maxX + (all.isEmpty ? DockMetrics.pad : DockMetrics.gap)
        addBtn.frame = NSRect(x: addX, y: DockMetrics.pad, width: DockMetrics.addW,
                              height: DockMetrics.thumbH * DockMetrics.addW / (DockMetrics.addW * 16 / 11))
        foldBtn.frame = NSRect(x: addBtn.frame.maxX + DockMetrics.gap, y: DockMetrics.pad + 2,
                               width: 26, height: 26)

        let dockSize = CGSize(width: max(plan.dockSize.width, addBtn.frame.maxX + DockMetrics.pad),
                              height: plan.dockSize.height)
        positionPanels(all: all, dockSize: dockSize)
    }

    private func makeAddButton() -> NSButton {
        let b = NSButton(title: "+", target: self, action: #selector(addNewTask))
        b.tag = 901
        b.bezelStyle = .rounded
        b.font = NSFont.systemFont(ofSize: 21, weight: .light)
        b.contentTintColor = NSColor(calibratedWhite: 0.5, alpha: 1)
        stripContent?.addSubview(b)
        return b
    }

    private func makeFoldButton() -> NSButton {
        let b = NSButton(title: "⌄", target: self, action: #selector(toggleCollapse))
        b.tag = 902
        b.bezelStyle = .rounded
        b.font = NSFont.systemFont(ofSize: 11)
        stripContent?.addSubview(b)
        return b
    }

    private func positionPanels(all: [TaskState], dockSize: CGSize? = nil) {
        guard let screen = mainScreen() else { return }
        let vf = screen.visibleFrame
        if let stripPanel, let dockSize {
            let frame = NSRect(x: vf.maxX - dockSize.width - margin,
                               y: vf.minY + margin,
                               width: dockSize.width, height: dockSize.height)
            stripPanel.setFrame(frame, display: true)
        }
        if let miniPanel {
            let running = all.filter { $0.status == .running }.count
            let paused = all.filter { $0.status == .paused }.count
            let failed = all.filter { $0.status == .failed }.count
            var summary = "没有任务 · 点我新建"
            if !all.isEmpty {
                summary = "\(running) 台在跑"
                if paused > 0 { summary += "，\(paused) 台暂停" }
                if failed > 0 { summary += "，\(failed) 台失败" }
            }
            miniLabel?.stringValue = summary
            let w: CGFloat = 220
            miniPanel.setFrame(NSRect(x: vf.maxX - w - margin, y: vf.minY + margin,
                                      width: w, height: DockMetrics.pillH), display: true)
        }
        if let scrimPanel { scrimPanel.setFrame(screen.frame, display: true) }
        if let modalPanel {
            // 贴坞往上长：右边界对齐坞右边界，底边距坞顶 10px；不居中、不压屏中央。
            let dockFrame = stripPanel?.frame ?? NSRect(x: vf.maxX - 332, y: vf.minY, width: 332, height: 175)
            let menuBarH = screen.frame.maxY - vf.maxY
            let modalW = min(900, dockFrame.maxX - 24)
            let availH = vf.maxY - menuBarH - 24
            let modalH = min(modalW * 0.625 + 96, availH)
            let mx = dockFrame.maxX - modalW
            let my = max(vf.minY, dockFrame.minY - 10 - modalH)
            modalPanel.setFrame(NSRect(x: mx, y: my, width: modalW, height: modalH), display: true)
        }
        // 接管壳（KVM 面板）同样贴坞上方右对齐：不全屏、不居中、不盖菜单栏。
        if let takePanel {
            let dockFrame = stripPanel?.frame ?? NSRect(x: vf.maxX - 332, y: vf.minY, width: 332, height: 175)
            let menuBarH = screen.frame.maxY - vf.maxY
            let kvmW = min(900, dockFrame.maxX - 24)
            let availH = vf.maxY - menuBarH - 24
            let kvmH = min(kvmW * 0.625 + 96, availH)
            let kx = dockFrame.maxX - kvmW
            let ky = max(vf.minY, dockFrame.minY - 10 - kvmH)
            takePanel.setFrame(NSRect(x: kx, y: ky, width: kvmW, height: kvmH), display: true)
        }
        if let sheetPanel {
            sheetPanel.setFrame(NSRect(x: screen.frame.midX - 196, y: screen.frame.midY - 88,
                                       width: 392, height: 150), display: true)
        }
    }

    // MARK: 帧循环

    private func tick() {
        DispatchQueue.main.async {
            self.checkTakeoverHealth()
            let snap = TaskRegistry.shared.snapshot()
            let key = snap.map { $0.id }.joined(separator: ",")
            if key != self.lastSnapshotKey {
                self.lastSnapshotKey = key
                self.refreshOnMain()
            }
            let now = Date()
            for state in snap {
                // 接管态 / 弹框态 12fps 刷新；坞缩略图 1fps。
                let interval: TimeInterval
                if state.id == self.takeoverID || state.id == self.modalID { interval = 1.0 / 12 }
                else { interval = 1.0 }
                if let last = self.lastCaptureAt[state.id], now.timeIntervalSince(last) < interval { continue }
                self.lastCaptureAt[state.id] = now
                let id = state.windowBound ? CGMainDisplayID() : state.displayID
                Task { [self] in
                    // 窗口级抓帧优先：直接取目标窗内容（遮挡也能合成）；取不到再回落整屏抓帧后按窗裁剪。
                    let g0 = CFAbsoluteTimeGetCurrent()
                    let cropped: CGImage
                    if let wimg = await DisplayCapture.image(pid: state.pid) {
                        cropped = wimg
                    } else if let dimg = await DisplayCapture.image(displayID: id) {
                        cropped = DisplayCapture.crop(dimg, pid: state.pid, displayBounds: state.displayBounds) ?? dimg
                    } else { return }
                    let grabMs = (CFAbsoluteTimeGetCurrent() - g0) * 1000
                    await MainActor.run {
                        self.grabMsSamples.append(grabMs)
                        self.images[state.id] = cropped
                        if let cell = self.cells[state.id] { cell.refresh(state: state, image: cropped) }
                        if self.modalID == state.id { self.renderModalImage(cropped) }
                        if self.takeoverID == state.id { self.renderTakeoverImage(cropped) }
                    }
                }
            }
        }
    }

    private func handleAction(_ a: TaskAction) {
        recentActionID = a.taskID
        lastAction[a.taskID] = a
        // agent 动作落点：从动作通道取全局点，反向映射到面板画青色代理光标；取不到不画。
        if a.taskID == takeoverID, a.ok, let p = a.point {
            showAgentCursor(global: p)
        }
    }

    // MARK: 弹框 / 接管渲染

    private func state(by id: String?) -> TaskState? {
        guard let id else { return nil }
        return snapshotCache.first { $0.id == id }
    }

    private func renderModal() {
        guard let t = state(by: modalID) else { closeModal(); return }
        modalTitle?.stringValue = "\(t.code) · \(t.appName)"
        let act = lastAction[t.id]
        let channel = act.map { HudSpeak.channelLabel($0.channel) } ?? "AX"
        let ms = act?.ms ?? 0
        let step = t.planStep.map { "\($0)" } ?? "–"
        let total = t.planTotal.map { "\($0)" } ?? "7"
        modalMeta?.stringValue = "\(channel) · \(ms)ms · 步骤 \(step)/\(total)"
        modalHud?.isHidden = true
        modalTakeBtn?.isHidden = true
        modalPauseBtn?.title = t.status == .paused ? "继续" : "暂停"
        renderModalImage(images[t.id])
        layoutModal()
    }

    private func renderModalImage(_ image: CGImage?) {
        guard let image else { return }
        modalImage?.image = NSImage(cgImage: image, size: .zero)
    }

    private func renderTakeover() {
        guard let t = state(by: takeoverID) else { exitTakeover(); return }
        takeTitle?.stringValue = "\(t.code) · \(t.appName)"
        takeMeta?.stringValue = "你正在操作 · agent 已停手"
        takePauseBtn?.title = t.status == .paused ? "继续" : "暂停"
        takeEmpty?.isHidden = !t.screenEmpty
        renderTakeoverImage(images[t.id])
        layoutTakeover()
    }

    private func renderTakeoverImage(_ image: CGImage?) {
        guard let image else { return }
        frameSeq += 1
        takeImage?.image = NSImage(cgImage: image, size: .zero)
        // 端到端 T1：本帧上屏；距最近一次点击 T0 的差值即人感知延迟。
        if let t0 = clickT0 {
            frameSamplesMs.append(Date().timeIntervalSince(t0) * 1000)
            clickT0 = nil
        }
        guard let samples = Self.sampleRGB(image) else { return }
        defer { lastSampleRGB = samples }
        guard let prev = lastSampleRGB, prev.count == samples.count else {
            lastImageChangeAt = Date()
            return
        }
        // 区域采样差异率：任一通道差超过阈值的样本占比；低于 3% 视为画面未变。
        var diff: Int = 0
        let total = samples.count / 3
        for i in 0..<total {
            let dr = abs(Int(prev[i*3])   - Int(samples[i*3]))
            let dg = abs(Int(prev[i*3+1]) - Int(samples[i*3+1]))
            let db = abs(Int(prev[i*3+2]) - Int(samples[i*3+2]))
            if max(dr, dg, db) > 24 { diff += 1 }
        }
        let rate = Double(diff) / Double(total)
        if rate > 0.03 { lastImageChangeAt = Date() }
    }

    /// 固定网格区域采样：cols×rows 取点，扁平返回 r,g,b 交错。
    /// 走 NSBitmapImageRep.bitmapData，避免底层 provider 的行步长 / 通道序假设。
    private static func sampleRGB(_ image: CGImage) -> [UInt8]? {
        let rep = NSBitmapImageRep(cgImage: image)
        guard let data = rep.bitmapData else { return nil }
        let w = rep.pixelsWide, h = rep.pixelsHigh
        let bpr = rep.bytesPerRow
        let cols = 24, rows = 14
        var out: [UInt8] = []
        out.reserveCapacity(cols * rows * 3)
        var r = 0
        while r < rows {
            var c = 0
            while c < cols {
                let x = min(w - 1, Int(Double(w) * (Double(c) + 0.5) / Double(cols)))
                let y = min(h - 1, Int(Double(h) * (Double(r) + 0.5) / Double(rows)))
                let off = y * bpr + x * 4
                if off + 2 < bpr * h {
                    out.append(data[off])     // R
                    out.append(data[off + 1]) // G
                    out.append(data[off + 2]) // B
                }
                c += 1
            }
            r += 1
        }
        return out.isEmpty ? nil : out
    }

    // MARK: 接管逃生 / fail-open

    private func noteActivity() {
        lastTakeoverActivity = Date()
        lastHumanEventAt = Date()
    }

    /// 人第一次点下面板＝明确要操作：这一刻才激活本 app、置 key 收键盘；
    /// 打开面板时仍保持 nonactivating、不抢前台。退出时激活还给原前台 app。
    private func activatePanelForInteraction() {
        // 回灌点击会让靶窗抢前台；每次面板交互都重新把激活与 key 收回面板，保证后续按键进面板。
        if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular) }
        NSApp.activate(ignoringOtherApps: true)
        takePanel?.orderFrontRegardless()
        takePanel?.makeKeyAndOrderFront(nil)
        panelActivated = true
    }

    /// 打开面板后 300ms 内忽略回灌事件：避免打开那一下的 mouseUp / 点击被当成用户操作，
    /// 也防止它立刻触发「点外部关闭」。
    private func ignoreOpenGesture() -> Bool {
        Date().timeIntervalSince(takeOpenedAt) < 0.3
    }

    /// 接管期间周期性体检：目标死了 / 回灌后画面无变化 / 长时间无操作就自动归还，不能把人锁在壳里。
    private func checkTakeoverHealth() {
        guard takeoverID != nil else { return }
        if takeoverPID != 0 && kill(takeoverPID, 0) != 0 {
            requestExitTakeover(reason: "目标没响应，已交还 agent（目标进程已退出）")
            return
        }
        // 连续 5 次回灌后 1 秒内画面仍无变化 → 目标没响应，fail-open 交还。
        // 最近 3 秒内有人面板操作则暂停该判定，避免人正在打字 / 点击时被误踢。
        let recentlyActive = Date().timeIntervalSince(lastHumanEventAt) < 3.0
        if takeoverPostCount >= 5 && !recentlyActive && Date().timeIntervalSince(lastImageChangeAt) > 1.0 {
            takeoverNotice?.stringValue = "目标没响应，已交还 agent"
            requestExitTakeover(reason: "目标没响应，已交还 agent（回灌 \(takeoverPostCount) 次后画面无变化）")
            return
        }
        // 空闲 3 分钟才自动退出；只在「无任何事件且画面无变化」时计时。
        if Date().timeIntervalSince(lastTakeoverActivity) > 180 {
            requestExitTakeover(reason: "3 分钟无操作，自动归还控制")
            return
        }
    }

    /// 回灌失败记账：800ms 内连续 3 次失败就 fail-open 退出。
    private func recordPostFail() {
        let now = Date()
        if let last = lastFailAt, now.timeIntervalSince(last) > 0.8 { takeoverPostFail = 0 }
        lastFailAt = now
        takeoverPostFail += 1
        if takeoverPostFail >= 3 {
            requestExitTakeover(reason: "回灌连续失败，已归还控制")
        }
    }

    // MARK: 接管事件回灌

    /// 面板本地坐标 → 窗口局部 + 窗口全局 origin（top-left 原点）。
    /// 取景矩形 = 目标窗 +24px 留白（裁回屏内）；窗口未出来回落整屏。
    private struct MapHit {
        var local: CGPoint      // 窗口局部像素（左上原点）
        var origin: CGPoint     // 窗口全局 origin
        var global: CGPoint      // 全局 CG = origin + local
        var crop: CGRect         // 当前取景矩形（全局 CG）
    }

    /// 当前取景坐标系所在屏 bounds：display 模式取任务屏；窗口绑定模式（displayID=0）
    /// 按目标窗落在的屏取，拿不到窗才回落主屏整屏。
    private func currentBounds() -> CGRect {
        if takeoverDisplayID != 0 { return CGDisplayBounds(takeoverDisplayID) }
        if let win = DisplayCapture.windowFrame(pid: takeoverPID) {
            let screen = NSScreen.screens.first(where: { $0.frame.intersects(win) })
            return screen?.frame ?? NSScreen.main?.frame ?? .zero
        }
        return NSScreen.main?.frame ?? .zero
    }

    private func takeoverFrame() -> (crop: CGRect, window: CGRect, whole: Bool) {
        let bounds = currentBounds()
        if let c = winFrameCache, Date().timeIntervalSince(c.at) < 0.2 {
            return (c.frame, c.window, c.whole)
        }
        if let win = DisplayCapture.windowFrame(pid: takeoverPID, in: bounds) {
            let crop = DisplayCapture.cropRect(win: win, displayBounds: bounds)
            winFrameCache = (crop, win, Date(), false)
            return (crop, win, false)
        }
        winFrameCache = (bounds, bounds, Date(), true)
        return (bounds, bounds, true)
    }

    /// 取景几何（fit 等比居中框 / crop 取景矩形 / 目标窗），正向、反向映射共用同一份计算。
    private func takeoverGeometry() -> (fit: CGRect, crop: CGRect, win: CGRect)? {
        guard let image = takeImage, takeoverPID != 0 else { return nil }
        let bounds = currentBounds()
        guard bounds.width > 0, bounds.height > 0 else { return nil }
        let (crop, win, _) = takeoverFrame()
        let imgFrame = image.frame
        let aspect = crop.width / max(1, crop.height)
        var fit = imgFrame
        let frameAspect = imgFrame.width / max(1, imgFrame.height)
        if frameAspect > aspect {
            fit.size.width = imgFrame.height * aspect
            fit.origin.x = imgFrame.minX + (imgFrame.width - fit.width) / 2
        } else {
            fit.size.height = imgFrame.width / aspect
            fit.origin.y = imgFrame.minY + (imgFrame.height - fit.height) / 2
        }
        return (fit, crop, win)
    }

    private func mappedTakeoverPoint(_ panelPoint: NSPoint) -> MapHit? {
        guard let g = takeoverGeometry() else { return nil }
        let fit = g.fit, crop = g.crop, win = g.win
        // panelPoint 是 locationInWindow（= takeBg/contentView 坐标）；fit 同为 image.frame 坐标系。
        guard fit.contains(panelPoint) else { return nil }
        let rx = (panelPoint.x - fit.minX) / fit.width
        let ry = 1 - (panelPoint.y - fit.minY) / fit.height
        let px = rx * crop.width, py = ry * crop.height
        // 取景矩形相对窗口的留白（margin = win.min - crop.min），换算回窗口局部并夹到窗内。
        let marginX = win.minX - crop.minX
        let marginY = win.minY - crop.minY
        var lx = px - marginX
        var ly = py - marginY
        lx = min(max(lx, 0), win.width); ly = min(max(ly, 0), win.height)
        let local = CGPoint(x: lx, y: ly)
        let origin = win.origin
        let global = CGPoint(x: origin.x + lx, y: origin.y + ly)
        return MapHit(local: local, origin: origin, global: global, crop: crop)
    }

    /// 反向映射：全局点 → 面板坐标（agent 光标落点用，与正向同一套取景几何）。取不到返回 nil。
    private func panelPoint(forGlobal global: CGPoint) -> NSPoint? {
        guard let g = takeoverGeometry() else { return nil }
        let fit = g.fit, crop = g.crop, win = g.win
        let lx = min(max(global.x - win.origin.x, 0), win.width)
        let ly = min(max(global.y - win.origin.y, 0), win.height)
        let marginX = win.minX - crop.minX
        let marginY = win.minY - crop.minY
        let px = lx + marginX, py = ly + marginY
        let rx = px / crop.width, ry = py / crop.height
        guard rx >= 0, rx <= 1, ry >= 0, ry <= 1 else { return nil }
        return NSPoint(x: fit.minX + rx * fit.width,
                       y: fit.minY + (1 - ry) * fit.height)
    }

    private func showHumanCursor(at panelPoint: NSPoint, ripple: Bool = false) {
        proxyCursor?.show(at: panelPoint, mode: .human, ripple: ripple)
    }

    private func showAgentCursor(global: CGPoint) {
        guard let p = panelPoint(forGlobal: global) else { return }
        proxyCursor?.show(at: p, mode: .agent, ripple: true)
    }

    private func positionDot(at panelPoint: NSPoint) {
        guard let dot = takeDot else { return }
        dot.isHidden = false
        let r: CGFloat = 12
        dot.frame = NSRect(x: panelPoint.x - r / 2, y: panelPoint.y - r / 2, width: r, height: r)
    }

    func takeoverMouse(type: CGEventType, button: CGMouseButton, at panelPoint: NSPoint) {
        noteActivity()
        activatePanelForInteraction()
        guard !ignoreOpenGesture() else { return }
        guard takeoverPID != 0, kill(takeoverPID, 0) == 0 else { recordPostFail(); return }
        guard let hit = mappedTakeoverPoint(panelPoint) else { recordPostFail(); return }
        let global = hit.global
        takeoverPostCount += 1
        let isDown = type == .leftMouseDown || type == .rightMouseDown
        if isDown { clickT0 = Date() }   // 端到端 T0：点击按下时刻
        NSLog("[kvm] panel mouseDown px=%.1f py=%.1f → local (%.1f,%.1f) origin=(%.1f,%.1f) global (%.1f,%.1f)",
              panelPoint.x, panelPoint.y, hit.local.x, hit.local.y, hit.origin.x, hit.origin.y, global.x, global.y)

        let viaCua = Self.usesCuaBackend && cuaDaemonAvailable()
        if viaCua {
            // CUA 只在按下时发一次点击（内部处理 down/up）；拖拽/抬起忽略。
            if isDown, cuaMouse(global: global, button: button) {
                takeoverPostFail = 0
            } else if !isDown {
                takeoverPostFail = 0
            } else {
                // daemon / 上下文不可用 → 回落 native，记一次失败计数。
                nativeMouse(type: type, button: button, global: global)
                recordPostFail()
            }
        } else {
            nativeMouse(type: type, button: button, global: global)
            takeoverPostFail = 0
        }
        showHumanCursor(at: panelPoint, ripple: isDown)
    }

    /// native 支路：合成 CGEvent 回灌到系统 tap（现有实现，保留不动）。
    private func nativeMouse(type: CGEventType, button: CGMouseButton, global: CGPoint) {
        let t0 = CFAbsoluteTimeGetCurrent()
        let src = CGEventSource(stateID: .hidSystemState)
        let ev = CGEvent(mouseEventSource: src, mouseType: type,
                         mouseCursorPosition: global, mouseButton: button)
        ev?.flags = takeoverFlags
        ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        ev?.post(tap: .cghidEventTap)
        NSLog("[kvm] forwarded mouseType=\(type.rawValue) post=cghidEventTap ms=%.1f", (CFAbsoluteTimeGetCurrent() - t0) * 1000)
    }

    /// CUA 支路：优先命中 AX 元素用 element_token，否则窗口局部像素点击。
    private func cuaMouse(global: CGPoint, button: CGMouseButton) -> Bool {
        let t0 = CFAbsoluteTimeGetCurrent()
        guard let ctx = cuaRefreshContext() else { return false }
        var token: String?
        var bestArea: CGFloat = .greatestFiniteMagnitude
        for e in ctx.elements {
            guard let f = e["frame"] as? [String: Any] else { continue }
            let ex = f["x"] as? CGFloat ?? 0, ey = f["y"] as? CGFloat ?? 0
            let ew = f["w"] as? CGFloat ?? 0, eh = f["h"] as? CGFloat ?? 0
            let area = ew * eh
            // 跳过 depth=0 的根窗口帧（全覆盖，不是可点目标）。
            if (e["depth"] as? Int ?? 0) == 0 { continue }
            guard global.x >= ex && global.x <= ex + ew && global.y >= ey && global.y <= ey + eh else { continue }
            if area < bestArea { bestArea = area; token = e["element_token"] as? String }
        }
        var args: [String: Any] = ["pid": Int(takeoverPID), "window_id": Int(ctx.windowID), "session": Self.cuaSession,
                                   "post_action_wait": "none"]
        if let rev = ctx.revision { args["ui_tree_revision"] = rev }
        if button == .right { args["button"] = "right" }
        if let token {
            args["element_token"] = token
        } else {
            let lx = global.x - ctx.origin.x, ly = global.y - ctx.origin.y
            args["x"] = lx; args["y"] = ly
            if let cap = ctx.captureID { args["capture_id"] = cap }
        }
        let resp = cuaCall(tool: "click", args: args)
        let ok = cuaSuccess(resp)
        NSLog("[kvm] cua click pid=\(takeoverPID) global=(%.1f,%.1f) token=\(token ?? "px") ok=\(ok) ms=%.1f", global.x, global.y, (CFAbsoluteTimeGetCurrent() - t0) * 1000)
        return ok
    }

    func takeoverScroll(dy: Int, dx: Int, at panelPoint: NSPoint) {
        noteActivity()
        guard !ignoreOpenGesture() else { return }
        guard takeoverPID != 0, kill(takeoverPID, 0) == 0 else { recordPostFail(); return }
        if Self.usesCuaBackend && cuaDaemonAvailable() {
            if cuaScroll(dy: dy, dx: dx, at: panelPoint) { takeoverPostFail = 0 } else { recordPostFail() }
        } else {
            let src = CGEventSource(stateID: .hidSystemState)
            let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
                             wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
            ev?.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
            ev?.post(tap: .cghidEventTap)
            takeoverPostFail = 0
        }
    }

    private func cuaScroll(dy: Int, dx: Int, at panelPoint: NSPoint) -> Bool {
        guard let ctx = cuaRefreshContext(), let hit = mappedTakeoverPoint(panelPoint) else { return false }
        let lx = hit.local.x, ly = hit.local.y
        let direction: String
        let amount: Int
        if abs(dy) >= abs(dx) {
            direction = dy >= 0 ? "down" : "up"
            amount = min(50, max(1, abs(dy)))
        } else {
            direction = dx >= 0 ? "right" : "left"
            amount = min(50, max(1, abs(dx)))
        }
        var args: [String: Any] = ["pid": Int(takeoverPID), "window_id": Int(ctx.windowID),
                                   "session": Self.cuaSession,
                                   "x": lx, "y": ly, "direction": direction, "amount": amount]
        if let rev = ctx.revision { args["ui_tree_revision"] = rev }
        if let cap = ctx.captureID { args["capture_id"] = cap }
        let resp = cuaCall(tool: "scroll", args: args)
        let ok = cuaSuccess(resp)
        NSLog("[kvm] cua scroll \(direction) x\(amount) local=(%.1f,%.1f) ok=\(ok)", lx, ly)
        return ok
    }

    func takeoverKey(event: NSEvent, down: Bool) {
        let chars = event.characters ?? ""
        postKey(chars: chars, code: UInt16(event.keyCode))
    }

    /// 面板按键转发出口：native 走 postToPid；cua 走 type_text（AXSetAttribute，不逐字符合成按键）。
    private func postKey(chars: String, code: UInt16) {
        noteActivity()
        guard !ignoreOpenGesture() else { return }
        guard takeoverPID != 0, kill(takeoverPID, 0) == 0 else { recordPostFail(); return }
        takeoverPostCount += 1

        if Self.usesCuaBackend && cuaDaemonAvailable() {
            cuaPostKey(chars: chars, code: code)
            return
        }

        let src = CGEventSource(stateID: .hidSystemState)
        guard let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true) else { recordPostFail(); return }
        ev.flags = takeoverFlags
        ev.setIntegerValueField(.eventSourceUserData, value: LAJI_MAGIC)
        if !chars.isEmpty {
            var units = Array(chars.utf16)
            ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        }
        ev.postToPid(takeoverPID)
        NSLog("[kvm] panel keyDown chars=\"\(chars)\" → postToPid \(takeoverPID)")
        takeoverPostFail = 0
    }

    /// cua 键盘：可打印字符进缓冲防抖批量 type_text；功能键走 press_key。
    private func cuaPostKey(chars: String, code: UInt16) {
        let printable = chars.allSatisfy { $0.isLetter || $0.isNumber || $0.isWhitespace || $0.isPunctuation }
        if printable && !chars.isEmpty {
            cuaTypeBuffer.append(chars)
            cuaTypeTimer?.invalidate()
            cuaTypeTimer = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: false) { [weak self] _ in
                self?.cuaFlushType()
            }
            NSLog("[kvm] cua type buffer += \"\(chars)\" (pending \(cuaTypeBuffer.count))")
            takeoverPostFail = 0
        } else {
            // 功能键（回车/删除/方向等）：映射到 CUA 键名，走 press_key。
            let keyName = Self.cuaKeyName(code: code)
            var args: [String: Any] = ["pid": Int(takeoverPID), "session": Self.cuaSession, "key": keyName]
            if let ctx = cuaRefreshContext() { args["window_id"] = Int(ctx.windowID) }
            let resp = cuaCall(tool: "press_key", args: args)
            let ok = cuaSuccess(resp)
            NSLog("[kvm] cua press_key \(keyName) ok=\(ok)")
            takeoverPostFail = ok ? 0 : takeoverPostFail + 1
        }
    }

    private func cuaFlushType() {
        guard !cuaTypeBuffer.isEmpty else { return }
        guard let ctx = cuaRefreshContext() else { recordPostFail(); return }
        var args: [String: Any] = ["pid": Int(takeoverPID), "text": cuaTypeBuffer, "session": Self.cuaSession]
        if let rev = ctx.revision { args["ui_tree_revision"] = rev }
        for e in ctx.elements where e["role"] as? String == "AXTextField" {
            args["element_token"] = e["element_token"]; break
        }
        let resp = cuaCall(tool: "type_text", args: args)
        let ok = cuaSuccess(resp)
        NSLog("[kvm] cua type_text \"\(cuaTypeBuffer)\" ok=\(ok)")
        cuaTypeBuffer = ""
        takeoverPostFail = ok ? 0 : takeoverPostFail + 1
    }

    // MARK: CuaDriver 调用封装

    private func cuaDaemonAvailable() -> Bool {
        FileManager.default.fileExists(atPath: Self.cuaBinary) && FileManager.default.fileExists(atPath: Self.cuaSocket)
    }

    /// 取靶窗当前主窗几何（CUA `list_windows`）+ 最近一次 `get_window_state` 的元素表，100ms 缓存。
    private func cuaRefreshContext() -> CuaWindowCtx? {
        if let c = cuaCtx, Date().timeIntervalSince(c.refreshedAt) < 0.1 {
            ctxCacheHits += 1
            return c
        }
        ctxCacheMisses += 1
        guard takeoverPID != 0 else { return nil }
        // 1) 先列窗口：CGWindowID 每次快照会变，必须用 CUA 当前返回的 window_id。
        let wins = cuaCall(tool: "list_windows", args: ["pid": Int(takeoverPID)])
        guard let wins, let winArr = wins["windows"] as? [[String: Any]], let w0 = winArr.first,
              let winID = w0["window_id"] as? Int else {
            cuaCtx = nil; return nil
        }
        let b0 = w0["bounds"] as? [String: Any] ?? [:]
        let origin = CGPoint(x: b0["x"] as? CGFloat ?? 0, y: b0["y"] as? CGFloat ?? 0)
        // 2) 同 session 取 AX 元素快照。
        let state = cuaCall(tool: "get_window_state", args: ["pid": Int(takeoverPID), "window_id": winID, "session": Self.cuaSession, "tree_format": "elements"])
        guard let state else { cuaCtx = nil; return nil }
        let elements = state["elements"] as? [[String: Any]] ?? []
        let cap = state["capture_id"] as? String
        let rev: Int?
        if let rv = state["ui_tree_revision"] as? Int { rev = rv }
        else if let rv = state["ui_tree_revision"] as? Double { rev = Int(rv) }
        else { rev = nil }
        let snap = state["snapshot_id"] as? String
        let ctx = CuaWindowCtx(windowID: UInt32(winID), origin: origin, captureID: cap,
                               elements: elements, revision: rev, snapshotID: snap, refreshedAt: Date())
        cuaCtx = ctx
        return ctx
    }

    /// 同步调一次 daemon，1.5s 超时；返回解析后的 JSON（失败 / 超时 / 非 JSON 返回 nil）。
    @discardableResult
    private func cuaCall(tool: String, args: [String: Any]) -> [String: Any]? {
        let t0 = CFAbsoluteTimeGetCurrent()
        guard FileManager.default.fileExists(atPath: Self.cuaBinary) else { return nil }
        var argDict = args; argDict["session"] = Self.cuaSession
        let json = (try? JSONSerialization.data(withJSONObject: argDict, options: [])) ?? Data()
        let argStr = String(data: json, encoding: .utf8) ?? "{}"
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: Self.cuaBinary)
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
            guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                NSLog("[kvm] cuaCall \(tool) ms=%.1f nil=parse", (CFAbsoluteTimeGetCurrent() - t0) * 1000); return nil
            }
            NSLog("[kvm] cuaCall \(tool) ms=%.1f", (CFAbsoluteTimeGetCurrent() - t0) * 1000)
            return obj
        } catch { return nil }
    }

    /// 判定 CUA 回执是否成功：status != refused 且无 code/refusal。
    private func cuaSuccess(_ resp: [String: Any]?) -> Bool {
        guard let resp else { return false }
        if resp["status"] as? String == "refused" { return false }
        if resp["code"] != nil { return false }
        if resp["refusal"] != nil { return false }
        return true
    }

    private static func cuaKeyName(code: UInt16) -> String {
        switch code {
        case 36: return "return"
        case 51: return "delete"
        case 53: return "escape"
        case 123: return "left"; case 124: return "right"
        case 125: return "down"; case 126: return "up"
        case 49: return "space"
        default: return "return"
        }
    }

    func takeoverFlagsChanged(event: NSEvent) {
        guard takeoverPID != 0 else { return }
        // 公开 API 没有单独创建 flagsChanged 事件的入口；修饰键状态记下来，
        // rides 到随后的鼠标 / 键盘事件 flags 上投给目标 pid。
        takeoverFlags = CGEventFlags(rawValue: UInt64(event.modifierFlags.rawValue))
    }

    private static let synthKeyCode: [Character: UInt16] = [
        "a":0, "s":1, "d":2, "f":3, "h":4, "g":5, "z":6, "x":7, "c":8, "v":9,
        "b":11, "q":12, "w":13, "e":14, "r":15, "y":16, "t":17, "k":18, "j":19,
        "u":20, "i":21, "o":31, "p":35, "n":45, "m":46, "l":37, " ":49
    ]

    /// 校验入口：在面板主线程合成按键，走与视图 keyDown 相同的 postKey → postToPid 链路。
    /// （后台 accessory 面板在本环境抬不到前台，系统 HID 键直达靶窗；此入口用于复验面板转发本身。）
    func synthesizeType(_ text: String) {
        DispatchQueue.main.async {
            for ch in text {
                let c = Character(ch.lowercased())
                guard let code = Self.synthKeyCode[c] else { continue }
                self.postKey(chars: String(ch), code: code)
            }
        }
    }

    func takeoverHover(at panelPoint: NSPoint) {
        noteActivity()
        showHumanCursor(at: panelPoint)
    }

    // MARK: 任务操作

    private func stopTask(id: String) {
        cuLog("[monitor] stopTask(\(id)) 调用方栈:\n\(Thread.callStackSymbols.prefix(12).joined(separator: "\n"))")
        DispatchQueue.main.async {
            do { try TaskRegistry.shared.stop(id) }
            catch { cuLog("[monitor] stop \(id) 失败: \(error)") }
            if self.selectedID == id { self.selectedID = nil }
            if self.modalID == id { self.closeModal() }
            if self.takeoverID == id { self.exitTakeover() }
            self.refreshOnMain()
        }
    }

    private func togglePause(id: String) {
        DispatchQueue.main.async {
            guard let st = TaskRegistry.shared.task(id: id) else { return }
            do {
                if st.status == .paused { try TaskRegistry.shared.resume(id) }
                else { try TaskRegistry.shared.pause(id) }
            } catch { cuLog("[monitor] pause/resume \(id) 失败: \(error)") }
            self.refreshOnMain()
        }
    }

    private func selectTask(id: String) {
        selectedID = id
        refreshOnMain()
    }

    private func takeover(id: String) {
        takeoverID = id
        modalID = nil
        enterTakeoverHooks(id)
        refreshOnMain()
    }

    private func enterTakeoverHooks(_ id: String) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.enterTakeoverHooks(id) }
            return
        }
        guard let st = TaskRegistry.shared.task(id: id) else { return }
        takeoverPID = st.pid
        takeoverDisplayID = st.displayID
        takeoverWindowBound = st.windowBound
        takeoverWindowID = st.windowID
        // 置人接管标记：本任务后续自动动作一律 E_HUMAN_TAKEOVER，退出才恢复。
        TaskRegistry.shared.setHumanTakeover(id: id, true)
        takeoverFlags = []
        takeoverPostFail = 0
        takeoverPostCount = 0
        lastFailAt = nil
        lastSampleRGB = nil
        lastImageChangeAt = Date()
        lastHumanEventAt = Date()
        lastTakeoverActivity = Date()
        takeoverEnteredAt = Date()
        takeOpenedAt = Date()
        takeoverNotice?.isHidden = true
        takeoverNotice?.stringValue = ""
        // 不隐藏系统光标：人随时看得见自己的手；代理白点只是叠加指示。
        savedMouseLocation = NSEvent.mouseLocation
        // 记下进入前的前台 app，退出接管时把激活还给它；打开这一刻不抢焦点。
        savedFrontmost = NSWorkspace.shared.frontmostApplication
        panelActivated = false
        lastHumanEventAt = Date()
        lastSampleRGB = nil
        takePanel?.orderFrontRegardless()
        if let bg = takeBg { takePanel?.makeFirstResponder(bg) }
    }

    @objc func exitTakeover() {
        requestExitTakeover(reason: nil)
    }

    /// reason 非空时记一条 fail-open / 自动归还原因，便于回执与审计。
    private func requestExitTakeover(reason: String?) {
        let id = takeoverID
        takeoverID = nil
        if let reason { cuLog("[monitor] 接管自动退出：\(reason)") }
        exitTakeoverHooks(id)
        applyVisibility()
    }

    private func exitTakeoverHooks(_ id: String?) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.exitTakeoverHooks(id) }
            return
        }
        if let id { TaskRegistry.shared.setHumanTakeover(id: id, false) }
        // 把激活还给进入接管前的前台 app；本轮面板激活状态复位。
        savedFrontmost?.activate(options: [.activateAllWindows])
        savedFrontmost = nil
        panelActivated = false
        if NSApp.activationPolicy() != .accessory { NSApp.setActivationPolicy(.accessory) }
        takeoverPID = 0
        takeoverDisplayID = 0
        takeoverWindowBound = false
        takeoverWindowID = 0
        takeoverFlags = []
        takeoverPostFail = 0
        lastFailAt = nil
        cuaCtx = nil
        cuaTypeBuffer = ""
        cuaTypeTimer?.invalidate(); cuaTypeTimer = nil
        takeDot?.isHidden = true
        proxyCursor?.hide()
        takeoverNotice?.isHidden = true
        // 退出时把真光标还原进接管前记录的全局位置，避免“光标弄丢”。
        // NSEvent.mouseLocation 是左下原点，CGWarpMouseCursorPosition 是左上原点，需翻转 y。
        if savedMouseLocation != .zero {
            let sh = NSScreen.main?.frame.height ?? 1080
            CGWarpMouseCursorPosition(CGPoint(x: savedMouseLocation.x, y: sh - savedMouseLocation.y))
            savedMouseLocation = .zero
        }
    }

    private func openModal(id: String) {
        modalID = id
        refreshOnMain()
    }

    @objc func closeModal() {
        modalID = nil
        applyVisibility()
    }

    // MARK: 按钮动作

    @objc private func moreClicked(_ sender: NSButton) {
        guard let id = modalID else { return }
        openContextMenu(event: nil, id: id, at: sender.convert(NSPoint(x: sender.bounds.midX, y: sender.bounds.maxY), to: nil))
    }

    @objc private func pauseClicked(_ sender: NSButton) { if let id = modalID { togglePause(id: id) } }
    @objc private func stopClicked(_ sender: NSButton) { if let id = modalID { stopTask(id: id) } }
    @objc private func takeoverClicked(_ sender: NSButton) { /* 接管暂时禁用：E_DISABLED */ }

    @objc private func takePauseClicked(_ sender: NSButton) { if let id = takeoverID { togglePause(id: id) } }
    @objc private func takeStopClicked(_ sender: NSButton) { if let id = takeoverID { stopTask(id: id) } }

    // MARK: 右键菜单 / 应用选择

    private func openContextMenu(event: NSEvent?, id: String, at point: NSPoint? = nil) {
        guard let t = state(by: id) else { return }
        let menu = NSMenu()
        let pauseTitle = t.status == .paused ? "继续" : "暂停"

        let miOpen = NSMenuItem(title: "打开详情", action: #selector(menuOpen(_:)), keyEquivalent: "")
        miOpen.target = self; miOpen.representedObject = id
        let miTake = NSMenuItem(title: "接管这台  ⤢", action: #selector(menuTake(_:)), keyEquivalent: "")
        miTake.target = self; miTake.representedObject = id
        let miPause = NSMenuItem(title: pauseTitle, action: #selector(menuPause(_:)), keyEquivalent: "")
        miPause.target = self; miPause.representedObject = id
        let miSep = NSMenuItem.separator()
        let miStop = NSMenuItem(title: "停止并收回窗口", action: #selector(menuStop(_:)), keyEquivalent: "")
        miStop.target = self; miStop.representedObject = id
        miStop.attributedTitle = NSAttributedString(string: "停止并收回窗口",
            attributes: [.foregroundColor: NSColor(red: 1, green: 0.54, blue: 0.5, alpha: 1)])
        menu.addItem(miOpen); menu.addItem(miTake); menu.addItem(miPause)
        menu.addItem(miSep); menu.addItem(miStop)

        if let event {
            menu.popUp(positioning: nil, at: event.locationInWindow, in: nil)
        } else if let point {
            menu.popUp(positioning: nil, at: point, in: nil)
        } else if let modal = modalPanel {
            let pt = NSPoint(x: modal.frame.midX, y: modal.frame.midY)
            menu.popUp(positioning: nil, at: pt, in: nil)
        } else if let strip = stripPanel {
            let pt = NSPoint(x: strip.frame.midX, y: strip.frame.midY)
            menu.popUp(positioning: nil, at: pt, in: nil)
        }
    }

    @objc private func menuOpen(_ m: NSMenuItem) { if let id = m.representedObject as? String { openModal(id: id) } }
    @objc private func menuTake(_ m: NSMenuItem) { if let id = m.representedObject as? String { takeover(id: id) } }
    @objc private func menuPause(_ m: NSMenuItem) { if let id = m.representedObject as? String { togglePause(id: id) } }
    @objc private func menuStop(_ m: NSMenuItem) { if let id = m.representedObject as? String { stopTask(id: id) } }

    @objc private func addNewTask() {        let menu = NSMenu()
        for choice in appChoices {
            let mi = NSMenuItem(title: choice.name, action: #selector(pickApp(_:)), keyEquivalent: "")
            mi.target = self
            mi.representedObject = choice.key
            menu.addItem(mi)
        }
        if let strip = stripPanel {
            let pt = NSPoint(x: strip.frame.maxX - 120, y: strip.frame.minY + 10)
            menu.popUp(positioning: nil, at: pt, in: nil)
        }
    }

    @objc private func pickApp(_ m: NSMenuItem) {
        guard let key = m.representedObject as? String,
              let choice = appChoices.first(where: { $0.key == key }) else { return }
        pendingAppKey = key
        pendingAppName = choice.name
        showApprovalSheet(appName: choice.name)
    }

    // MARK: 审批弹层

    private func showApprovalSheet(appName: String) {
        sheetTitle?.stringValue = "允许 Laji 操作「\(appName)」？"
        sheetDesc?.stringValue = "只在那块虚拟屏里操作，不碰你的窗口。"
        applySheetPalette()
        layoutSheet()
        sheetPanel?.hideState = false
        sheetPanel?.orderFront(nil)
    }

    @objc private func sheetDeny() {
        if let key = pendingAppKey { FocusPolicy.shared.setApproval(.denied, forKey: key) }
        pendingAppKey = nil; pendingAppName = nil
        sheetPanel?.hideState = true
    }

    @objc private func sheetOnce() {
        pendingAppKey = nil; pendingAppName = nil
        sheetPanel?.hideState = true
    }

    @objc private func sheetAlways() {
        if let key = pendingAppKey { FocusPolicy.shared.setApproval(.always, forKey: key) }
        pendingAppKey = nil; pendingAppName = nil
        sheetPanel?.hideState = true
    }

    // MARK: 收起 / 展开

    var isExpanded: Bool { expanded }
    var currentTier: DockTier { tier }

    func setTier(_ t: DockTier) { tier = t; refresh() }

    func fold() { DispatchQueue.main.async { self.applyExpanded(false) } }
    func unfold() { DispatchQueue.main.async { self.applyExpanded(true) } }

    /// 空态下的显式打开（菜单入口）：放行一次空坞，有任务或用户收起后复位。
    func openIdle() { DispatchQueue.main.async { self.forceIdleShow = true; self.applyExpanded(true) } }

    private func applyExpanded(_ value: Bool) {
        expanded = value
        if !value { forceIdleShow = false }
        refreshOnMain()
    }

    @objc private func toggleCollapse() { applyExpanded(!expanded) }
    @objc private func miniTapped() { applyExpanded(true) }
    @objc private func scrimTapped() {
        guard !ignoreOpenGesture() else { return }
        if takeoverID != nil { exitTakeover(); return }
        closeModal()
    }

    // MARK: 快捷键

    private func installKeyMonitor() {
        // 本地监听只在本 app 为 key 时收到；Esc 统一由全局监听兜底处理，
        // 本地收到 Esc 直接吞掉，避免全局退接管后本地二次落到 stopCurrent 误停任务。
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return nil }
            if event.keyCode == 53 { return nil }
            guard !self.handleKey(event, fromGlobal: false) else { return nil }
            return event
        }
        // 全局监听兜底：接管面板拿不到 key window 时，Esc 照样能退，不依赖焦点。
        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return }
            // Esc 逃生口优先；接管态普通键由全局兜底转发到靶窗，不依赖本 app 前台 / 面板 key。
            if event.keyCode == 53 { _ = self.handleKey(event, fromGlobal: true) }
            else if self.takeoverID != nil { self.takeoverKey(event: event, down: true) }
        }
        // 全局点击兜底：后台态 scrim 窗口收不到首鼠；面板/弹框 frame 外的点击由这里接住退出，
        // 与 Esc 全局监听同一机制，不依赖本 app 前台或 scrim 命中测试。
        // 注意：NSEvent.mouseLocation 是全局左上原点，NSWindow.frame 是屏幕左下原点；
        // 必须把面板 frame 转到同一坐标再比，否则面板内的点击会被误判成「点外部」直接退接管。
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: .leftMouseDown) { [weak self] _ in
            guard let self, self.takeoverID != nil || self.modalID != nil else { return }
            let loc = NSEvent.mouseLocation
            if let f = self.panelFrameTopLeft(self.takePanel), f.contains(loc) { return }
            if let f = self.panelFrameTopLeft(self.modalPanel), f.contains(loc) { return }
            DispatchQueue.main.async { self.scrimTapped() }
        }
    }

    /// 把窗口 frame（屏幕左下原点）转成 NSEvent.mouseLocation 用的全局左上原点矩形。
    private func panelFrameTopLeft(_ panel: NSWindow?) -> NSRect? {
        guard let panel, let screen = panel.screen ?? NSScreen.main else { return nil }
        let f = panel.frame
        let top = screen.frame.maxY - f.maxY
        return NSRect(x: f.minX, y: top, width: f.width, height: f.height)
    }

    /// 全局 panic 热键 ⌃⌥⌘.：不依赖任何窗口焦点，无条件关所有浮层 + 暂停全部任务。
    private func installPanicHotKey() {
        let id = EventHotKeyID(signature: OSType(0x6C616A69), id: 1) // 'laji'
        let modifiers = UInt32(controlKey | optionKey | cmdKey)
        let proc: EventHandlerProcPtr = { _, _, userData in
            guard let userData else { return noErr }
            let dock = Unmanaged<MonitorDock>.fromOpaque(userData).takeUnretainedValue()
            dock.panic()
            return noErr
        }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard),
                                  eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetEventDispatcherTarget(), proc, 1, &spec,
                            Unmanaged.passUnretained(self).toOpaque(), &panicHandler)
        let rc = RegisterEventHotKey(UInt32(kVK_ANSI_Period), modifiers, id,
                                     GetEventDispatcherTarget(), 0, &panicHotKey)
        if rc != noErr { cuLog("[monitor] panic 热键注册失败 rc=\(rc)") }
    }

    /// 返回 true 表示本事件已被面板消费，本地监听应丢弃，不再继续派发。
    private func handleKey(_ event: NSEvent, fromGlobal: Bool) -> Bool {
        let code = event.keyCode
        if fromGlobal && code != 53 { return false }

        // Esc 逃生口不经过策略闸门、不依赖 key window：接管态一律先退接管。
        if code == 53 {
            if takeoverID != nil { exitTakeover(); return true }
            if !(sheetPanel?.hideState ?? true) { sheetPanel?.hideState = true; return true }
            if modalID != nil { closeModal(); return true }
            // 无任何浮层时 Esc 仅吞掉：语义是“交还控制”，绝不停掉任务。
            return true
        }

        // 接管态：按键由面板本地键监听接住，走面板自己的 postToPid 转发链路；
        // 消费原事件，避免原事件与转发事件各插一次造成重复字符。
        if takeoverID != nil {
            takeoverKey(event: event, down: true)
            return true
        }

        guard FocusPolicy.shared.canShowDock else { return false }
        let flags = event.modifierFlags
        let opt = flags.contains(.option)
        let chars = event.charactersIgnoringModifiers ?? ""
        // ⌥D 收起 / 展开
        if opt, chars.lowercased() == "d" { applyExpanded(!expanded); return true }
        // ⌥1..9 切任务
        if opt, let n = Int(chars), n >= 1, n <= 9 {
            let snap = snapshotCache
            if n - 1 < snap.count { selectTask(id: snap[n - 1].id); openModal(id: snap[n - 1].id) }
            return true
        }
        // 空格 暂停 / 继续
        if event.keyCode == 49 { stopOrPauseSpace(); return true }
        // ⌘. 停当前
        if flags.contains(.command), chars == "." { stopCurrent(); return true }
        return false
    }

    private func stopOrPauseSpace() {
        guard let id = currentTargetID() else { return }
        togglePause(id: id)
    }

    private func currentTargetID() -> String? {
        selectedID ?? takeoverID ?? recentActionID ?? snapshotCache.first?.id
    }

    private func stopCurrent() {
        guard let id = currentTargetID() else { return }
        stopTask(id: id)
    }

    /// 全局 panic：命令行 / 热键无条件触发——关所有浮层、归还光标、全部任务暂停。
    /// UI 卡死时不依赖任何窗口焦点状态。
    func panic() {
        DispatchQueue.main.async {
            self.exitTakeoverHooks(self.takeoverID)
            self.takeoverID = nil
            self.modalID = nil
            self.sheetPanel?.hideState = true
            for st in TaskRegistry.shared.snapshot() {
                try? TaskRegistry.shared.pause(st.id)
            }
            self.stripPanel?.orderOut(nil)
            self.miniPanel?.orderOut(nil)
            self.scrimPanel?.orderOut(nil)
            self.modalPanel?.orderOut(nil)
            self.takePanel?.orderOut(nil)
            self.sheetPanel?.orderOut(nil)
            self.refreshOnMain()
        }
    }

    // MARK: 状态快照

    func statusSnapshot() -> [String: Any] {
        let snap = TaskRegistry.shared.snapshot()
        var frame: [Int] = [0, 0, 0, 0]
        var takeFrame: [Int] = [0, 0, 0, 0]
        var imageFrame: [Int] = [0, 0, 0, 0]
        DispatchQueue.main.sync {
            if let f = stripPanel?.frame {
                frame = [Int(f.origin.x), Int(f.origin.y), Int(f.width), Int(f.height)]
            }
            if let f = takePanel?.frame {
                takeFrame = [Int(f.origin.x), Int(f.origin.y), Int(f.width), Int(f.height)]
            }
            if let f = takeImage?.frame {
                imageFrame = [Int(f.origin.x), Int(f.origin.y), Int(f.width), Int(f.height)]
            }
        }
        return [
            "expanded": expanded,
            "folded": !expanded,
            "tier": tier.rawValue,
            "cellSize": [Int(tier.cellSize.width), Int(tier.cellSize.height)],
            "frame": frame,
            "takeFrame": takeFrame,
            "imageFrame": imageFrame,
            "cellCount": cells.count,
            "modal": modalID ?? NSNull(),
            "takeover": takeoverID ?? NSNull(),
            "stripVisible": stripPanel?.isVisible ?? false,
            "miniVisible": miniPanel?.isVisible ?? false,
            "modalVisible": modalPanel?.isVisible ?? false,
            "takeVisible": takePanel?.isVisible ?? false,
            "cursor_visible": cu_cursor_is_visible() == 1,
            "running": snap.filter { $0.status == .running }.count,
            "paused": snap.filter { $0.status == .paused }.count,
            "failed": snap.filter { $0.status == .failed }.count,
        ]
    }

    /// 端到端 / 分段计时采样汇总；reset=true 取完即清，便于下一轮复测。
    func perfReport(reset: Bool) -> [String: Any] {
        func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
        func stats(_ v: [Double]) -> [String: Any] {
            guard !v.isEmpty else { return ["n": 0] as [String: Any] }
            let s = v.sorted(); let n = s.count
            let p50 = s[Int(Double(n - 1) * 0.5)]
            let mean = v.reduce(0, +) / Double(n)
            return ["n": n, "p50": round1(p50), "mean": round1(mean),
                    "min": round1(s[0]), "max": round1(s[n - 1])]
        }
        let out: [String: Any] = [
            "e2e_frame": stats(frameSamplesMs),
            "window_grab": stats(grabMsSamples),
            "ctx_cache": ["hits": ctxCacheHits, "misses": ctxCacheMisses],
            "frame_seq": frameSeq,
        ]
        if reset {
            frameSamplesMs.removeAll(); grabMsSamples.removeAll()
            ctxCacheHits = 0; ctxCacheMisses = 0
        }
        return out
    }

    /// 临时基准钩子：在接管面板内定位靶按钮，走真实面板转发器（记 T0/T1），不发真实 HID。
    func benchClick() -> [String: Any] {
        guard let ctx = cuaRefreshContext() else { return ["ok": false, "why": "no ctx"] }
        var target: [String: Any]?
        for e in ctx.elements {
            if (e["role"] as? String) == "AXButton",
               (e["title"] as? String) == "点我" || (e["label"] as? String) == "点我" {
                target = e; break
            }
        }
        guard let t = target, let f = t["frame"] as? [String: Any],
              let fx = f["x"] as? CGFloat, let fy = f["y"] as? CGFloat,
              let fw = f["w"] as? CGFloat, let fh = f["h"] as? CGFloat else {
            return ["ok": false, "why": "no button frame",
                    "idents": ctx.elements.compactMap { $0["title"] as? String }]
        }
        // cua 返回的 frame 已是全局屏坐标，直接取中心，不再叠加窗口 origin。
        let global = CGPoint(x: fx + fw / 2, y: fy + fh / 2)
        var result: [String: Any] = ["ok": false]
        DispatchQueue.main.sync {
            guard let pp = panelPoint(forGlobal: global) else {
                result = ["ok": false, "why": "no panel pt", "global": [global.x, global.y]]; return
            }
            takeoverMouse(type: .leftMouseDown, button: .left, at: pp)
            takeoverMouse(type: .leftMouseUp, button: .left, at: pp)
            result = ["ok": true, "global": [global.x, global.y], "panel": [pp.x, pp.y]]
        }
        return result
    }

    func focusTask(id: String) {
        selectedID = id
        applyExpanded(true)
    }

    /// 测试 / 脚本钩子：接管暂时禁用，直接返回不建面板。
    func setTakeover(id: String) {
        // E_DISABLED：不进入接管、不置 human_takeover。
        _ = id
    }

    /// 脚本 / 自测钩子：打开某任务的 KVM 操作面板（即进入人接管态）。
    func openModalFor(id: String) {
        DispatchQueue.main.async { self.selectTask(id: id); self.takeover(id: id) }
    }

    /// 脚本 / 自测钩子：在坞附近弹出某任务的右键菜单。
    func presentContextMenuFor(id: String) {
        DispatchQueue.main.async {
            self.selectTask(id: id)
            self.openContextMenu(event: nil, id: id)
        }
    }

    /// 脚本 / 自测钩子：弹出审批层。
    func presentApproval(appName: String) {
        DispatchQueue.main.async { self.showApprovalSheet(appName: appName) }
    }

    /// 供 ScrimView 命中测试：面板全局 frame。
    fileprivate var takePanelFrame: NSRect? { takePanel?.frame }
    fileprivate var modalPanelFrame: NSRect? { modalPanel?.frame }

    func releaseTakeover() {
        DispatchQueue.main.async {
            let id = self.takeoverID
            self.takeoverID = nil
            self.exitTakeoverHooks(id)
            self.refreshOnMain()
        }
    }
}

extension MonitorDock: TakeoverEventSink {
}

// ---------------------------------------------------------------------------
// 菜单栏：任务列表 + 打开坞。
// ---------------------------------------------------------------------------

final class MonitorMenu: NSObject {
    static let shared = MonitorMenu()
    private(set) static var installed = false

    private var statusItem: NSStatusItem?
    private var snapshotCache: [TaskState] = []
    private var refreshTimer: Timer?

    func install() {
        Self.installed = true
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let sym = NSImage(systemSymbolName: "square.grid.2x2",
                             accessibilityDescription: "监视器坞") {
            sym.size = NSSize(width: 16, height: 16)
            sym.isTemplate = true
            item.button?.image = sym
        }
        item.button?.toolTip = "Laji 监视器"
        statusItem = item
        rebuild()

        refreshTimer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            DispatchQueue.main.async { self?.rebuild() }
        }
        if let refreshTimer {
            Thread.detachNewThread {
                RunLoop.current.add(refreshTimer, forMode: .common)
                RunLoop.current.run()
            }
        }
    }

    private func rebuild() {
        guard let item = statusItem else { return }
        let show = FocusPolicy.shared.canShowPanel
        item.isVisible = show
        guard show else { return }

        snapshotCache = TaskRegistry.shared.snapshot()
        let menu = NSMenu()
        let openItem = NSMenuItem(title: "打开监视器坞", action: #selector(openDock), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)
        let pauseItem = NSMenuItem(title: "人操作时暂停", action: #selector(togglePauseOnHuman), keyEquivalent: "")
        pauseItem.target = self
        pauseItem.state = FocusPolicy.shared.pauseOnHuman ? .on : .off
        menu.addItem(pauseItem)
        menu.addItem(.separator())

        if snapshotCache.isEmpty {
            let empty = NSMenuItem(title: "（暂无任务）", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            menu.addItem(empty)
        } else {
            for (i, state) in snapshotCache.enumerated() {
                let title = "\(state.code) · \(state.appName) · \(state.status.shortText)"
                let mi = NSMenuItem(title: title, action: #selector(openTask(_:)), keyEquivalent: "")
                mi.target = self
                mi.tag = i
                menu.addItem(mi)
            }
        }
        item.menu = menu
    }

    @objc private func openDock() { MonitorDock.shared.openIdle() }

    @objc private func togglePauseOnHuman() {
        FocusPolicy.shared.setPauseOnHuman(!FocusPolicy.shared.pauseOnHuman)
        rebuild()
    }

    @objc private func openTask(_ sender: NSMenuItem) {
        guard sender.tag >= 0, sender.tag < snapshotCache.count else { return }
        MonitorDock.shared.focusTask(id: snapshotCache[sender.tag].id)
    }
}

extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}

// ---------------------------------------------------------------------------
// CPU 自测驱动：假数据源驱动 N 个格子跑固定时长，采样本进程 %cpu。
// ---------------------------------------------------------------------------

enum DockLoadTest {
    static func fakeImage(cell: Int, tick: Int) -> CGImage? {
        let w: CGFloat = 200
        let h: CGFloat = 125
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(data: nil, width: Int(w), height: Int(h), bitsPerComponent: 8,
                                  bytesPerRow: 0, space: cs,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let hue = CGFloat(cell) / 4.0
        ctx.setFillColor(NSColor(calibratedHue: hue, saturation: 0.5, brightness: 0.7, alpha: 1).cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        let stripeX = CGFloat((tick * 7) % Int(w))
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fill(CGRect(x: stripeX, y: 0, width: 18, height: h))
        return ctx.makeImage()
    }

    static func fakeState(index: Int) -> TaskState {
        TaskState(
            id: String(format: "test%04x", index),
            label: "task-\(index + 1)",
            appName: "FakeApp \(index + 1)",
            pid: 0,
            status: .running,
            actionCount: index * 10,
            startedAt: Date(),
            displayID: 0,
            displayBounds: .zero,
            fifoPath: "",
            logPath: "",
            cursorInsideDisplay: false,
            planStep: nil, planTotal: nil,
            code: String(format: "dev-%02d", index + 1),
            colorHex: "#ff9f0a")
    }

    static func run(seconds: TimeInterval = 30, cells: Int = 4) -> [String: Any] {
        let states = (0..<cells).map { fakeState(index: $0) }
        var tickBox = [0]
        let views = states.enumerated().map { idx, state in
            ThumbCell(state: state) { _ in fakeImage(cell: idx, tick: tickBox[0]) }
        }
        var samples: [Double] = []
        let start = Date()
        let ownPid = ProcessInfo.processInfo.processIdentifier

        while Date().timeIntervalSince(start) < seconds {
            tickBox[0] += 1
            for view in views { _ = view }
            if Int(Date().timeIntervalSince(start)) % 10 == 0 {
                if let cpu = sampleCpu(pid: ownPid) { samples.append(cpu) }
            }
            Thread.sleep(forTimeInterval: 1.0 / 5)
        }
        let avg = samples.isEmpty ? 0 : samples.reduce(0, +) / Double(samples.count)
        return [
            "cells": cells,
            "seconds": Int(seconds),
            "samples": samples,
            "avg_cpu_percent": round(avg * 10) / 10,
            "target": "<15%",
            "within_target": avg < 15,
        ]
    }

    private static func sampleCpu(pid: pid_t) -> Double? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-o", "%cpu=", "-p", "\(pid)"]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            guard let s = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let v = Double(s) else { return nil }
            return v
        } catch {
            return nil
        }
    }
}

// ---------------------------------------------------------------------------
// monitor op
// ---------------------------------------------------------------------------

func opMonitor(_ args: [String: Any]) throws -> Any {
    let action = (args["action"] as? String ?? "status").lowercased()
    switch action {
    case "fold":
        MonitorDock.shared.fold()
        return ["folded": true]
    case "unfold":
        MonitorDock.shared.openIdle()
        return ["folded": false]
    case "status":
        return MonitorDock.shared.statusSnapshot()
    case "bench":
        let reset = (args["reset"] as? Bool) ?? true
        return MonitorDock.shared.perfReport(reset: reset)
    case "benchclick":
        return MonitorDock.shared.benchClick()
    case "type":
        guard let text = args["text"] as? String else { throw DriverError("type 要给 text。") }
        MonitorDock.shared.synthesizeType(text)
        return ["typed": text]
    case "takeover":
        // 接管暂时禁用：不建全屏面板、不回灌事件，避免把人锁在壳里。
        throw DriverError("接管已暂时禁用（E_DISABLED）。", code: "E_DISABLED")
    case "release":
        MonitorDock.shared.releaseTakeover()
        return ["takeover": nil]
    case "close":
        MonitorDock.shared.closeModal()
        MonitorDock.shared.releaseTakeover()
        return ["modal": nil, "takeover": nil]
    case "open":
        guard let id = args["id"] as? String else { throw DriverError("open 要给 id。") }
        MonitorDock.shared.openModalFor(id: id)
        return ["modal": id]
    case "menu":
        guard let id = args["id"] as? String else { throw DriverError("menu 要给 id。") }
        MonitorDock.shared.presentContextMenuFor(id: id)
        return ["menu": id]
    case "approval":
        let name = args["app"] as? String ?? "Chrome"
        MonitorDock.shared.presentApproval(appName: name)
        return ["approval": name]
    case "tier":
        guard let name = args["name"] as? String,
              let t = DockTier(rawValue: name.lowercased()) else {
            throw DriverError("tier 要给 name=s/m/l/xl。")
        }
        MonitorDock.shared.setTier(t)
        return ["tier": t.rawValue,
                "cellSize": [Int(t.cellSize.width), Int(t.cellSize.height)]]
    default:
        throw DriverError("不认识 monitor action \(action)。可用：fold / unfold / status / takeover / release / tier")
    }
}
