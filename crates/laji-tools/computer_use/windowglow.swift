import AppKit
import QuartzCore

/// A separate, non-activating surface keeps the effect out of window captures.
final class WindowGlow {
    enum Mode {
        case acting, observing, waiting
        var colors: [CGColor] {
            let stops: [Int]
            switch self {
            case .acting: stops = [0x72FAD0, 0x35C9FF, 0x628AFF, 0x44EADA, 0xA4FFE0, 0x36BAFF]
            case .observing: stops = [0xA89AFF, 0x799EFF, 0xD399FF, 0x9284FF, 0x79C6FF, 0xC791FF]
            case .waiting: stops = [0xFFC260, 0xFF9851, 0xFFE0A3, 0xFFB65A, 0xFF925E, 0xFFE399]
            }
            return (stops + [stops[0]]).map { rgb in
                NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                        blue: CGFloat(rgb & 255) / 255, alpha: 1).cgColor
            }
        }
    }

    private let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: false)
    private let surface = CALayer()
    private let gradient = CAGradientLayer()
    private let stroke = CAShapeLayer()
    private var timer: Timer?
    private var pid: pid_t = 0
    private var window: CGWindowID = 0
    private var mode: Mode?
    private var fading = false
    private var capturing = false

    init() {
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = true
        panel.hasShadow = false
        panel.sharingType = .none
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let view = NSView()
        view.wantsLayer = true
        view.layer?.addSublayer(surface)
        panel.contentView = view
        surface.masksToBounds = true
        surface.addSublayer(gradient)
        gradient.type = .conic
        gradient.startPoint = CGPoint(x: 0.5, y: 0.5)
        gradient.endPoint = CGPoint(x: 0.5, y: 1)
        stroke.fillColor = nil
        stroke.strokeColor = NSColor.white.cgColor
        stroke.lineWidth = 2
        stroke.shadowColor = NSColor.white.cgColor
        stroke.shadowOffset = .zero
        stroke.shadowOpacity = 1
        stroke.shadowRadius = 5
        surface.mask = stroke
        let sweep = CABasicAnimation(keyPath: "transform.rotation.z")
        sweep.fromValue = 0
        sweep.toValue = -2 * Double.pi
        sweep.duration = 9
        sweep.repeatCount = .infinity
        gradient.add(sweep, forKey: "sweep")
    }

    func track(pid: pid_t, window: CGWindowID, mode: Mode) {
        guard pid > 0 else { hide(); return }
        self.pid = pid
        self.window = window
        fading = false
        if self.mode != mode {
            self.mode = mode
            gradient.colors = mode.colors
            gradient.removeAnimation(forKey: "pulse")
            if mode != .acting {
                let pulse = CABasicAnimation(keyPath: "opacity")
                pulse.fromValue = 0.67
                pulse.toValue = 0.97
                pulse.autoreverses = true
                pulse.duration = 1.57
                pulse.repeatCount = .infinity
                gradient.add(pulse, forKey: "pulse")
            }
        }
        if timer == nil {
            let update = Timer(timeInterval: 1.0 / 25, repeats: true) { [weak self] _ in self?.tick() }
            RunLoop.main.add(update, forMode: .common)
            timer = update
        }
        tick()
    }

    func hide() { fading = true }

    func setCapturing(_ value: Bool) {
        capturing = value
        if value { panel.orderOut(nil) }
    }

    private func tick() {
        if fading {
            panel.alphaValue = max(0, panel.alphaValue - 0.18)
            if !panel.isVisible || panel.alphaValue == 0 {
                timer?.invalidate()
                timer = nil
                panel.orderOut(nil)
            }
            return
        }
        guard !capturing, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                        kCGNullWindowID) as? [[String: Any]],
              let targetIndex = windows.firstIndex(where: {
                  ($0[kCGWindowOwnerPID as String] as? pid_t) == pid &&
                  ($0[kCGWindowLayer as String] as? Int) == 0 &&
                  (($0[kCGWindowBounds as String] as? [String: CGFloat])?["Height"] ?? 0) > 48 &&
                  (($0[kCGWindowBounds as String] as? [String: CGFloat])?["Width"] ?? 0) > 48 &&
                  (window == 0 || ($0[kCGWindowNumber as String] as? CGWindowID) == window)
              }),
              let front = windows[targetIndex] as [String: Any]?,
              let id = front[kCGWindowNumber as String] as? CGWindowID,
              let b = front[kCGWindowBounds as String] as? [String: CGFloat],
              let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"],
              w > 48, let top = NSScreen.screens.first?.frame.maxY else {
            panel.orderOut(nil)
            return
        }
        let targetRect = CGRect(x: x, y: y, width: w, height: h)
        // CGWindowListCopyWindowInfo is ordered front-to-back. If another app's visible
        // normal window sits above the target and overlaps it meaningfully, hide the glow
        // so the floating overlay never frames an unrelated foreground window.
        let occluded = windows[..<targetIndex].contains { info in
            guard let owner = info[kCGWindowOwnerPID as String] as? pid_t, owner != pid,
                  let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                  let alpha = info[kCGWindowAlpha as String] as? Double ?? Optional(1.0), alpha > 0.05,
                  let ob = info[kCGWindowBounds as String] as? [String: CGFloat],
                  let ox = ob["X"], let oy = ob["Y"], let ow = ob["Width"], let oh = ob["Height"],
                  ow > 48, oh > 48 else {
                return false
            }
            let hit = targetRect.intersection(CGRect(x: ox, y: oy, width: ow, height: oh))
            guard !hit.isNull else { return false }
            let targetArea = max(1, targetRect.width * targetRect.height)
            return (hit.width * hit.height) / targetArea > 0.25
        }
        if occluded {
            panel.orderOut(nil)
            return
        }
        window = id
        let frame = CGRect(x: x, y: top-y-h, width: w, height: h)
        if panel.frame != frame {
            panel.setFrame(frame, display: false)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let radius: CGFloat = panel.screen?.frame == frame ? 0 : 10
            surface.frame = CGRect(origin: .zero, size: frame.size)
            surface.cornerRadius = radius
            stroke.frame = surface.bounds
            stroke.contentsScale = panel.backingScaleFactor
            stroke.path = CGPath(roundedRect: surface.bounds.insetBy(dx: 1, dy: 1),
                                 cornerWidth: max(0, radius-1), cornerHeight: max(0, radius-1), transform: nil)
            let side = hypot(w,h) + 2
            gradient.bounds = CGRect(x: 0, y: 0, width: side, height: side)
            gradient.position = CGPoint(x: w/2, y: h/2)
            CATransaction.commit()
        }
        if !panel.isVisible {
            panel.alphaValue = 0
            panel.orderFrontRegardless()
        }
        panel.alphaValue = min(1, panel.alphaValue + 0.24)
    }
}

/// Non-activating, click-through, capture-excluded click ripple & AX target highlight.
final class ActionRipple {
    static let shared = ActionRipple()

    private var panel: NSPanel?
    private let hostLayer = CALayer()
    private var hideWork: DispatchWorkItem?

    private init() {}

    private func ensurePanel() -> NSPanel {
        if let existing = panel { return existing }
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.level = .statusBar
        p.hidesOnDeactivate = false
        p.ignoresMouseEvents = true
        p.hasShadow = false
        p.sharingType = .none
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        let view = NSView()
        view.wantsLayer = true
        view.layer?.addSublayer(hostLayer)
        p.contentView = view
        panel = p
        return p
    }

    func pulse(at cgPoint: CGPoint, button: String = "left") {
        guard Indicator.started, readDesktopPreferences().showRipple else { return }
        DispatchQueue.main.async { [weak self] in
            self?.showPulse(at: cgPoint, button: button)
        }
    }

    func highlight(rect cgRect: CGRect) {
        guard Indicator.started, readDesktopPreferences().showRipple else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if cgRect.width < 8 || cgRect.height < 8 || cgRect.width > 640 || cgRect.height > 320 {
                self.showPulse(at: CGPoint(x: cgRect.midX, y: cgRect.midY), button: "ax")
                return
            }
            self.showHighlight(rect: cgRect)
        }
    }

    private func showPulse(at cgPoint: CGPoint, button: String) {
        guard let top = NSScreen.screens.first?.frame.maxY else { return }
        let size: CGFloat = 68
        let appKitY = top - cgPoint.y
        let frame = CGRect(x: cgPoint.x - size / 2, y: appKitY - size / 2, width: size, height: size)
        let color = button == "right"
            ? NSColor(srgbRed: 0.66, green: 0.60, blue: 1.0, alpha: 1).cgColor
            : NSColor(srgbRed: 0.27, green: 0.92, blue: 0.85, alpha: 1).cgColor

        preparePanel(frame: frame)

        let ring = CAShapeLayer()
        ring.frame = CGRect(origin: .zero, size: frame.size)
        let center = CGPoint(x: size / 2, y: size / 2)
        ring.path = CGPath(ellipseIn: CGRect(x: center.x - 16, y: center.y - 16, width: 32, height: 32), transform: nil)
        ring.fillColor = NSColor(cgColor: color)?.withAlphaComponent(0.16).cgColor
        ring.strokeColor = color
        ring.lineWidth = 2.2
        ring.shadowColor = color
        ring.shadowRadius = 6
        ring.shadowOpacity = 0.85
        ring.shadowOffset = .zero
        hostLayer.addSublayer(ring)

        let dot = CAShapeLayer()
        dot.frame = ring.frame
        dot.path = CGPath(ellipseIn: CGRect(x: center.x - 4, y: center.y - 4, width: 8, height: 8), transform: nil)
        dot.fillColor = NSColor.white.cgColor
        hostLayer.addSublayer(dot)

        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.35
        scale.toValue = 1.65
        scale.duration = 0.38
        scale.timingFunction = CAMediaTimingFunction(name: .easeOut)
        scale.fillMode = .forwards
        scale.isRemovedOnCompletion = false

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.95
        fade.toValue = 0.0
        fade.duration = 0.38
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        fade.fillMode = .forwards
        fade.isRemovedOnCompletion = false

        ring.add(scale, forKey: "scale")
        ring.add(fade, forKey: "fade")
        dot.add(fade, forKey: "fade")
        scheduleHide(after: 0.40)
    }

    private func showHighlight(rect cgRect: CGRect) {
        guard let top = NSScreen.screens.first?.frame.maxY else { return }
        let pad: CGFloat = 6
        let appKitY = top - cgRect.origin.y - cgRect.height
        let frame = CGRect(
            x: cgRect.origin.x - pad,
            y: appKitY - pad,
            width: cgRect.width + pad * 2,
            height: cgRect.height + pad * 2
        )
        let color = NSColor(srgbRed: 0.27, green: 0.92, blue: 0.85, alpha: 1).cgColor

        preparePanel(frame: frame)

        let box = CAShapeLayer()
        box.frame = CGRect(origin: .zero, size: frame.size)
        box.path = CGPath(
            roundedRect: box.bounds.insetBy(dx: pad, dy: pad),
            cornerWidth: 7,
            cornerHeight: 7,
            transform: nil
        )
        box.fillColor = NSColor(cgColor: color)?.withAlphaComponent(0.14).cgColor
        box.strokeColor = color
        box.lineWidth = 2.0
        box.shadowColor = color
        box.shadowRadius = 6
        box.shadowOpacity = 0.8
        box.shadowOffset = .zero
        hostLayer.addSublayer(box)

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1.0
        fade.toValue = 0.0
        fade.duration = 0.42
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        fade.fillMode = .forwards
        fade.isRemovedOnCompletion = false
        box.add(fade, forKey: "fade")
        scheduleHide(after: 0.44)
    }

    private func preparePanel(frame: CGRect) {
        let p = ensurePanel()
        hideWork?.cancel()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        hostLayer.sublayers?.forEach { $0.removeFromSuperlayer() }
        p.setFrame(frame, display: false)
        hostLayer.frame = CGRect(origin: .zero, size: frame.size)
        CATransaction.commit()
        p.orderFrontRegardless()
    }

    private func scheduleHide(after delay: TimeInterval) {
        let work = DispatchWorkItem { [weak self] in
            self?.hostLayer.sublayers?.forEach { $0.removeFromSuperlayer() }
            self?.panel?.orderOut(nil)
        }
        hideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
}
