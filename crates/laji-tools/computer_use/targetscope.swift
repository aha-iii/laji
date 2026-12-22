import Foundation
import CoreFoundation

// Optional process-local restriction for isolated acceptance runs. No JSON
// parameter can set, update or release this binding during the driver lifetime.
struct TestWindowScope {
    let pid: pid_t
    let window: Int
    let title: String

    init?(_ raw: String) {
        let parts = raw.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, let pid = pid_t(parts[0]), pid > 0,
              let window = Int(parts[1]), window > 0,
              !parts[2].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        self.pid = pid
        self.window = window
        title = String(parts[2])
    }

    // Only the driver constructs this observation. It is never decoded from a request.
    struct Observation {
        let pid: pid_t
        let bundle: String
        let window: Int
        let title: String
        let frontmost: Bool
    }

    func boundRequest(_ op: String, _ req: [String:Any],
                      observe: (pid_t) -> Observation?) -> [String:Any]? {
        guard permits(op, req), let live = observe(pid),
              live.pid == pid, live.bundle == "com.google.Chrome",
              live.window == window, live.title == title else { return nil }
        if op == "write", req["action"] as? String == "click_at", !live.frontmost { return nil }
        var bound = req
        bound["pid"] = Int(pid)
        return bound
    }

    var receipt: [String:Any] {
        ["restricted": true, "pid": Int(pid), "window": window]
    }

    func permits(_ op: String, _ req: [String:Any]) -> Bool {
        for (key, expected) in [("pid",Int(pid)), ("frame_pid",Int(pid)), ("frame_window",window), ("window",0)] {
            if let value = req[key] {
                if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() { return false }
                guard String(describing:value) == String(expected) else { return false }
            }
        }
        if let expected = req["expected_window_title"], expected as? String != title { return false }
        if let expected = req["expected_page"] {
            guard let page = expected as? String, !page.isEmpty,
                  page == title || page + " - Google Chrome" == title else { return false }
        }
        if let raw = req["app"] {
            guard let name = raw as? String,
                  ["chrome","google chrome","com.google.chrome",String(pid)].contains(name.lowercased())
            else { return false }
        }
        guard req["force"] as? Bool != true, req["source_binding"] == nil else { return false }
        switch op {
        case "ping", "read", "frame", "get_app": return true
        case "write":
            if req["action"] as? String == "focus" {
                return req["restore_window"] == nil && req["launch"] as? Bool != true
            }
            return req["action"] as? String == "click_at" && req["via"] as? String == "cursor"
                && req["frame_window"] as? Int == window && req["frame_pid"] as? Int == Int(pid)
                && (req["frame_revision"] as? Int ?? -1) >= 0
                && (req["frame_revision"] as? NSNumber).map({ CFGetTypeID($0) != CFBooleanGetTypeID() }) == true
                && (req["expected_button"] as? String)?.isEmpty == false
                && req["expected_window_title"] as? String == title
        default: return false
        }
    }
}

// Never use frontmost order, window size or screen position as a tie-breaker.
func matchingInstances(_ query: String, canonical: String,
                       apps: [(pid_t,String,String)]) -> Set<pid_t> {
    let names = Set([query.lowercased(), canonical.lowercased()])
    return Set(apps.compactMap { pid, name, bundle in
        names.contains(name.lowercased()) || names.contains(bundle.lowercased()) ? pid : nil
    })
}
