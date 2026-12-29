import AppKit
import QuartzCore

// ---------------------------------------------------------------------------
// laji-cu 离子玻璃悬浮徽标配置与持久化（基于主线原型 laji-desktop-dock.html）
// ---------------------------------------------------------------------------

enum OverlayStyle: String, CaseIterable {
    case orb = "orb"
    case bar = "bar"

    var label: String {
        switch self {
        case .orb: return "离子徽标（新版）"
        case .bar: return "控制条（经典）"
        }
    }
}

enum OrbMaterial: String, CaseIterable {
    case ion = "ion"
    case deep = "deep"
    case aurora = "aurora"

    var label: String {
        switch self {
        case .ion: return "离子"
        case .deep: return "夜蓝"
        case .aurora: return "极光"
        }
    }

    var iriColors: [CGColor] {
        switch self {
        case .ion:
            return [
                hex(0x38c6ff), hex(0x9b7bff), hex(0xff7cb6),
                hex(0xffcf72), hex(0x4ee3d4), hex(0x7f6bff), hex(0x38c6ff),
            ]
        case .deep:
            return [
                hex(0x2f6bd8), hex(0x6a7cf0), hex(0xa48cff),
                hex(0x5f8ee8), hex(0x38b6e0), hex(0x2f6bd8),
            ]
        case .aurora:
            return [
                hex(0x2fe0c0), hex(0x5ec8ff), hex(0xa98bff),
                hex(0xff9ecb), hex(0x2fe0c0),
            ]
        }
    }

    var iri2Colors: [CGColor] {
        switch self {
        case .ion:
            return [
                hex(0x5ee0ff), hex(0xa98bff), hex(0xff8ec8),
                hex(0xffe0a0), hex(0x63f0dd), hex(0x8f7bff), hex(0x5ee0ff),
            ]
        case .deep:
            return [
                hex(0x4d8cf0), hex(0x8f9dff), hex(0x5fc0e8),
                hex(0x7f8cff), hex(0x4d8cf0),
            ]
        case .aurora:
            return [
                hex(0x8effe0), hex(0x57d8ff), hex(0xc8a6ff),
                hex(0xffbfe4), hex(0x8effe0),
            ]
        }
    }

    var fringe1Colors: [CGColor] {
        switch self {
        case .ion:
            return [hex(0x3fd8ff), hex(0x8f7bff), hex(0xff7cc0), hex(0xffd489), hex(0x4ee3d4), hex(0x3fd8ff)]
        case .deep:
            return [hex(0x59b8ff), hex(0x8f9dff), hex(0xb79cff), hex(0x59b8ff)]
        case .aurora:
            return [hex(0x63f0dd), hex(0x5ec8ff), hex(0xa98bff), hex(0x63f0dd)]
        }
    }

    var fringe2Colors: [CGColor] {
        [hex(0xff7cc0), hex(0xffd489), hex(0x3fd8ff), hex(0x8f7bff), hex(0xff7cc0)]
    }

    var iri2Opacity: Float {
        switch self {
        case .ion: return 0.52
        case .deep: return 0.40
        case .aurora: return 0.48
        }
    }

    var iriBlurRatio: CGFloat {
        switch self {
        case .ion: return 0.045
        case .deep: return 0.050
        case .aurora: return 0.085
        }
    }
}

enum OrbCorner: String, CaseIterable {
    case tl = "tl"
    case tr = "tr"
    case bl = "bl"
    case br = "br"

    var label: String {
        switch self {
        case .tl: return "左上"
        case .tr: return "右上"
        case .bl: return "左下"
        case .br: return "右下"
        }
    }

    var isLeft: Bool { self == .tl || self == .bl }
    var isTop: Bool { self == .tl || self == .tr }
}

private func hex(_ rgb: UInt32, alpha: CGFloat = 1.0) -> CGColor {
    NSColor(
        srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255.0,
        green: CGFloat((rgb >> 8) & 0xFF) / 255.0,
        blue: CGFloat(rgb & 0xFF) / 255.0,
        alpha: alpha
    ).cgColor
}

final class OrbSettings {
    static let shared = OrbSettings()
    static let changedNotification = Notification.Name("laji.cu.orbSettingsChanged")
    static let cornerRequestedNotification = Notification.Name("laji.cu.orbCornerRequested")
    static let minSize: CGFloat = 48
    static let maxSize: CGFloat = 152
    static let defaultSize: CGFloat = 48

    private let defaults = UserDefaults.standard
    private let kStyle = "laji.cu.dock.style"
    private let kMaterial = "laji.cu.dock.material"
    private let kSize = "laji.cu.dock.size.v2"
    private let kOpacity = "laji.cu.dock.opacity"
    private let kCorner = "laji.cu.dock.corner"
    private let kHoverExpand = "laji.cu.dock.hoverExpand"
    private let kClickToggle = "laji.cu.dock.clickToggle.v2"
    private let kAlwaysOnTop = "laji.cu.dock.alwaysOnTop"

    var style: OverlayStyle {
        get { OverlayStyle(rawValue: defaults.string(forKey: kStyle) ?? "") ?? .orb }
        set { defaults.set(newValue.rawValue, forKey: kStyle); notify() }
    }
    var material: OrbMaterial {
        get { OrbMaterial(rawValue: defaults.string(forKey: kMaterial) ?? "") ?? .ion }
        set { defaults.set(newValue.rawValue, forKey: kMaterial); notify() }
    }
    var size: CGFloat {
        get {
            let v = CGFloat(defaults.double(forKey: kSize))
            if v <= 0 { return Self.defaultSize }
            return min(Self.maxSize, max(Self.minSize, v))
        }
        set { defaults.set(Double(min(Self.maxSize, max(Self.minSize, newValue))), forKey: kSize); notify() }
    }
    var opacity: Double {
        get {
            if defaults.object(forKey: kOpacity) == nil { return 1.0 }
            return min(1.0, max(0.7, defaults.double(forKey: kOpacity)))
        }
        set { defaults.set(min(1.0, max(0.7, newValue)), forKey: kOpacity); notify() }
    }
    var corner: OrbCorner {
        get { OrbCorner(rawValue: defaults.string(forKey: kCorner) ?? "") ?? .tr }
        set { defaults.set(newValue.rawValue, forKey: kCorner); notify() }
    }
    var hoverExpand: Bool {
        get { defaults.object(forKey: kHoverExpand) == nil ? true : defaults.bool(forKey: kHoverExpand) }
        set { defaults.set(newValue, forKey: kHoverExpand); notify() }
    }
    var clickToggle: Bool {
        get { defaults.object(forKey: kClickToggle) == nil ? false : defaults.bool(forKey: kClickToggle) }
        set { defaults.set(newValue, forKey: kClickToggle); notify() }
    }
    var alwaysOnTop: Bool {
        get { defaults.object(forKey: kAlwaysOnTop) == nil ? true : defaults.bool(forKey: kAlwaysOnTop) }
        set { defaults.set(newValue, forKey: kAlwaysOnTop); notify() }
    }

    func requestCorner(_ c: OrbCorner) {
        corner = c
        NotificationCenter.default.post(name: Self.cornerRequestedNotification, object: c.rawValue)
    }

    func resetDefaults() {
        defaults.set(OverlayStyle.orb.rawValue, forKey: kStyle)
        defaults.set(OrbMaterial.ion.rawValue, forKey: kMaterial)
        defaults.set(Double(Self.defaultSize), forKey: kSize)
        defaults.set(1.0, forKey: kOpacity)
        defaults.set(OrbCorner.tr.rawValue, forKey: kCorner)
        defaults.set(true, forKey: kHoverExpand)
        defaults.set(false, forKey: kClickToggle)
        defaults.set(true, forKey: kAlwaysOnTop)
        NotificationCenter.default.post(name: Self.cornerRequestedNotification, object: OrbCorner.tr.rawValue)
        notify()
    }

    private func notify() {
        NotificationCenter.default.post(name: Self.changedNotification, object: nil)
    }
}

// ---------------------------------------------------------------------------
// 精确 SVG Path 解析（复用主线原型 viewBox 104 126 306 272）
// ---------------------------------------------------------------------------

private func parseSVGPath(_ d: String) -> CGPath {
    let path = CGMutablePath()
    var tokens: [String] = []
    var current = ""
    let chars = Array(d)
    var i = 0
    while i < chars.count {
        let ch = chars[i]
        if ch.isLetter && ch != "e" && ch != "E" {
            if !current.isEmpty { tokens.append(current); current = "" }
            tokens.append(String(ch))
            i += 1
        } else if ch == "," || ch == " " || ch == "\n" || ch == "\t" {
            if !current.isEmpty { tokens.append(current); current = "" }
            i += 1
        } else if ch == "-" && !current.isEmpty && !current.hasSuffix("e") && !current.hasSuffix("E") {
            tokens.append(current)
            current = "-"
            i += 1
        } else if ch == "." && current.contains(".") {
            tokens.append(current)
            current = "."
            i += 1
        } else {
            current.append(ch)
            i += 1
        }
    }
    if !current.isEmpty { tokens.append(current) }

    var idx = 0
    var cmd: String = ""
    var cur = CGPoint.zero
    var start = CGPoint.zero
    func nextNum() -> CGFloat {
        guard idx < tokens.count else { return 0 }
        let v = CGFloat(Double(tokens[idx]) ?? 0)
        idx += 1
        return v
    }
    func isNumber(_ s: String) -> Bool {
        guard let first = s.first else { return false }
        return first.isNumber || first == "-" || first == "."
    }

    while idx < tokens.count {
        if !isNumber(tokens[idx]) {
            cmd = tokens[idx]
            idx += 1
        }
        switch cmd {
        case "M":
            let p = CGPoint(x: nextNum(), y: nextNum())
            path.move(to: p); cur = p; start = p; cmd = "L"
        case "m":
            let p = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            path.move(to: p); cur = p; start = p; cmd = "l"
        case "L":
            let p = CGPoint(x: nextNum(), y: nextNum())
            path.addLine(to: p); cur = p
        case "l":
            let p = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            path.addLine(to: p); cur = p
        case "C":
            let c1 = CGPoint(x: nextNum(), y: nextNum())
            let c2 = CGPoint(x: nextNum(), y: nextNum())
            let p = CGPoint(x: nextNum(), y: nextNum())
            path.addCurve(to: p, control1: c1, control2: c2); cur = p
        case "c":
            let c1 = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            let c2 = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            let p = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            path.addCurve(to: p, control1: c1, control2: c2); cur = p
        case "Q":
            let c = CGPoint(x: nextNum(), y: nextNum())
            let p = CGPoint(x: nextNum(), y: nextNum())
            path.addQuadCurve(to: p, control: c); cur = p
        case "q":
            let c = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            let p = CGPoint(x: cur.x + nextNum(), y: cur.y + nextNum())
            path.addQuadCurve(to: p, control: c); cur = p
        case "Z", "z":
            path.closeSubpath(); cur = start
        default:
            idx += 1
        }
    }
    return path
}

private enum LajiLogoPaths {
    static let viewBox = CGRect(x: 104, y: 126, width: 306, height: 272)
    static let all: [CGPath] = [
        parseSVGPath("M357.8,192.43C376.82,207.48,387.79,230.2,391,254c2.01,28.84-2.61,57.86-21.86,80.6c-.7,.79-1.41,1.58-2.14,2.4c-.74,.83-1.48,1.67-2.24,2.52C352.53,352.54,335.05,362.59,317,364c-4.52,.03-9.04-.08-13.56-.19c-9.19-.19-15.74-.02-23.79,4.66c-13.88,8.01-33.88,7.03-48.99,3.57C218.29,368.53,206,363.48,197,354c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c29.61,.62,55.76-5.44,78.03-26.05c10.44-10.17,17.58-22.14,22-36c.25-.77,.49-1.54,.75-2.34c3.9-15.33,2.15-32.43-5.69-46.1c-4.74-7.31-10.08-12.42-17.06-17.56c.16-.33,.16-.33,1-2c6.43,.47,11.28,2.05,17,5c.78,.39,1.56,.78,2.37,1.18c15.36,8.32,25.5,22.76,30.89,39.13c5.69,20.62,2.38,40.08-5.26,59.69c10.49-4.39,17.09-11.6,21.79-21.91c7.28-18.52,6.94-39.76-.79-58.09c-7.67-16.58-19.29-27.97-36.22-35c-19.45-6.97-39.57-5.43-58.15,3.19c-5.67,2.97-10.08,6.53-14.54,11.09C234,227,234,227,230,227c4.28-16.85,18.39-31.28,33-40c30.83-17.47,66.34-16.28,94.8,5.43Z"),
        parseSVGPath("M255,345c-11.84,9.58-28.34,11.36-43,12c-.33,1.65-.66,3.3-1,5c-6.1-1.25-9.55-3.7-14-8c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c12.75,.27,24.63,.28,37.03-3.05c1.06-.27,2.12-.55,3.21-.83c3.32-.89,6.62-1.81,9.9-2.82C252,344,252,344,255,345Z"),
        parseSVGPath("M143.38,160.63c.93-.03,1.86-.05,2.82-.08c5.72-.02,9.48,.32,13.8,4.45c2.56,4.99,3.37,8.6,3.32,14.29c0,.35,0,.35,0,2.1c-.01,2.27-.03,4.54-.06,6.81c-.01,1.59-.02,3.19-.02,4.78c-.02,4.2-.05,8.39-.09,12.58c-.06,6.69-.1,13.38-.13,20.07c-.01,2.32-.03,4.63-.06,6.95c-.13,17.07-.2,33.56,11.69,47.11c17.06,16.75,40.46,23.7,63.97,23.61c14.23-.33,26.96-4.28,38.25-12.91C279,289,279,289,282,289c-1.75,10.2-12.26,18.99-20,25c-21.81,15.31-47.93,21.06-74.23,16.81c-21.61-4.66-41.39-14.83-53.77-33.68c-6.96-11.17-10.13-22.9-10.19-35.97c-.01-.98-.02-1.97-.03-2.98c-.02-3.26-.04-6.51-.05-9.77c-.01-1.11-.01-2.23-.02-3.37c-.03-5.89-.05-11.78-.06-17.67c-.01-4.87-.04-9.74-.08-14.61c-.05-5.89-.08-11.78-.08-17.66c-.01-2.24-.03-4.49-.05-6.73c-.03-3.13-.03-6.27-.02-9.4c-.02-.93-.04-1.85-.05-2.81c.04-4.35,.24-7.25,3.04-10.7c5.38-5.11,9.83-4.83,16.97-4.83Z"),
        parseSVGPath("M279,221c6.43,.47,11.28,2.05,17,5c.78,.39,1.56,.78,2.37,1.18c15.36,8.32,25.5,22.76,30.89,39.13c6.05,21.95,2.79,45.53-8.27,65.4c-4.7,8.05-10.37,14.75-16.99,21.29c-.33,.33-.33,.33-1.98,2.02c-15.07,14.29-35.2,19.69-55.46,19.23c-17.54-.74-37.24-7.28-49.56-20.25c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c29.61,.62,55.76-5.44,78.03-26.05c10.44-10.17,17.58-22.14,22-36c.25-.77,.49-1.54,.75-2.34c3.9-15.33,2.15-32.43-5.69-46.1c-4.74-7.31-10.08-12.42-17.06-17.56c.33-.66,.66-1.32,1-2Z"),
        parseSVGPath("M304,151c-.33,1.32-.66,2.64-1,4c-1.31,.15-2.61,.29-3.96,.45c-22.08,2.68-40.88,8.93-58.04,23.55c-.4,.32-.4,.32-2.42,1.95c-16.81,14.12-26.5,34.48-28.8,56.15c-1.49,19.45,5.03,35.21,17.46,49.88c.29,.33,.29,.33,1.76,2.02c-.33,.66-.66,1.32-1,2c-15.86-3.37-29.04-15.22-37.94-28.44c-10.9-18.4-13.23-38.84-9.06-59.56c4.25-16.46,11.98-29.12,24-41c.8-.81,1.61-1.63,2.43-2.46c25.73-24.72,66.64-27.33,96.57-8.54Z"),
        parseSVGPath("M255,345c-2.62,2.15-4.64,3.4-8,4c0,.66,0,1.32,0,2c.54-.35,1.07-.7,1.63-1.06c3.1-1.23,5.16-.67,8.37,.06c.12,.64,.25,1.28,.38,1.94c.2,.68,.41,1.36,.62,2.06c.66,.33,1.32,.66,2,1c0,2.64,0,5.28,0,8c.99,.33,1.98,.66,3,1c-2,3-2,3-5,4c0,.99,0,1.98,0,3c.66,.33,1.32,.66,2,1c0,.66,0,1.32,0,2c-21.47,.66-41.42-2.75-59-16c-1.36-1.31-2.7-2.63-4-4c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c12.75,.27,24.63,.28,37.03-3.05c1.06-.27,2.12-.55,3.21-.83c3.32-.89,6.62-1.81,9.9-2.82C252,344,252,344,255,345Z"),
        parseSVGPath("M290.88,152.94c1.15,.01,2.3,.02,3.49,.02c.87,.02,1.73,.03,2.63,.04c-1.9,2.57-3.05,3.01-6.23,3.74c-.65,.09-.65,.09-3.96,.57c-13.66,2.29-25.09,7.39-36.7,14.83c-2.57,1.54-4.24,2.35-7.11,2.86c-.66,.33-1.32,.66-2,1c-.66-.66-1.32-1.32-2-2c.72-.39,1.44-.78,2.19-1.19C244,171,244,171,246.21,168.64c3.21-3.04,6.34-4.8,10.29-6.7c.7-.35,1.4-.69,2.12-1.04c10.31-4.93,20.78-8.08,32.26-7.96Z"),
        parseSVGPath("M280,323c.99,0,1.98,0,3,0c-3.46,7.7-10.58,12.63-17.25,17.44c-.6,.43-1.2,.87-1.83,1.32c-5.61,3.95-5.61,3.95-8.92,4.24c-.99-.33-1.98-.66-3-1c-2.19,.44-2.19,.44-4,1c3.03-3.25,6.61-5.06,10.5-7.12c8.02-4.37,15.01-9.39,21.5-15.88Z"),
        // 中央 Computer Use 小鼠标光标
        parseSVGPath("M232 230 L279 255 C282.5 256.8 282 262 278 263 L258.5 268 L250 287 C248.3 290.8 242.8 290.5 241.5 286.5 L227.5 236.5 C226.3 232.3 228.3 228.2 232 230 Z"),
    ]

    static func makeMaskLayer(for size: CGSize) -> CALayer {
        let mask = CALayer()
        mask.frame = CGRect(origin: .zero, size: size)
        let sx = size.width / viewBox.width
        let sy = size.height / viewBox.height
        let scale = min(sx, sy)
        let dx = (size.width - viewBox.width * scale) / 2 - viewBox.minX * scale
        let dy = (size.height - viewBox.height * scale) / 2 - viewBox.minY * scale
        var t = CGAffineTransform(translationX: dx, y: dy).scaledBy(x: scale, y: scale)
        for p in all {
            let s = CAShapeLayer()
            s.path = p.copy(using: &t)
            s.fillColor = NSColor.white.cgColor
            mask.addSublayer(s)
        }
        return mask
    }
}

// ---------------------------------------------------------------------------
// 悬浮操作圆钮（38×38 深紫毛玻璃圆钮）
// ---------------------------------------------------------------------------

private final class DockCircleButton: NSButton {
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

    func configure(symbol: String, tip: String) {
        isBordered = false
        title = ""
        toolTip = tip
        setAccessibilityLabel(tip)
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: tip)?
            .withSymbolConfiguration(.init(pointSize: 14, weight: .medium))
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let rect = bounds.insetBy(dx: 0.75, dy: 0.75)
        let path = NSBezierPath(ovalIn: rect)
        let top = hovered ? NSColor(srgbRed: 0.408, green: 0.329, blue: 0.643, alpha: 0.96)
                          : NSColor(srgbRed: 0.267, green: 0.212, blue: 0.431, alpha: 0.94)
        let bot = hovered ? NSColor(srgbRed: 0.133, green: 0.094, blue: 0.243, alpha: 0.97)
                          : NSColor(srgbRed: 0.086, green: 0.059, blue: 0.157, alpha: 0.96)
        NSGradient(starting: top, ending: bot)?.draw(in: path, angle: -90)
        NSColor.white.withAlphaComponent(hovered ? 0.78 : 0.56).setStroke()
        path.lineWidth = 1.0
        path.stroke()

        if let image {
            let sz = image.size
            let dst = NSRect(x: round(bounds.midX - sz.width / 2), y: round(bounds.midY - sz.height / 2),
                             width: sz.width, height: sz.height)
            NSGraphicsContext.current?.cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
            image.draw(in: dst, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            NSColor.white.setFill()
            dst.fill(using: .sourceAtop)
            NSGraphicsContext.current?.cgContext.endTransparencyLayer()
        }
    }
}

// ---------------------------------------------------------------------------
// 主线成品悬浮视图：裸标离子玻璃材质 + 悬停竖排 4 圆钮 + 状态胶囊 + 进度细线
// ---------------------------------------------------------------------------

final class OrbView: NSView {
    static let opsColumnWidth: CGFloat = 58
    static let topPillHeight: CGFloat = 38
    static let bottomPad: CGFloat = 22
    static let sideOuterPad: CGFloat = 24

    // 徽标本身 7 层离子玻璃
    private let markHost = CALayer()
    private let depthHost = CALayer()
    private let fringe1Host = CALayer()
    private let fringe1Grad = CAGradientLayer()
    private let fringe2Host = CALayer()
    private let fringe2Grad = CAGradientLayer()
    private let iri1Host = CALayer()
    private let iri1Grad = CAGradientLayer()
    private let iri2Host = CALayer()
    private let iri2Grad = CAGradientLayer()
    private let bodyHost = CALayer()
    private let bodyFill = CAGradientLayer()
    private let glossHost = CALayer()
    private let glossGrad = CAGradientLayer()

    // 状态胶囊（标上方）
    private let pill = NSView()
    private let pillDot = CALayer()
    private let pillLabel = NSTextField(labelWithString: "待机 · 已就位")

    // 2px 进度细线（执行时标下方）
    private let progressTrack = CALayer()
    private let progressBar = CAGradientLayer()

    // 竖排 4 个 38px 操作圆钮
    private let opsWrap = NSView()
    private let eyeBtn = DockCircleButton()
    private let pauseBtn = DockCircleButton()
    private let stopBtn = DockCircleButton()
    private let setBtn = DockCircleButton()

    private var currentState: DesktopControl.State = .running
    private var isDeployed = false
    private var tooltipText = "待机 · 已就位"
    private var showingPreview = false
    private var opsOnLeft = true

    private var hovered = false
    private var pinned = false
    private var dragging = false
    private var dragMoved = false
    private var dragStartScreen = NSPoint.zero
    private var dragWinOrigin = NSPoint.zero
    private var hideWork: DispatchWorkItem?
    private var pinWork: DispatchWorkItem?
    private var outsideClickMonitor: Any?

    var onPreview: (() -> Void)?
    var onTogglePause: (() -> Void)?
    var onStop: (() -> Void)?
    var onOpenSettings: (() -> Void)?
    var onRightClickMenu: ((NSEvent) -> Void)?
    var onDragged: (() -> Void)?
    var onDragEnded: ((NSRect) -> Void)?
    var onClickMark: (() -> Void)?

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    static func markSize(for bs: CGFloat) -> NSSize {
        NSSize(width: bs, height: round(bs * 272.0 / 306.0))
    }

    static func panelSize(for bs: CGFloat) -> NSSize {
        let ms = markSize(for: bs)
        // 左右都留出操作列余量，切换停靠角时面板不用剧烈跳动
        let w = ms.width + opsColumnWidth + sideOuterPad * 2
        let h = max(190, ms.height + topPillHeight + bottomPad + 28)
        return NSSize(width: w, height: h)
    }

    func markFrameInView() -> NSRect {
        let bs = OrbSettings.shared.size
        let ms = Self.markSize(for: bs)
        let x: CGFloat = opsOnLeft ? (bounds.width - Self.sideOuterPad - ms.width) : Self.sideOuterPad
        let y: CGFloat = Self.topPillHeight + round((bounds.height - Self.topPillHeight - Self.bottomPad - ms.height) / 2)
        return NSRect(x: x, y: y, width: ms.width, height: ms.height)
    }

    init(orbSize: CGFloat) {
        let sz = Self.panelSize(for: orbSize)
        super.init(frame: NSRect(origin: .zero, size: sz))
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        setupLayers()
        setupControls()
        applySettings()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func makeConic(_ g: CAGradientLayer, colors: [CGColor]) {
        g.type = .conic
        g.startPoint = CGPoint(x: 0.5, y: 0.5)
        g.endPoint = CGPoint(x: 1.0, y: 0.5)
        g.colors = colors
    }

    private func makeBlur(_ radius: CGFloat) -> [CIFilter] {
        guard radius > 0.2, let f = CIFilter(name: "CIGaussianBlur") else { return [] }
        f.setDefaults()
        f.setValue(radius, forKey: kCIInputRadiusKey)
        return [f]
    }

    private func setupLayers() {
        guard let root = layer else { return }

        markHost.shadowColor = hex(0x03010c)
        markHost.shadowOpacity = 0.65
        markHost.shadowOffset = CGSize(width: 0, height: -10)
        markHost.shadowRadius = 18
        root.addSublayer(markHost)

        // 1. 玻璃厚度暗影
        depthHost.backgroundColor = hex(0x090516, alpha: 0.72)
        depthHost.opacity = 0.34
        markHost.addSublayer(depthHost)

        // 2. 双向错位色散彩边
        makeConic(fringe1Grad, colors: OrbSettings.shared.material.fringe1Colors)
        fringe1Host.opacity = 0.80
        fringe1Host.addSublayer(fringe1Grad)
        markHost.addSublayer(fringe1Host)

        makeConic(fringe2Grad, colors: OrbSettings.shared.material.fringe2Colors)
        fringe2Host.opacity = 0.50
        fringe2Host.addSublayer(fringe2Grad)
        markHost.addSublayer(fringe2Host)

        // 3. 双层旋转锥形虹彩
        makeConic(iri1Grad, colors: OrbSettings.shared.material.iriColors)
        iri1Host.opacity = 0.94
        iri1Host.addSublayer(iri1Grad)
        markHost.addSublayer(iri1Host)

        makeConic(iri2Grad, colors: OrbSettings.shared.material.iri2Colors)
        iri2Host.opacity = 0.52
        iri2Host.addSublayer(iri2Grad)
        markHost.addSublayer(iri2Host)

        // 4. 均匀乳白玻璃体
        bodyFill.colors = [
            NSColor.white.withAlphaComponent(0.68).cgColor,
            NSColor.white.withAlphaComponent(0.56).cgColor,
            hex(0x180e30, alpha: 0.22),
        ]
        bodyFill.locations = [0, 0.48, 1]
        bodyFill.startPoint = CGPoint(x: 0.1, y: 0)
        bodyFill.endPoint = CGPoint(x: 0.9, y: 1)
        bodyHost.addSublayer(bodyFill)
        markHost.addSublayer(bodyHost)

        // 5. 斜向镜面高光
        glossGrad.colors = [
            NSColor.white.withAlphaComponent(0.92).cgColor,
            NSColor.white.withAlphaComponent(0.24).cgColor,
            NSColor.clear.cgColor,
            NSColor.clear.cgColor,
            NSColor.white.withAlphaComponent(0.32).cgColor,
            NSColor.clear.cgColor,
        ]
        glossGrad.locations = [0.02, 0.09, 0.18, 0.62, 0.74, 0.88]
        glossGrad.startPoint = CGPoint(x: 0.0, y: 0.0)
        glossGrad.endPoint = CGPoint(x: 1.0, y: 0.48)
        glossHost.opacity = 0.55
        glossHost.addSublayer(glossGrad)
        markHost.addSublayer(glossHost)

        // 执行进度细线（2px）
        progressTrack.backgroundColor = NSColor.white.withAlphaComponent(0.14).cgColor
        progressTrack.cornerRadius = 1
        progressTrack.opacity = 0
        progressBar.colors = [hex(0x9be8ff), hex(0xd8c6ff)]
        progressBar.startPoint = CGPoint(x: 0, y: 0.5)
        progressBar.endPoint = CGPoint(x: 1, y: 0.5)
        progressBar.cornerRadius = 1
        progressTrack.addSublayer(progressBar)
        root.addSublayer(progressTrack)
    }

    private func setupControls() {
        // 顶部状态胶囊
        pill.wantsLayer = true
        pill.layer?.backgroundColor = hex(0x100b1e, alpha: 0.82)
        pill.layer?.cornerRadius = 12.5
        pill.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        pill.layer?.borderWidth = 1
        pill.alphaValue = 0
        pillDot.cornerRadius = 2.5
        pillDot.backgroundColor = hex(0xa7f3d0)
        pill.layer?.addSublayer(pillDot)
        pillLabel.font = .systemFont(ofSize: 10.5, weight: .medium)
        pillLabel.textColor = NSColor.white.withAlphaComponent(0.92)
        pillLabel.lineBreakMode = .byTruncatingTail
        pill.addSubview(pillLabel)
        addSubview(pill)

        // 竖排 4 圆钮
        opsWrap.wantsLayer = true
        opsWrap.alphaValue = 0
        addSubview(opsWrap)

        eyeBtn.configure(symbol: "eye", tip: "预览")
        eyeBtn.target = self
        eyeBtn.action = #selector(tapEye)

        pauseBtn.configure(symbol: "pause.fill", tip: "暂停")
        pauseBtn.target = self
        pauseBtn.action = #selector(tapPause)

        stopBtn.configure(symbol: "stop.fill", tip: "停止")
        stopBtn.target = self
        stopBtn.action = #selector(tapStop)

        setBtn.configure(symbol: "gearshape", tip: "设置")
        setBtn.target = self
        setBtn.action = #selector(tapSettings)

        for (i, b) in [eyeBtn, pauseBtn, stopBtn, setBtn].enumerated() {
            b.frame = NSRect(x: 0, y: CGFloat(i) * 44, width: 38, height: 38)
            opsWrap.addSubview(b)
        }
    }

    override func layout() {
        super.layout()
        let bs = OrbSettings.shared.size
        let mf = markFrameInView()
        let ms = mf.size
        let mat = OrbSettings.shared.material

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        markHost.frame = mf
        markHost.shadowRadius = bs * 0.16
        let localBounds = CGRect(origin: .zero, size: ms)
        let diag = max(ms.width, ms.height) * 1.48

        for (host, offset) in [
            (depthHost, CGPoint(x: 0, y: bs * 0.035)),
            (fringe1Host, CGPoint(x: bs * 0.024, y: -bs * 0.018)),
            (fringe2Host, CGPoint(x: -bs * 0.024, y: bs * 0.018)),
            (iri1Host, .zero),
            (iri2Host, .zero),
            (bodyHost, .zero),
            (glossHost, .zero),
        ] {
            host.frame = localBounds.offsetBy(dx: offset.x, dy: offset.y)
            host.mask = LajiLogoPaths.makeMaskLayer(for: ms)
        }

        for grad in [fringe1Grad, fringe2Grad, iri1Grad, iri2Grad] {
            grad.bounds = CGRect(x: 0, y: 0, width: diag, height: diag)
            grad.position = CGPoint(x: ms.width / 2, y: ms.height / 2)
        }
        bodyFill.frame = localBounds
        glossGrad.frame = localBounds

        iri1Grad.filters = makeBlur(bs * mat.iriBlurRatio)
        iri2Grad.filters = makeBlur(bs * 0.13)
        fringe1Grad.filters = makeBlur(bs * 0.008)
        fringe2Grad.filters = makeBlur(bs * 0.008)
        depthHost.filters = makeBlur(bs * 0.014)

        // 进度条
        let pw = bs * 0.82
        progressTrack.frame = CGRect(x: mf.midX - pw / 2, y: mf.maxY + 10, width: pw, height: 2)
        progressBar.frame = CGRect(x: 0, y: 0, width: pw * 0.56, height: 2)

        // 操作竖排位置（在左半屏则放右侧，在右半屏则放左侧）
        let opsH: CGFloat = 38 * 4 + 6 * 3
        let opsX: CGFloat = opsOnLeft ? (mf.minX - 16 - 38) : (mf.maxX + 16)
        opsWrap.frame = NSRect(x: round(opsX), y: round(mf.midY - opsH / 2), width: 38, height: opsH)

        // 状态胶囊居中在徽标上方
        layoutPill(around: mf)
        CATransaction.commit()
    }

    private func layoutPill(around mf: NSRect) {
        pillLabel.sizeToFit()
        let textW = min(148, pillLabel.frame.width)
        let pw = textW + 28
        let ph: CGFloat = 25
        let px = max(6, min(bounds.width - pw - 6, mf.midX - pw / 2))
        pill.frame = NSRect(x: round(px), y: round(max(4, mf.minY - ph - 10)), width: round(pw), height: ph)
        pillDot.frame = CGRect(x: 10, y: (ph - 5) / 2, width: 5, height: 5)
        pillLabel.frame = NSRect(x: 20, y: 5, width: textW, height: 15)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for a in trackingAreas where a.owner === self { removeTrackingArea(a) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        hideWork?.cancel()
        if OrbSettings.shared.hoverExpand && !dragging {
            setChromeVisible(true)
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        hideWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self, !self.hovered, !self.pinned else { return }
            self.setChromeVisible(false)
        }
        hideWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.26, execute: w)
    }

    private func setChromeVisible(_ showOps: Bool) {
        let showPill = showOps || currentState == .paused || (currentState == .running && isDeployed)
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.22
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            opsWrap.animator().alphaValue = showOps ? 1 : 0
            pill.animator().alphaValue = showPill ? 1 : 0
        }
    }

    func setOpsOnLeft(_ onLeft: Bool) {
        guard opsOnLeft != onLeft else { return }
        opsOnLeft = onLeft
        needsLayout = true
    }

    func applySettings() {
        let s = OrbSettings.shared
        let m = s.material
        fringe1Grad.colors = m.fringe1Colors
        fringe2Grad.colors = m.fringe2Colors
        iri1Grad.colors = m.iriColors
        iri2Grad.colors = m.iri2Colors
        iri2Host.opacity = m.iri2Opacity
        markHost.opacity = Float(s.opacity)
        opsOnLeft = !s.corner.isLeft
        updateState(state: currentState, deployed: isDeployed, tooltip: tooltipText, showingPreview: showingPreview)
        needsLayout = true
    }

    func updateState(state: DesktopControl.State, deployed: Bool, tooltip: String, showingPreview: Bool) {
        currentState = state
        isDeployed = deployed
        tooltipText = tooltip
        self.showingPreview = showingPreview
        toolTip = tooltip

        let paused = state == .paused
        let stopped = state == .stopped
        let running = state == .running && deployed

        pillLabel.stringValue = tooltip
        layoutPill(around: markFrameInView())

        if paused {
            pillDot.backgroundColor = hex(0xfcd34d)
            pauseBtn.configure(symbol: "play.fill", tip: "继续")
        } else if stopped {
            pillDot.backgroundColor = hex(0xf87171)
            pauseBtn.configure(symbol: "play.fill", tip: "继续")
        } else if running {
            pillDot.backgroundColor = hex(0xc4b5fd)
            pauseBtn.configure(symbol: "pause.fill", tip: "暂停")
        } else {
            pillDot.backgroundColor = hex(0xa7f3d0)
            pauseBtn.configure(symbol: "pause.fill", tip: "暂停")
        }
        eyeBtn.configure(symbol: showingPreview ? "eye.fill" : "eye", tip: showingPreview ? "收起预览" : "预览")

        let showOps = (hovered || pinned) && !dragging && OrbSettings.shared.hoverExpand
        setChromeVisible(showOps)

        progressTrack.opacity = (running || paused) ? 1 : 0
        progressBar.removeAnimation(forKey: "indet")

        for g in [fringe1Grad, fringe2Grad, iri1Grad, iri2Grad] {
            g.removeAnimation(forKey: "rot")
        }
        markHost.removeAnimation(forKey: "breathe")

        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        guard !reduce, !paused, !stopped else { return }

        // 离子玻璃虹彩缓慢自转
        let t: Double = running ? 1.4 : 1.0
        addRot(to: iri1Grad, duration: 16.0 / t, reverse: false)
        addRot(to: iri2Grad, duration: 29.0 / t, reverse: true)
        addRot(to: fringe1Grad, duration: 38.0 / t, reverse: false)
        addRot(to: fringe2Grad, duration: 52.0 / t, reverse: true)

        // 轻柔呼吸
        let b = CABasicAnimation(keyPath: "transform.scale")
        b.fromValue = 1.0
        b.toValue = 1.028
        b.duration = 3.5 / t
        b.autoreverses = true
        b.repeatCount = .infinity
        b.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        markHost.add(b, forKey: "breathe")

        // 执行中细进度条温和往返
        if running {
            let pw = progressTrack.bounds.width
            let slide = CABasicAnimation(keyPath: "position.x")
            slide.fromValue = -pw * 0.28
            slide.toValue = pw * 1.28
            slide.duration = 1.9
            slide.repeatCount = .infinity
            slide.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            progressBar.add(slide, forKey: "indet")
        }
    }

    private func addRot(to layer: CALayer, duration: Double, reverse: Bool) {
        let a = CABasicAnimation(keyPath: "transform.rotation.z")
        a.fromValue = 0
        a.toValue = (reverse ? -1.0 : 1.0) * CGFloat.pi * 2
        a.duration = duration
        a.repeatCount = .infinity
        layer.add(a, forKey: "rot")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let win = window else { return }
        dragMoved = false
        dragging = false
        dragStartScreen = NSEvent.mouseLocation
        dragWinOrigin = win.frame.origin
    }

    override func mouseDragged(with event: NSEvent) {
        guard let win = window else { return }
        let now = NSEvent.mouseLocation
        let dx = now.x - dragStartScreen.x
        let dy = now.y - dragStartScreen.y
        if !dragMoved {
            if abs(dx) < 4 && abs(dy) < 4 { return }
            dragMoved = true
            dragging = true
            pinned = false
            pinWork?.cancel()
            setChromeVisible(false)
        }
        var nx = dragWinOrigin.x + dx
        var ny = dragWinOrigin.y + dy
        if let screen = NSScreen.screens.first(where: { $0.visibleFrame.intersects(win.frame) }) ?? NSScreen.main {
            let vf = screen.visibleFrame
            nx = max(vf.minX - Self.sideOuterPad, min(vf.maxX - win.frame.width + Self.sideOuterPad, nx))
            ny = max(vf.minY + 6, min(vf.maxY - win.frame.height + 12, ny))
        }
        win.setFrameOrigin(NSPoint(x: nx, y: ny))
        onDragged?()
    }

    override func mouseUp(with event: NSEvent) {
        guard let win = window else { return }
        let wasDrag = dragMoved
        dragging = false
        dragMoved = false
        if wasDrag {
            onDragEnded?(win.frame)
            return
        }
        // 单击：打开 4 个按钮，再点一下或点页面其他地方关闭
        if OrbSettingsController.shared.isOpen {
            OrbSettingsController.shared.close()
            return
        }
        if pinned {
            unpinMenu()
            return
        }
        pinned = true
        setChromeVisible(true)
        installOutsideClickMonitor()
        if OrbSettings.shared.clickToggle {
            onClickMark?()
        }
    }

    func unpinMenuPublic() { unpinMenu() }

    private func unpinMenu() {
        pinned = false
        pinWork?.cancel()
        removeOutsideClickMonitor()
        setChromeVisible(false)
    }

    private func installOutsideClickMonitor() {
        removeOutsideClickMonitor()
        outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, self.pinned else { return }
                let loc = NSEvent.mouseLocation
                if let win = self.window, win.frame.contains(loc) { return }
                self.unpinMenu()
            }
        }
    }

    private func removeOutsideClickMonitor() {
        if let m = outsideClickMonitor {
            NSEvent.removeMonitor(m)
            outsideClickMonitor = nil
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClickMenu?(event)
    }

    @objc private func tapEye() { onPreview?() }
    @objc private func tapPause() { onTogglePause?() }
    @objc private func tapStop() { onStop?() }
    @objc private func tapSettings() { onOpenSettings?() }
}

// ---------------------------------------------------------------------------
// 方案 B · macOS 精装分组卡设置面板（无原生灰标题栏，深浅主题自适应）
// ---------------------------------------------------------------------------

private final class SettingsCardView: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 12, yRadius: 12)
        NSColor.labelColor.withAlphaComponent(0.048).setFill()
        path.fill()
        NSColor.labelColor.withAlphaComponent(0.085).setStroke()
        path.lineWidth = 1
        path.stroke()
    }
}

private final class LajiPillSwitch: NSControl {
    var isOn: Bool = false { didSet { needsDisplay = true } }
    var onToggle: ((Bool) -> Void)?

    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        isOn.toggle()
        onToggle?(isOn)
    }

    override func draw(_ dirtyRect: NSRect) {
        let track = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: bounds.height / 2, yRadius: bounds.height / 2)
        if isOn {
            NSGradient(starting: NSColor(srgbRed: 0.545, green: 0.361, blue: 0.965, alpha: 1),
                       ending: NSColor(srgbRed: 0.133, green: 0.718, blue: 0.922, alpha: 1))?.draw(in: track, angle: 0)
        } else {
            NSColor.labelColor.withAlphaComponent(0.14).setFill()
            track.fill()
        }
        let d = bounds.height - 4
        let kx = isOn ? (bounds.width - d - 2) : 2
        let knob = NSBezierPath(ovalIn: NSRect(x: kx, y: 2, width: d, height: d))
        NSColor.white.setFill()
        knob.fill()
    }
}

private final class LajiSegRow: NSView {
    private let items: [String]
    private var buttons: [NSButton] = []
    var selectedIndex: Int = 0 { didSet { needsDisplay = true; updateTextColors() } }
    var onSelect: ((Int) -> Void)?

    override var isFlipped: Bool { true }

    init(frame: NSRect, items: [String]) {
        self.items = items
        super.init(frame: frame)
        let w = (frame.width - 4) / CGFloat(max(1, items.count))
        for (i, title) in items.enumerated() {
            let b = NSButton(frame: NSRect(x: 2 + CGFloat(i) * w, y: 2, width: w, height: frame.height - 4))
            b.isBordered = false
            b.title = title
            b.tag = i
            b.font = .systemFont(ofSize: 11, weight: .medium)
            b.target = self
            b.action = #selector(picked(_:))
            addSubview(b)
            buttons.append(b)
        }
        updateTextColors()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateTextColors() {
        for (i, b) in buttons.enumerated() {
            b.contentTintColor = (i == selectedIndex) ? .labelColor : .secondaryLabelColor
        }
    }

    @objc private func picked(_ sender: NSButton) {
        selectedIndex = sender.tag
        onSelect?(sender.tag)
    }

    override func draw(_ dirtyRect: NSRect) {
        let shell = NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8)
        NSColor.labelColor.withAlphaComponent(0.065).setFill()
        shell.fill()

        let w = (bounds.width - 4) / CGFloat(max(1, items.count))
        let pillRect = NSRect(x: 2 + CGFloat(selectedIndex) * w, y: 2, width: w, height: bounds.height - 4)
        let pill = NSBezierPath(roundedRect: pillRect, xRadius: 6, yRadius: 6)
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        (isDark ? NSColor.white.withAlphaComponent(0.18) : NSColor.white).setFill()
        pill.fill()
    }
}

private final class MaterialSwatchButton: NSButton {
    let material: OrbMaterial
    var isSelected: Bool = false { didSet { needsDisplay = true } }

    init(frame: NSRect, material: OrbMaterial) {
        self.material = material
        super.init(frame: frame)
        isBordered = false
        title = ""
        toolTip = material.label
    }
    required init?(coder: NSCoder) { fatalError() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let ringRect = bounds.insetBy(dx: 1, dy: 1)
        if isSelected {
            let ring = NSBezierPath(ovalIn: ringRect)
            NSColor(srgbRed: 0.545, green: 0.361, blue: 0.965, alpha: 0.95).setStroke()
            ring.lineWidth = 2
            ring.stroke()
        }
        let dotRect = bounds.insetBy(dx: 4, dy: 4)
        let dot = NSBezierPath(ovalIn: dotRect)
        let cols = material.iriColors
        let c1 = NSColor(cgColor: cols[0]) ?? .systemBlue
        let c2 = NSColor(cgColor: cols[min(2, cols.count - 1)]) ?? .systemPurple
        NSGradient(starting: c1, ending: c2)?.draw(in: dot, angle: 135)
    }
}

private final class LajiRoundedButton: NSButton {
    var primary = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let path = NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8)
        let bg: NSColor = primary
            ? (isDark ? NSColor(srgbRed: 0.96, green: 0.95, blue: 1.0, alpha: 1) : NSColor(srgbRed: 0.12, green: 0.10, blue: 0.21, alpha: 1))
            : NSColor.labelColor.withAlphaComponent(0.06)
        let fg: NSColor = primary
            ? (isDark ? NSColor(srgbRed: 0.11, green: 0.08, blue: 0.20, alpha: 1) : .white)
            : .secondaryLabelColor
        bg.setFill()
        path.fill()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12, weight: primary ? .semibold : .medium),
            .foregroundColor: fg,
        ]
        let s = NSAttributedString(string: title, attributes: attrs)
        let sz = s.size()
        s.draw(at: NSPoint(x: round(bounds.midX - sz.width / 2), y: round(bounds.midY - sz.height / 2)))
    }
}

final class OrbSettingsController: NSObject, NSWindowDelegate {
    static let shared = OrbSettingsController()
    private var panel: NSPanel?
    var isOpen: Bool { panel?.isVisible == true }

    private var styleSeg: LajiSegRow?
    private var swatchButtons: [MaterialSwatchButton] = []
    private var sizeSlider: NSSlider?
    private var sizeLabel: NSTextField?
    private var opaSlider: NSSlider?
    private var opaLabel: NSTextField?
    private var posSeg: LajiSegRow?
    private var hoverSwitch: LajiPillSwitch?
    private var clickSwitch: LajiPillSwitch?
    private var topSwitch: LajiPillSwitch?

    func toggle(anchoredTo anchorFrame: NSRect?) {
        if isOpen { close(); return }
        show(anchoredTo: anchorFrame)
    }

    func show(anchoredTo anchorFrame: NSRect?) {
        if panel == nil { buildPanel() }
        syncFromSettings()
        reposition(anchoredTo: anchorFrame)
        panel?.orderFrontRegardless()
        panel?.makeKey()
    }

    func close() {
        panel?.orderOut(nil)
    }

    func reposition(anchoredTo anchorFrame: NSRect?) {
        guard let p = panel else { return }
        guard let af = anchorFrame,
              let screen = NSScreen.screens.first(where: { $0.visibleFrame.intersects(af) }) ?? NSScreen.main else {
            p.center(); return
        }
        let vf = screen.visibleFrame
        let w = p.frame.width
        let h = p.frame.height
        let gap: CGFloat = 14
        let pad: CGFloat = 12
        let cx = af.midX
        let cy = af.midY

        var x = cx - w / 2
        var y: CGFloat = 0
        if vf.maxY - af.maxY - gap >= h {
            y = af.maxY + gap
        } else if af.minY - vf.minY - gap >= h {
            y = af.minY - gap - h
        } else if af.minX - vf.minX - gap >= w {
            x = af.minX - gap - w
            y = cy - h / 2
        } else {
            x = af.maxX + gap
            y = cy - h / 2
        }
        x = max(vf.minX + pad, min(vf.maxX - w - pad, x))
        y = max(vf.minY + pad, min(vf.maxY - h - pad, y))
        p.setFrameOrigin(NSPoint(x: round(x), y: round(y)))
    }

    private func buildPanel() {
        let w: CGFloat = 312
        let h: CGFloat = 358
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h),
                        styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        // 层级严格高于 orbPanel，避免 4 个圆钮压住设置面板
        p.level = .screenSaver
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isMovableByWindowBackground = true
        p.isReleasedWhenClosed = false
        p.appearance = nil // 自动跟随系统 / 应用深浅主题
        p.delegate = self

        let root = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: w, height: h))
        root.material = .popover
        root.blendingMode = .behindWindow
        root.state = .active
        root.wantsLayer = true
        root.layer?.cornerRadius = 18
        root.layer?.masksToBounds = true
        root.layer?.borderWidth = 1
        root.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor

        func lbl(_ parent: NSView, _ text: String, x: CGFloat, y: CGFloat, width: CGFloat = 140,
                 size: CGFloat = 12, weight: NSFont.Weight = .regular, color: NSColor = .secondaryLabelColor) -> NSTextField {
            let f = NSTextField(labelWithString: text)
            f.font = .systemFont(ofSize: size, weight: weight)
            f.textColor = color
            f.frame = NSRect(x: x, y: y, width: width, height: 18)
            parent.addSubview(f)
            return f
        }

        func divider(_ parent: NSView, y: CGFloat, width: CGFloat) {
            let d = NSView(frame: NSRect(x: 12, y: y, width: width - 24, height: 1))
            d.wantsLayer = true
            d.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
            parent.addSubview(d)
        }

        // 自定义无灰栏 Header
        _ = lbl(root, "桌面徽标设置", x: 18, y: h - 32, width: 160, size: 12.5, weight: .semibold, color: .labelColor)
        let closeBtn = NSButton(frame: NSRect(x: w - 38, y: h - 33, width: 22, height: 22))
        closeBtn.isBordered = false
        closeBtn.title = "✕"
        closeBtn.font = .systemFont(ofSize: 11, weight: .semibold)
        closeBtn.contentTintColor = .secondaryLabelColor
        closeBtn.target = self
        closeBtn.action = #selector(doneClicked)
        root.addSubview(closeBtn)

        let cw = w - 28

        // Group 1: 显示样式 + 材质色点
        let g1 = SettingsCardView(frame: NSRect(x: 14, y: h - 122, width: cw, height: 78))
        root.addSubview(g1)
        _ = lbl(g1, "显示样式", x: 12, y: 12, width: 64, color: .secondaryLabelColor)
        let st = LajiSegRow(frame: NSRect(x: cw - 178, y: 8, width: 166, height: 26), items: ["离子徽标", "控制条"])
        st.onSelect = { idx in OrbSettings.shared.style = OverlayStyle.allCases[idx] }
        g1.addSubview(st)
        styleSeg = st
        divider(g1, y: 39, width: cw)
        _ = lbl(g1, "材质", x: 12, y: 49, width: 64, color: .secondaryLabelColor)
        swatchButtons = []
        for (i, mat) in OrbMaterial.allCases.enumerated() {
            let sw = MaterialSwatchButton(frame: NSRect(x: cw - 98 + CGFloat(i) * 30, y: 44, width: 26, height: 26), material: mat)
            sw.target = self
            sw.action = #selector(matPicked(_:))
            g1.addSubview(sw)
            swatchButtons.append(sw)
        }

        // Group 2: 尺寸 + 透明度滑块
        let g2 = SettingsCardView(frame: NSRect(x: 14, y: h - 208, width: cw, height: 76))
        root.addSubview(g2)
        _ = lbl(g2, "尺寸", x: 12, y: 11, width: 46, color: .secondaryLabelColor)
        let sz = NSSlider(value: Double(OrbSettings.defaultSize), minValue: Double(OrbSettings.minSize), maxValue: Double(OrbSettings.maxSize), target: self, action: #selector(sizeChanged))
        sz.frame = NSRect(x: 60, y: 9, width: cw - 118, height: 20)
        g2.addSubview(sz)
        sizeSlider = sz
        let szLbl = lbl(g2, "48px", x: cw - 52, y: 11, width: 42, size: 11.5, weight: .medium, color: .labelColor)
        szLbl.alignment = .right
        sizeLabel = szLbl
        divider(g2, y: 38, width: cw)
        _ = lbl(g2, "透明度", x: 12, y: 48, width: 46, color: .secondaryLabelColor)
        let os = NSSlider(value: 100, minValue: 70, maxValue: 100, target: self, action: #selector(opaChanged))
        os.frame = NSRect(x: 60, y: 46, width: cw - 118, height: 20)
        g2.addSubview(os)
        opaSlider = os
        let opLbl = lbl(g2, "100%", x: cw - 52, y: 48, width: 42, size: 11.5, weight: .medium, color: .labelColor)
        opLbl.alignment = .right
        opaLabel = opLbl

        // Group 3: 停靠位置 + 三个开关
        let g3 = SettingsCardView(frame: NSRect(x: 14, y: h - 308, width: cw, height: 90))
        root.addSubview(g3)
        _ = lbl(g3, "停靠位置", x: 12, y: 10, width: 64, color: .secondaryLabelColor)
        let ps = LajiSegRow(frame: NSRect(x: cw - 178, y: 6, width: 166, height: 24), items: OrbCorner.allCases.map(\.label))
        ps.onSelect = { idx in OrbSettings.shared.requestCorner(OrbCorner.allCases[idx]) }
        g3.addSubview(ps)
        posSeg = ps
        divider(g3, y: 34, width: cw)

        let rowSpecs: [(String, CGFloat, (Bool) -> Void)] = [
            ("悬停展开操作", 41, { OrbSettings.shared.hoverExpand = $0 }),
            ("点击切换暂停", 64, { OrbSettings.shared.clickToggle = $0 }),
        ]
        for (i, spec) in rowSpecs.enumerated() {
            _ = lbl(g3, spec.0, x: 12, y: spec.1, width: 140, size: 11.5, color: .secondaryLabelColor)
            let sw = LajiPillSwitch(frame: NSRect(x: cw - 46, y: spec.1 - 1, width: 34, height: 19))
            sw.onToggle = spec.2
            g3.addSubview(sw)
            if i == 0 { hoverSwitch = sw } else { clickSwitch = sw }
        }

        // 底部操作
        let resetBtn = LajiRoundedButton(frame: NSRect(x: 14, y: 12, width: 84, height: 28))
        resetBtn.title = "恢复默认"
        resetBtn.target = self
        resetBtn.action = #selector(resetClicked)
        root.addSubview(resetBtn)

        let topLbl = lbl(root, "执行置顶", x: 112, y: 18, width: 58, size: 11, color: .secondaryLabelColor)
        _ = topLbl
        let ts = LajiPillSwitch(frame: NSRect(x: 168, y: 17, width: 34, height: 19))
        ts.onToggle = { OrbSettings.shared.alwaysOnTop = $0 }
        root.addSubview(ts)
        topSwitch = ts

        let doneBtn = LajiRoundedButton(frame: NSRect(x: w - 92, y: 12, width: 78, height: 28))
        doneBtn.title = "完成"
        doneBtn.primary = true
        doneBtn.target = self
        doneBtn.action = #selector(doneClicked)
        root.addSubview(doneBtn)

        p.contentView = root
        panel = p
    }

    func syncFromSettings() {
        let s = OrbSettings.shared
        styleSeg?.selectedIndex = OverlayStyle.allCases.firstIndex(of: s.style) ?? 0
        for b in swatchButtons { b.isSelected = (b.material == s.material) }
        sizeSlider?.doubleValue = Double(s.size)
        sizeLabel?.stringValue = "\(Int(round(s.size)))px"
        opaSlider?.doubleValue = s.opacity * 100
        opaLabel?.stringValue = "\(Int(round(s.opacity * 100)))%"
        posSeg?.selectedIndex = OrbCorner.allCases.firstIndex(of: s.corner) ?? 1
        hoverSwitch?.isOn = s.hoverExpand
        clickSwitch?.isOn = s.clickToggle
        topSwitch?.isOn = s.alwaysOnTop
    }

    @objc private func matPicked(_ sender: MaterialSwatchButton) {
        OrbSettings.shared.material = sender.material
        for b in swatchButtons { b.isSelected = (b.material == sender.material) }
    }
    @objc private func sizeChanged() {
        let v = CGFloat(round(sizeSlider?.doubleValue ?? Double(OrbSettings.defaultSize)))
        OrbSettings.shared.size = v
        sizeLabel?.stringValue = "\(Int(v))px"
    }
    @objc private func opaChanged() {
        let v = (opaSlider?.doubleValue ?? 100) / 100.0
        OrbSettings.shared.opacity = v
        opaLabel?.stringValue = "\(Int(round(v * 100)))%"
    }
    @objc private func resetClicked() {
        OrbSettings.shared.resetDefaults()
        syncFromSettings()
    }
    @objc private func doneClicked() { close() }
}
