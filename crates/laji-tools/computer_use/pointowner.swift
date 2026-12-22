import Foundation
import CoreGraphics

enum PointOwnerError: String, Error {
    case overlay = "CU_POINT_OVERLAY"
    case window = "CU_POINT_WINDOW"
    case owner = "CU_POINT_OWNER"
}

// CG lists front-to-back, including non-interactive overlays. AX determines who
// receives the hit, but a PID match alone never identifies a bound document.
func resolvePointOwner(_ list: [[String: Any]], at point: CGPoint, excluding selfPid: pid_t,
                       expectedWindow: Int?, systemHit: () -> pid_t?) throws -> pid_t {
    var receiver: pid_t?
    for w in list {
        guard let owner = w[kCGWindowOwnerPID as String] as? pid_t, owner != selfPid,
              (w[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
              let b = w[kCGWindowBounds as String] as? [String: CGFloat],
              let x = b["X"], let y = b["Y"], let width = b["Width"], let height = b["Height"],
              width > 8, height > 8,
              CGRect(x:x, y:y, width:width, height:height).contains(point) else { continue }
        let id = w[kCGWindowNumber as String] as? Int
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        if layer != 0 || w[kCGWindowOwnerName as String] as? String == "Dock" {
            if receiver == nil { receiver = systemHit() }
            guard let actual = receiver, actual > 0 else { throw PointOwnerError.overlay }
            if expectedWindow == nil { return actual }
            // A bound panel can itself be nonzero-layer. Otherwise require a
            // matching document beneath the overlay, never a deeper normal window.
            if id != expectedWindow {
                // AX cannot distinguish two panels belonging to the same receiver by PID.
                guard actual != owner else { throw PointOwnerError.overlay }
                continue
            }
        }
        if let actual = receiver, actual != owner { throw PointOwnerError.overlay }
        if let expected = expectedWindow, id != expected { throw PointOwnerError.window }
        return owner
    }
    throw PointOwnerError.owner
}
