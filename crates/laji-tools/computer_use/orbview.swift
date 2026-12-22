import AppKit
import QuartzCore

// ---------------------------------------------------------------------------
// 悬浮徽标配置与持久化（支持新版悬浮球 / 经典控制条实时切换）
// ---------------------------------------------------------------------------

enum OverlayStyle: String, CaseIterable {
    case orb = "orb"
    case bar = "bar"

    var label: String {
        switch self {
        case .orb: return "悬浮球（新版）"
        case .bar: return "控制条（经典）"
        }
    }
}

enum OrbPalette: String, CaseIterable {
    case aurora = "aurora"
    case brand = "brand"
    case glacier = "glacier"
    case sunset = "sunset"

    var label: String {
        switch self {
        case .aurora: return "极光"
        case .brand: return "品牌紫"
        case .glacier: return "冰川"
        case .sunset: return "落日"
        }
    }

    var outerColors: [CGColor] {
        switch self {
        case .aurora:
            return [
                NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor, // #a78bfa
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor, // #38bdf8
                NSColor(srgbRed: 0.753, green: 0.518, blue: 0.988, alpha: 1).cgColor, // #c084fc
                NSColor(srgbRed: 0.506, green: 0.549, blue: 0.973, alpha: 1).cgColor, // #818cf8
                NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor,
            ]
        case .brand:
            return [
                NSColor(srgbRed: 0.769, green: 0.710, blue: 0.992, alpha: 1).cgColor, // #c4b5fd
                NSColor(srgbRed: 0.486, green: 0.227, blue: 0.929, alpha: 1).cgColor, // #7c3aed
                NSColor(srgbRed: 0.310, green: 0.275, blue: 0.898, alpha: 1).cgColor, // #4f46e5
                NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor, // #a78bfa
                NSColor(srgbRed: 0.769, green: 0.710, blue: 0.992, alpha: 1).cgColor,
            ]
        case .glacier:
            return [
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor, // #38bdf8
                NSColor(srgbRed: 0.176, green: 0.831, blue: 0.749, alpha: 1).cgColor, // #2dd4bf
                NSColor(srgbRed: 0.506, green: 0.549, blue: 0.973, alpha: 1).cgColor, // #818cf8
                NSColor(srgbRed: 0.404, green: 0.910, blue: 0.976, alpha: 1).cgColor, // #67e8f9
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor,
            ]
        case .sunset:
            return [
                NSColor(srgbRed: 0.984, green: 0.573, blue: 0.235, alpha: 1).cgColor, // #fb923c
                NSColor(srgbRed: 0.957, green: 0.447, blue: 0.714, alpha: 1).cgColor, // #f472b6
                NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor, // #a78bfa
                NSColor(srgbRed: 0.984, green: 0.749, blue: 0.141, alpha: 1).cgColor, // #fbbf24
                NSColor(srgbRed: 0.984, green: 0.573, blue: 0.235, alpha: 1).cgColor,
            ]
        }
    }

    var innerColors: [CGColor] {
        switch self {
        case .aurora:
            return [
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor,
                NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor,
                NSColor(srgbRed: 0.957, green: 0.447, blue: 0.714, alpha: 1).cgColor,
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor,
            ]
        case .brand:
            return [
                NSColor(srgbRed: 0.486, green: 0.227, blue: 0.929, alpha: 1).cgColor,
                NSColor(srgbRed: 0.914, green: 0.835, blue: 1.000, alpha: 1).cgColor,
                NSColor(srgbRed: 0.388, green: 0.400, blue: 0.945, alpha: 1).cgColor,
                NSColor(srgbRed: 0.486, green: 0.227, blue: 0.929, alpha: 1).cgColor,
            ]
        case .glacier:
            return [
                NSColor(srgbRed: 0.176, green: 0.831, blue: 0.749, alpha: 1).cgColor,
                NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor,
                NSColor(srgbRed: 0.388, green: 0.400, blue: 0.945, alpha: 1).cgColor,
                NSColor(srgbRed: 0.176, green: 0.831, blue: 0.749, alpha: 1).cgColor,
            ]
        case .sunset:
            return [
                NSColor(srgbRed: 0.957, green: 0.447, blue: 0.714, alpha: 1).cgColor,
                NSColor(srgbRed: 0.984, green: 0.573, blue: 0.235, alpha: 1).cgColor,
                NSColor(srgbRed: 0.753, green: 0.518, blue: 0.988, alpha: 1).cgColor,
                NSColor(srgbRed: 0.957, green: 0.447, blue: 0.714, alpha: 1).cgColor,
            ]
        }
    }
}

final class OrbSettings {
    static let shared = OrbSettings()
    static let changedNotification = Notification.Name("laji.cu.orbSettingsChanged")

    private let defaults = UserDefaults.standard
    private let kStyle = "laji.cu.orb.style"
    private let kSize = "laji.cu.orb.size"
    private let kFlyCursor = "laji.cu.orb.flyCursor"
    private let kSwirlSpin = "laji.cu.orb.swirlSpin"
    private let kSpeed = "laji.cu.orb.speed"
    private let kShowGlow = "laji.cu.orb.showGlow"
    private let kPalette = "laji.cu.orb.palette"
    private let kGlowOpacity = "laji.cu.orb.glowOpacity"
    private let kGlowBlur = "laji.cu.orb.glowBlur"

    var style: OverlayStyle {
        get { OverlayStyle(rawValue: defaults.string(forKey: kStyle) ?? "") ?? .orb }
        set { defaults.set(newValue.rawValue, forKey: kStyle); notify() }
    }
    var size: CGFloat {
        get {
            let v = defaults.double(forKey: kSize)
            return v > 0 ? CGFloat(min(88, max(36, v))) : 60
        }
        set { defaults.set(Double(min(88, max(36, newValue))), forKey: kSize); notify() }
    }
    var flyCursor: Bool {
        get { defaults.object(forKey: kFlyCursor) == nil ? true : defaults.bool(forKey: kFlyCursor) }
        set { defaults.set(newValue, forKey: kFlyCursor); notify() }
    }
    var swirlSpin: Bool {
        get { defaults.object(forKey: kSwirlSpin) == nil ? true : defaults.bool(forKey: kSwirlSpin) }
        set { defaults.set(newValue, forKey: kSwirlSpin); notify() }
    }
    var speed: Double {
        get {
            let v = defaults.double(forKey: kSpeed)
            return v > 0 ? min(2.2, max(0.4, v)) : 1.0
        }
        set { defaults.set(min(2.2, max(0.4, newValue)), forKey: kSpeed); notify() }
    }
    var showGlow: Bool {
        get { defaults.object(forKey: kShowGlow) == nil ? false : defaults.bool(forKey: kShowGlow) }
        set { defaults.set(newValue, forKey: kShowGlow); notify() }
    }
    var palette: OrbPalette {
        get { OrbPalette(rawValue: defaults.string(forKey: kPalette) ?? "") ?? .aurora }
        set { defaults.set(newValue.rawValue, forKey: kPalette); notify() }
    }
    var glowOpacity: Double {
        get {
            if defaults.object(forKey: kGlowOpacity) == nil { return 0.72 }
            return min(1.0, max(0.2, defaults.double(forKey: kGlowOpacity)))
        }
        set { defaults.set(min(1.0, max(0.2, newValue)), forKey: kGlowOpacity); notify() }
    }
    var glowBlur: CGFloat {
        get {
            if defaults.object(forKey: kGlowBlur) == nil { return 10 }
            return CGFloat(min(24, max(2, defaults.double(forKey: kGlowBlur))))
        }
        set { defaults.set(Double(min(24, max(2, newValue))), forKey: kGlowBlur); notify() }
    }

    func resetDefaults() {
        defaults.set(OverlayStyle.orb.rawValue, forKey: kStyle)
        defaults.set(60.0, forKey: kSize)
        defaults.set(true, forKey: kFlyCursor)
        defaults.set(true, forKey: kSwirlSpin)
        defaults.set(1.0, forKey: kSpeed)
        defaults.set(false, forKey: kShowGlow)
        defaults.set(OrbPalette.aurora.rawValue, forKey: kPalette)
        defaults.set(0.72, forKey: kGlowOpacity)
        defaults.set(10.0, forKey: kGlowBlur)
        notify()
    }

    private func notify() {
        NotificationCenter.default.post(name: Self.changedNotification, object: nil)
    }
}

// ---------------------------------------------------------------------------
// 精确 SVG Path 解析（直接复用仓库 Laji 品牌 Logo 矢量路径，无位图锯齿）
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
    // 源自 apps/laji-agent/assets/agent-corex-logo.svg（去掉中央四角星，改为独立小鼠标 + 迷你星）
    static let purpleSwirlMain = parseSVGPath("M357.8,192.43C376.82,207.48,387.79,230.2,391,254c2.01,28.84-2.61,57.86-21.86,80.6c-.7,.79-1.41,1.58-2.14,2.4c-.74,.83-1.48,1.67-2.24,2.52C352.53,352.54,335.05,362.59,317,364c-4.52,.03-9.04-.08-13.56-.19c-9.19-.19-15.74-.02-23.79,4.66c-13.88,8.01-33.88,7.03-48.99,3.57C218.29,368.53,206,363.48,197,354c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c29.61,.62,55.76-5.44,78.03-26.05c10.44-10.17,17.58-22.14,22-36c.25-.77,.49-1.54,.75-2.34c3.9-15.33,2.15-32.43-5.69-46.1c-4.74-7.31-10.08-12.42-17.06-17.56c.16-.33,.16-.33,1-2c6.43,.47,11.28,2.05,17,5c.78,.39,1.56,.78,2.37,1.18c15.36,8.32,25.5,22.76,30.89,39.13c5.69,20.62,2.38,40.08-5.26,59.69c10.49-4.39,17.09-11.6,21.79-21.91c7.28-18.52,6.94-39.76-.79-58.09c-7.67-16.58-19.29-27.97-36.22-35c-19.45-6.97-39.57-5.43-58.15,3.19c-5.67,2.97-10.08,6.53-14.54,11.09C234,227,234,227,230,227c4.28-16.85,18.39-31.28,33-40c30.83-17.47,66.34-16.28,94.8,5.43Z")
    static let whiteArm1 = parseSVGPath("M143.38,160.63c.93-.03,1.86-.05,2.82-.08c5.72-.02,9.48,.32,13.8,4.45c2.56,4.99,3.37,8.6,3.32,14.29c0,.35,0,.35,0,2.1c-.01,2.27-.03,4.54-.06,6.81c-.01,1.59-.02,3.19-.02,4.78c-.02,4.2-.05,8.39-.09,12.58c-.06,6.69-.1,13.38-.13,20.07c-.01,2.32-.03,4.63-.06,6.95c-.13,17.07-.2,33.56,11.69,47.11c17.06,16.75,40.46,23.7,63.97,23.61c14.23-.33,26.96-4.28,38.25-12.91C279,289,279,289,282,289c-1.75,10.2-12.26,18.99-20,25c-21.81,15.31-47.93,21.06-74.23,16.81c-21.61-4.66-41.39-14.83-53.77-33.68c-6.96-11.17-10.13-22.9-10.19-35.97c-.01-.98-.02-1.97-.03-2.98c-.02-3.26-.04-6.51-.05-9.77c-.01-1.11-.01-2.23-.02-3.37c-.03-5.89-.05-11.78-.06-17.67c-.01-4.87-.04-9.74-.08-14.61c-.05-5.89-.08-11.78-.08-17.66c-.01-2.24-.03-4.49-.05-6.73c-.03-3.13-.03-6.27-.02-9.4c-.02-.93-.04-1.85-.05-2.81c.04-4.35,.24-7.25,3.04-10.7c5.38-5.11,9.83-4.83,16.97-4.83Z")
    static let whiteArm2 = parseSVGPath("M279,221c6.43,.47,11.28,2.05,17,5c.78,.39,1.56,.78,2.37,1.18c15.36,8.32,25.5,22.76,30.89,39.13c6.05,21.95,2.79,45.53-8.27,65.4c-4.7,8.05-10.37,14.75-16.99,21.29c-.33,.33-.33,.33-1.98,2.02c-15.07,14.29-35.2,19.69-55.46,19.23c-17.54-.74-37.24-7.28-49.56-20.25c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c29.61,.62,55.76-5.44,78.03-26.05c10.44-10.17,17.58-22.14,22-36c.25-.77,.49-1.54,.75-2.34c3.9-15.33,2.15-32.43-5.69-46.1c-4.74-7.31-10.08-12.42-17.06-17.56c.33-.66,.66-1.32,1-2Z")
    static let whiteArm3 = parseSVGPath("M304,151c-.33,1.32-.66,2.64-1,4c-1.31,.15-2.61,.29-3.96,.45c-22.08,2.68-40.88,8.93-58.04,23.55c-.4,.32-.4,.32-2.42,1.95c-16.81,14.12-26.5,34.48-28.8,56.15c-1.49,19.45,5.03,35.21,17.46,49.88c.29,.33,.29,.33,1.76,2.02c-.33,.66-.66,1.32-1,2c-15.86-3.37-29.04-15.22-37.94-28.44c-10.9-18.4-13.23-38.84-9.06-59.56c4.25-16.46,11.98-29.12,24-41c.8-.81,1.61-1.63,2.43-2.46c25.73-24.72,66.64-27.33,96.57-8.54Z")
    static let highlight1 = parseSVGPath("M255,345c-2.62,2.15-4.64,3.4-8,4c0,.66,0,1.32,0,2c.54-.35,1.07-.7,1.63-1.06c3.1-1.23,5.16-.67,8.37,.06c.12,.64,.25,1.28,.38,1.94c.2,.68,.41,1.36,.62,2.06c.66,.33,1.32,.66,2,1c0,2.64,0,5.28,0,8c.99,.33,1.98,.66,3,1c-2,3-2,3-5,4c0,.99,0,1.98,0,3c.66,.33,1.32,.66,2,1c0,.66,0,1.32,0,2c-21.47,.66-41.42-2.75-59-16c-1.36-1.31-2.7-2.63-4-4c.33-.99,.66-1.98,1-3c.65,.02,1.3,.03,1.97,.05c12.75,.27,24.63,.28,37.03-3.05c1.06-.27,2.12-.55,3.21-.83c3.32-.89,6.62-1.81,9.9-2.82C252,344,252,344,255,345Z")
    static let highlight2 = parseSVGPath("M290.88,152.94c1.15,.01,2.3,.02,3.49,.02c.87,.02,1.73,.03,2.63,.04c-1.9,2.57-3.05,3.01-6.23,3.74c-.65,.09-.65,.09-3.96,.57c-13.66,2.29-25.09,7.39-36.7,14.83c-2.57,1.54-4.24,2.35-7.11,2.86c-.66,.33-1.32,.66-2,1c-.66-.66-1.32-1.32-2-2c.72-.39,1.44-.78,2.19-1.19C244,171,244,171,246.21,168.64c3.21-3.04,6.34-4.8,10.29-6.7c.7-.35,1.4-.69,2.12-1.04c10.31-4.93,20.78-8.08,32.26-7.96Z")
    static let highlight3 = parseSVGPath("M280,323c.99,0,1.98,0,3,0c-3.46,7.7-10.58,12.63-17.25,17.44c-.6,.43-1.2,.87-1.83,1.32c-5.61,3.95-5.61,3.95-8.92,4.24c-.99-.33-1.98-.66-3-1c-2.19,.44-2.19,.44-4,1c3.03-3.25,6.61-5.06,10.5-7.12c8.02-4.37,15.01-9.39,21.5-15.88Z")
    static let cursor = parseSVGPath("M232 230 L279 255 C282.5 256.8 282 262 278 263 L258.5 268 L250 287 C248.3 290.8 242.8 290.5 241.5 286.5 L227.5 236.5 C226.3 232.3 228.3 228.2 232 230 Z")
    static let miniSpark = parseSVGPath("M277 216 Q279 226 289 228 Q279 230 277 240 Q275 230 265 228 Q275 226 277 216 Z")
}

// ---------------------------------------------------------------------------
// 悬浮球视图（方案 C：无框旋涡 + 小鼠标 + 迷你 AI 星 + 慢速背景极光）
// ---------------------------------------------------------------------------

final class OrbView: NSView {
    static let padding: CGFloat = 24 // 给柔光留出足够空间，避免出现矩形裁边！

    private let outerGlow = CAGradientLayer()
    private let outerGlowMask = CALayer()
    private let innerGlow = CAGradientLayer()
    private let innerGlowMask = CALayer()

    private let logoContainer = CALayer()
    private let glassDisc = CALayer()
    private let plasmaBlobLayer = CAGradientLayer()
    private let plasmaBlobMask = CAShapeLayer()
    private let swirlLayer = CALayer()
    private let shimmerHost = CALayer()
    private let shimmerLayer = CAGradientLayer()
    private let shimmerMask = CALayer()
    private let emptyBeacon = CAShapeLayer()
    private let cursorLayer = CAShapeLayer()
    private let sparkLayer = CAShapeLayer()

    private var currentState: DesktopControl.State = .running
    private var isDeployed = false
    private var tooltipText = "Laji · 电脑操作"
    private var dragOriginScreen: NSPoint?
    private var dragWindowOrigin: NSPoint?

    var onRightClickMenu: ((NSEvent) -> Void)?
    var onDoubleClickPreview: (() -> Void)?
    var onDragged: (() -> Void)?

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    static func panelSize(for orbSize: CGFloat) -> NSSize {
        let side = orbSize + padding * 2
        return NSSize(width: side, height: side)
    }

    init(orbSize: CGFloat) {
        let sz = Self.panelSize(for: orbSize)
        super.init(frame: NSRect(origin: .zero, size: sz))
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        setupLayers()
        applySettings()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func setupLayers() {
        guard let root = layer else { return }

        outerGlow.type = .conic
        outerGlow.startPoint = CGPoint(x: 0.5, y: 0.5)
        outerGlow.endPoint = CGPoint(x: 1.0, y: 0.5)
        outerGlow.mask = outerGlowMask
        outerGlowMask.backgroundColor = NSColor.white.cgColor
        root.addSublayer(outerGlow)

        innerGlow.type = .conic
        innerGlow.startPoint = CGPoint(x: 0.5, y: 0.5)
        innerGlow.endPoint = CGPoint(x: 1.0, y: 0.5)
        innerGlow.mask = innerGlowMask
        innerGlowMask.backgroundColor = NSColor.white.cgColor
        root.addSublayer(innerGlow)

        // 1A 同款有机变形等离子背景块（锐利边缘、无虚化模糊）
        plasmaBlobLayer.type = .axial
        plasmaBlobLayer.startPoint = CGPoint(x: 0.1, y: 0.1)
        plasmaBlobLayer.endPoint = CGPoint(x: 0.9, y: 0.9)
        plasmaBlobLayer.colors = [
            NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor, // #a78bfa
            NSColor(srgbRed: 0.220, green: 0.741, blue: 0.973, alpha: 1).cgColor, // #38bdf8
            NSColor(srgbRed: 0.910, green: 0.475, blue: 0.976, alpha: 1).cgColor, // #e879f9
        ]
        plasmaBlobLayer.mask = plasmaBlobMask
        root.addSublayer(plasmaBlobLayer)

        // 不套玻璃圆边框：直接让无边框 Laji C 标浮在有机变形等离子背景上
        glassDisc.isHidden = true
        logoContainer.shadowColor = NSColor(srgbRed: 0.04, green: 0.02, blue: 0.1, alpha: 1).cgColor
        logoContainer.shadowOpacity = 0.48
        logoContainer.shadowOffset = CGSize(width: 0, height: -3)
        logoContainer.shadowRadius = 7
        root.addSublayer(logoContainer)

        swirlLayer.bounds = CGRect(x: 110, y: 130, width: 295, height: 265)
        swirlLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)

        let purpleShape = CAShapeLayer()
        purpleShape.path = LajiLogoPaths.purpleSwirlMain
        purpleShape.fillColor = NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor
        swirlLayer.addSublayer(purpleShape)

        for armPath in [LajiLogoPaths.whiteArm1, LajiLogoPaths.whiteArm2, LajiLogoPaths.whiteArm3] {
            let s = CAShapeLayer()
            s.path = armPath
            s.fillColor = NSColor(srgbRed: 0.965, green: 0.961, blue: 1.0, alpha: 1).cgColor
            swirlLayer.addSublayer(s)
        }
        for hl in [LajiLogoPaths.highlight1, LajiLogoPaths.highlight2, LajiLogoPaths.highlight3] {
            let s = CAShapeLayer()
            s.path = hl
            s.fillColor = NSColor(srgbRed: 0.867, green: 0.839, blue: 0.996, alpha: 1).cgColor
            swirlLayer.addSublayer(s)
        }

        // Logo 本体流光：用精确旋涡路径裁切，光只沿着 Laji 旋涡自身流过（无背景圆、无虚化）
        let swirlBounds = CGRect(x: 110, y: 130, width: 295, height: 265)
        shimmerMask.bounds = swirlBounds
        shimmerMask.position = CGPoint(x: swirlBounds.width / 2, y: swirlBounds.height / 2)
        for p in [
            LajiLogoPaths.purpleSwirlMain,
            LajiLogoPaths.whiteArm1, LajiLogoPaths.whiteArm2, LajiLogoPaths.whiteArm3,
            LajiLogoPaths.highlight1, LajiLogoPaths.highlight2, LajiLogoPaths.highlight3,
        ] {
            let m = CAShapeLayer()
            m.path = p
            m.fillColor = NSColor.white.cgColor
            shimmerMask.addSublayer(m)
        }
        shimmerHost.frame = swirlBounds
        let gradSize: CGFloat = 520
        shimmerLayer.type = .conic
        shimmerLayer.bounds = CGRect(x: 0, y: 0, width: gradSize, height: gradSize)
        shimmerLayer.position = CGPoint(x: swirlBounds.width / 2, y: swirlBounds.height / 2)
        shimmerLayer.startPoint = CGPoint(x: 0.5, y: 0.5)
        shimmerLayer.endPoint = CGPoint(x: 1.0, y: 0.5)
        shimmerHost.mask = shimmerMask
        shimmerHost.addSublayer(shimmerLayer)
        swirlLayer.addSublayer(shimmerHost)

        logoContainer.addSublayer(swirlLayer)

        emptyBeacon.path = CGPath(ellipseIn: CGRect(x: 237, y: 236, width: 40, height: 40), transform: nil)
        emptyBeacon.fillColor = NSColor.clear.cgColor
        emptyBeacon.strokeColor = NSColor(srgbRed: 0.769, green: 0.710, blue: 0.992, alpha: 0.62).cgColor
        emptyBeacon.lineWidth = 2.4
        emptyBeacon.opacity = 0
        emptyBeacon.bounds = CGRect(x: 110, y: 130, width: 295, height: 265)
        logoContainer.addSublayer(emptyBeacon)

        cursorLayer.path = LajiLogoPaths.cursor
        cursorLayer.fillColor = NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor
        cursorLayer.strokeColor = NSColor.white.withAlphaComponent(0.92).cgColor
        cursorLayer.lineWidth = 2.2
        cursorLayer.lineJoin = .round
        cursorLayer.bounds = CGRect(x: 110, y: 130, width: 295, height: 265)
        logoContainer.addSublayer(cursorLayer)

        sparkLayer.path = LajiLogoPaths.miniSpark
        sparkLayer.fillColor = NSColor.white.cgColor
        sparkLayer.bounds = CGRect(x: 110, y: 130, width: 295, height: 265)
        logoContainer.addSublayer(sparkLayer)

        // 关闭旧版 conic 模糊背景和 Logo 本体虹彩覆盖，还原纯正 Laji C 标
        outerGlow.isHidden = true
        innerGlow.isHidden = true
        shimmerHost.isHidden = true
    }

    /// 生成近似 1A CSS border-radius 的有机等离子形状（4 条平滑三次贝塞尔弧）
    private func makePlasmaPath(in rect: CGRect, lobes: [CGFloat]) -> CGPath {
        let cx = rect.midX
        let cy = rect.midY
        let rx = rect.width * 0.5
        let ry = rect.height * 0.5
        // lobes: [top, right, bottom, left] radius multipliers
        let ptTop = CGPoint(x: cx, y: cy - ry * lobes[0])
        let ptRight = CGPoint(x: cx + rx * lobes[1], y: cy)
        let ptBottom = CGPoint(x: cx, y: cy + ry * lobes[2])
        let ptLeft = CGPoint(x: cx - rx * lobes[3], y: cy)
        let k: CGFloat = 0.58
        let path = CGMutablePath()
        path.move(to: ptTop)
        path.addCurve(to: ptRight,
                      control1: CGPoint(x: ptTop.x + rx * k * lobes[1], y: ptTop.y),
                      control2: CGPoint(x: ptRight.x, y: ptRight.y - ry * k * lobes[0]))
        path.addCurve(to: ptBottom,
                      control1: CGPoint(x: ptRight.x, y: ptRight.y + ry * k * lobes[2]),
                      control2: CGPoint(x: ptBottom.x + rx * k * lobes[1], y: ptBottom.y))
        path.addCurve(to: ptLeft,
                      control1: CGPoint(x: ptBottom.x - rx * k * lobes[3], y: ptBottom.y),
                      control2: CGPoint(x: ptLeft.x, y: ptLeft.y + ry * k * lobes[2]))
        path.addCurve(to: ptTop,
                      control1: CGPoint(x: ptLeft.x, y: ptLeft.y - ry * k * lobes[0]),
                      control2: CGPoint(x: ptTop.x - rx * k * lobes[3], y: ptTop.y))
        path.closeSubpath()
        return path
    }

    override func layout() {
        super.layout()
        let orbSize = OrbSettings.shared.size
        let center = CGPoint(x: bounds.midX, y: bounds.midY)

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let blobD = orbSize * 1.18
        let blobFrame = CGRect(x: center.x - blobD / 2, y: center.y - blobD / 2, width: blobD, height: blobD)
        plasmaBlobLayer.frame = blobFrame
        plasmaBlobMask.frame = plasmaBlobLayer.bounds
        plasmaBlobMask.path = makePlasmaPath(in: plasmaBlobLayer.bounds, lobes: [0.88, 1.04, 0.94, 0.96])

        logoContainer.frame = bounds
        let scale = (orbSize * 0.82) / 295.0
        for sub in [swirlLayer, emptyBeacon, cursorLayer, sparkLayer] {
            sub.position = center
            sub.transform = CATransform3DMakeScale(scale, scale, 1)
        }
        CATransaction.commit()
    }

    func applySettings() {
        outerGlow.isHidden = true
        innerGlow.isHidden = true
        shimmerHost.isHidden = true
        let pal = OrbSettings.shared.palette
        plasmaBlobLayer.colors = [pal.outerColors[0], pal.outerColors[1], pal.outerColors[2]]
        updateState(state: currentState, deployed: isDeployed, tooltip: tooltipText)
        needsLayout = true
    }

    func updateState(state: DesktopControl.State, deployed: Bool, tooltip: String) {
        currentState = state
        isDeployed = deployed
        tooltipText = tooltip
        toolTip = tooltip

        let s = OrbSettings.shared
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let active = state == .running && deployed
        let paused = state == .paused
        let stopped = state == .stopped

        CATransaction.begin()
        CATransaction.setAnimationDuration(0.3)

        logoContainer.opacity = stopped ? 0.55 : (paused ? 0.78 : 1.0)
        let pal = s.palette
        plasmaBlobLayer.colors = [pal.outerColors[0], pal.outerColors[1], pal.outerColors[2]]
        plasmaBlobLayer.opacity = (s.showGlow && !stopped) ? Float(s.glowOpacity) : (stopped ? 0.25 : 0)
        glassDisc.opacity = 0.0
        // 光标飞出后，旋涡中心空出并淡显空位环
        let showEmpty = active && s.flyCursor
        cursorLayer.opacity = showEmpty ? 0 : 1
        emptyBeacon.opacity = showEmpty ? 0.72 : 0
        CATransaction.commit()

        plasmaBlobLayer.removeAnimation(forKey: "blobRot")
        plasmaBlobMask.removeAnimation(forKey: "blobMorph")
        swirlLayer.removeAnimation(forKey: "swirl")
        sparkLayer.removeAnimation(forKey: "spark")
        emptyBeacon.removeAnimation(forKey: "beacon")

        guard !reduce, !paused, !stopped else { return }

        if s.showGlow {
            let rot = CABasicAnimation(keyPath: "transform.rotation.z")
            rot.fromValue = 0
            rot.toValue = CGFloat.pi * 2
            rot.duration = (active ? 6.5 : 10.5) / s.speed
            rot.repeatCount = .infinity
            plasmaBlobLayer.add(rot, forKey: "blobRot")

            let p1 = makePlasmaPath(in: plasmaBlobLayer.bounds, lobes: [0.88, 1.04, 0.94, 0.96])
            let p2 = makePlasmaPath(in: plasmaBlobLayer.bounds, lobes: [1.05, 0.88, 0.90, 1.04])
            let p3 = makePlasmaPath(in: plasmaBlobLayer.bounds, lobes: [0.92, 0.98, 1.06, 0.88])
            let morph = CAKeyframeAnimation(keyPath: "path")
            morph.values = [p1, p2, p3, p1]
            morph.duration = (active ? 5.5 : 8.5) / s.speed
            morph.repeatCount = .infinity
            morph.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            plasmaBlobMask.add(morph, forKey: "blobMorph")
        }

        if s.swirlSpin && active {
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = CGFloat.pi * 2
            spin.duration = 11.0 / s.speed
            spin.repeatCount = .infinity
            spin.isAdditive = true
            swirlLayer.add(spin, forKey: "swirl")
        }

        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.68
        pulse.toValue = 1.0
        pulse.duration = (active ? 1.1 : 1.8) / s.speed
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        sparkLayer.add(pulse, forKey: "spark")

        if showEmpty {
            let bp = CABasicAnimation(keyPath: "opacity")
            bp.fromValue = 0.25
            bp.toValue = 0.72
            bp.duration = 1.1
            bp.autoreverses = true
            bp.repeatCount = .infinity
            emptyBeacon.add(bp, forKey: "beacon")
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            onDoubleClickPreview?()
            return
        }
        guard let win = window else { return }
        dragOriginScreen = NSEvent.mouseLocation
        dragWindowOrigin = win.frame.origin
    }

    override func mouseDragged(with event: NSEvent) {
        guard let win = window, let start = dragOriginScreen, let origin = dragWindowOrigin else { return }
        let now = NSEvent.mouseLocation
        win.setFrameOrigin(NSPoint(x: origin.x + now.x - start.x, y: origin.y + now.y - start.y))
        onDragged?()
    }

    override func mouseUp(with event: NSEvent) {
        dragOriginScreen = nil
        dragWindowOrigin = nil
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClickMenu?(event)
    }
}

// ---------------------------------------------------------------------------
// 飞出的小鼠标光标浮层（操作时从旋涡中心飞向目标点击处）
// ---------------------------------------------------------------------------

final class FlyingCursorOverlay {
    private var panel: NSPanel?
    private var returnWork: DispatchWorkItem?

    func fly(from startCenter: NSPoint, to targetPoint: CGPoint, screenTop: CGFloat) {
        returnWork?.cancel()
        let p = panel ?? makePanel()
        let size: CGFloat = 24
        let startOrigin = NSPoint(x: startCenter.x - 4, y: startCenter.y - size + 4)
        let destOrigin = NSPoint(x: targetPoint.x - 3, y: screenTop - targetPoint.y - size + 3)

        if !p.isVisible {
            p.setFrameOrigin(startOrigin)
            p.alphaValue = 1
            p.orderFrontRegardless()
        }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.08 : 0.34
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            p.animator().setFrameOrigin(destOrigin)
        }
        panel = p

        let work = DispatchWorkItem { [weak self] in
            self?.returnHome(to: startCenter)
        }
        returnWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    func returnHome(to homeCenter: NSPoint) {
        returnWork?.cancel()
        guard let p = panel, p.isVisible else { return }
        let dest = NSPoint(x: homeCenter.x - 4, y: homeCenter.y - 20)
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.06 : 0.3
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            p.animator().setFrameOrigin(dest)
            p.animator().alphaValue = 0
        }, completionHandler: {
            p.orderOut(nil)
        })
    }

    func hideNow() {
        returnWork?.cancel()
        panel?.orderOut(nil)
    }

    private func makePanel() -> NSPanel {
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 24, height: 24),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.level = .screenSaver
        p.isOpaque = false
        p.backgroundColor = .clear
        p.ignoresMouseEvents = true
        p.hasShadow = true
        p.sharingType = .none
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        let view = NSView(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
        view.wantsLayer = true
        let shape = CAShapeLayer()
        shape.path = LajiLogoPaths.cursor
        shape.fillColor = NSColor(srgbRed: 0.655, green: 0.545, blue: 0.980, alpha: 1).cgColor
        shape.strokeColor = NSColor.white.cgColor
        shape.lineWidth = 3.2
        shape.lineJoin = .round
        shape.bounds = CGRect(x: 224, y: 226, width: 64, height: 68)
        shape.position = CGPoint(x: 12, y: 12)
        shape.transform = CATransform3DMakeScale(0.32, -0.32, 1)
        view.layer?.addSublayer(shape)
        p.contentView = view
        return p
    }
}

// ---------------------------------------------------------------------------
// 悬浮外观与动画设置面板（右键「外观与动画设置…」打开，所有参数实时生效）
// ---------------------------------------------------------------------------

final class OrbSettingsController: NSObject, NSWindowDelegate {
    static let shared = OrbSettingsController()
    private var panel: NSPanel?

    private var styleSeg: NSSegmentedControl?
    private var sizeSlider: NSSlider?
    private var sizeLabel: NSTextField?
    private var flyCheck: NSButton?
    private var swirlCheck: NSButton?
    private var speedSlider: NSSlider?
    private var speedLabel: NSTextField?
    private var glowCheck: NSButton?
    private var paletteSeg: NSSegmentedControl?
    private var opacitySlider: NSSlider?
    private var opacityLabel: NSTextField?
    private var blurSlider: NSSlider?
    private var blurLabel: NSTextField?

    func show() {
        if panel == nil { buildPanel() }
        syncFromSettings()
        panel?.center()
        panel?.orderFrontRegardless()
        panel?.makeKey()
    }

    private func buildPanel() {
        let w: CGFloat = 340
        let h: CGFloat = 412
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h),
                        styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        p.title = "Laji · 悬浮徽标设置"
        p.level = .floating
        p.isReleasedWhenClosed = false
        p.appearance = NSAppearance(named: .darkAqua)
        p.delegate = self

        let root = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: w, height: h))
        root.material = .hudWindow
        root.blendingMode = .behindWindow
        root.state = .active

        func label(_ text: String, x: CGFloat, y: CGFloat, width: CGFloat = 180, size: CGFloat = 12,
                   weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
            let f = NSTextField(labelWithString: text)
            f.font = .systemFont(ofSize: size, weight: weight)
            f.textColor = color
            f.frame = NSRect(x: x, y: y, width: width, height: 18)
            root.addSubview(f)
            return f
        }

        // 1. 样式切换（新版悬浮球 / 经典控制条）
        _ = label("显示样式", x: 20, y: h - 42, weight: .semibold)
        let seg = NSSegmentedControl(labels: OverlayStyle.allCases.map(\.label), trackingMode: .selectOne,
                                     target: self, action: #selector(styleChanged))
        seg.frame = NSRect(x: 20, y: h - 72, width: w - 40, height: 26)
        root.addSubview(seg)
        styleSeg = seg

        // 2. 徽标大小
        _ = label("徽标大小", x: 20, y: h - 108, weight: .medium)
        sizeLabel = label("60px", x: w - 80, y: h - 108, width: 60, size: 11.5, color: .secondaryLabelColor)
        sizeLabel?.alignment = .right
        let ss = NSSlider(value: 60, minValue: 36, maxValue: 88, target: self, action: #selector(sizeChanged))
        ss.frame = NSRect(x: 20, y: h - 130, width: w - 40, height: 20)
        root.addSubview(ss)
        sizeSlider = ss

        // 3. 动画效果
        _ = label("动画效果", x: 20, y: h - 166, weight: .semibold)
        let fc = NSButton(checkboxWithTitle: "鼠标飞出 / 归位动画", target: self, action: #selector(flyChanged))
        fc.frame = NSRect(x: 20, y: h - 192, width: w - 40, height: 20)
        root.addSubview(fc)
        flyCheck = fc

        let sc = NSButton(checkboxWithTitle: "操作时旋涡缓慢旋转", target: self, action: #selector(swirlChanged))
        sc.frame = NSRect(x: 20, y: h - 216, width: w - 40, height: 20)
        root.addSubview(sc)
        swirlCheck = sc

        _ = label("动画速度", x: 20, y: h - 246)
        speedLabel = label("1.0×", x: w - 80, y: h - 246, width: 60, size: 11.5, color: .secondaryLabelColor)
        speedLabel?.alignment = .right
        let sp = NSSlider(value: 1.0, minValue: 0.4, maxValue: 2.2, target: self, action: #selector(speedChanged))
        sp.frame = NSRect(x: 20, y: h - 266, width: w - 40, height: 20)
        root.addSubview(sp)
        speedSlider = sp

        // 4. 背景流光
        _ = label("背景流光", x: 20, y: h - 300, weight: .semibold)
        let gc = NSButton(checkboxWithTitle: "开启", target: self, action: #selector(glowChanged))
        gc.frame = NSRect(x: w - 76, y: h - 300, width: 56, height: 20)
        root.addSubview(gc)
        glowCheck = gc

        let ps = NSSegmentedControl(labels: OrbPalette.allCases.map(\.label), trackingMode: .selectOne,
                                    target: self, action: #selector(paletteChanged))
        ps.frame = NSRect(x: 20, y: h - 332, width: w - 40, height: 24)
        root.addSubview(ps)
        paletteSeg = ps

        _ = label("亮度", x: 20, y: h - 358, width: 60)
        opacityLabel = label("72%", x: w - 80, y: h - 358, width: 60, size: 11.5, color: .secondaryLabelColor)
        opacityLabel?.alignment = .right
        let os = NSSlider(value: 72, minValue: 20, maxValue: 100, target: self, action: #selector(opacityChanged))
        os.frame = NSRect(x: 68, y: h - 358, width: w - 134, height: 20)
        root.addSubview(os)
        opacitySlider = os

        _ = label("柔和度（预留）", x: 20, y: h - 384, width: 92, color: .tertiaryLabelColor)
        blurLabel = label("无虚化", x: w - 80, y: h - 384, width: 60, size: 11.5, color: .tertiaryLabelColor)
        blurLabel?.alignment = .right
        let bs = NSSlider(value: 10, minValue: 2, maxValue: 24, target: self, action: #selector(blurChanged))
        bs.isEnabled = false
        bs.frame = NSRect(x: 112, y: h - 384, width: w - 178, height: 20)
        root.addSubview(bs)
        blurSlider = bs

        let resetBtn = NSButton(title: "恢复默认", target: self, action: #selector(resetClicked))
        resetBtn.bezelStyle = .rounded
        resetBtn.frame = NSRect(x: w - 104, y: 8, width: 84, height: 22)
        // 放到标题栏下方不挤占滑块，再稍微调整窗口底部间距
        p.setContentSize(NSSize(width: w, height: h + 28))
        root.frame = NSRect(x: 0, y: 0, width: w, height: h + 28)
        for sub in root.subviews {
            sub.frame.origin.y += 28
        }
        resetBtn.frame = NSRect(x: w - 104, y: 8, width: 84, height: 24)
        root.addSubview(resetBtn)

        p.contentView = root
        panel = p
    }

    private func syncFromSettings() {
        let s = OrbSettings.shared
        styleSeg?.selectedSegment = OverlayStyle.allCases.firstIndex(of: s.style) ?? 0
        sizeSlider?.doubleValue = Double(s.size)
        sizeLabel?.stringValue = "\(Int(round(s.size)))px"
        flyCheck?.state = s.flyCursor ? .on : .off
        swirlCheck?.state = s.swirlSpin ? .on : .off
        speedSlider?.doubleValue = s.speed
        speedLabel?.stringValue = String(format: "%.1f×", s.speed)
        glowCheck?.state = s.showGlow ? .on : .off
        paletteSeg?.selectedSegment = OrbPalette.allCases.firstIndex(of: s.palette) ?? 0
        opacitySlider?.doubleValue = s.glowOpacity * 100
        opacityLabel?.stringValue = "\(Int(round(s.glowOpacity * 100)))%"
        blurSlider?.doubleValue = Double(s.glowBlur)
        blurLabel?.stringValue = "无虚化"
    }

    @objc private func styleChanged() {
        let idx = styleSeg?.selectedSegment ?? 0
        OrbSettings.shared.style = OverlayStyle.allCases[max(0, min(OverlayStyle.allCases.count - 1, idx))]
    }
    @objc private func sizeChanged() {
        let v = CGFloat(sizeSlider?.doubleValue ?? 60)
        OrbSettings.shared.size = v
        sizeLabel?.stringValue = "\(Int(round(v)))px"
    }
    @objc private func flyChanged() { OrbSettings.shared.flyCursor = (flyCheck?.state == .on) }
    @objc private func swirlChanged() { OrbSettings.shared.swirlSpin = (swirlCheck?.state == .on) }
    @objc private func speedChanged() {
        let v = speedSlider?.doubleValue ?? 1.0
        OrbSettings.shared.speed = v
        speedLabel?.stringValue = String(format: "%.1f×", v)
    }
    @objc private func glowChanged() { OrbSettings.shared.showGlow = (glowCheck?.state == .on) }
    @objc private func paletteChanged() {
        let idx = paletteSeg?.selectedSegment ?? 0
        OrbSettings.shared.palette = OrbPalette.allCases[max(0, min(OrbPalette.allCases.count - 1, idx))]
    }
    @objc private func opacityChanged() {
        let v = (opacitySlider?.doubleValue ?? 72) / 100.0
        OrbSettings.shared.glowOpacity = v
        opacityLabel?.stringValue = "\(Int(round(v * 100)))%"
    }
    @objc private func blurChanged() {
        let v = CGFloat(blurSlider?.doubleValue ?? 10)
        OrbSettings.shared.glowBlur = v
        blurLabel?.stringValue = "\(Int(round(v)))px"
    }
    @objc private func resetClicked() {
        OrbSettings.shared.resetDefaults()
        syncFromSettings()
    }
}
