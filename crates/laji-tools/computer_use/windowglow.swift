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
              let front = windows.first(where: {
                  ($0[kCGWindowOwnerPID as String] as? pid_t) == pid &&
                  ($0[kCGWindowLayer as String] as? Int) == 0 &&
                  (($0[kCGWindowBounds as String] as? [String: CGFloat])?["Height"] ?? 0) > 48
              }), let id = front[kCGWindowNumber as String] as? CGWindowID,
              window == 0 || window == id,
              let b = front[kCGWindowBounds as String] as? [String: CGFloat],
              let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"],
              w > 48, let top = NSScreen.screens.first?.frame.maxY else {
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
