import Foundation

/// stdin 串行处理请求，控制条在主线程上随时打断当前请求。
/// 暂停后即使很快继续，已被打断的输入也不能再发剩余字符。
final class DesktopControl {
    static let shared = DesktopControl()

    enum State: String { case running, paused, stopped }

    struct Target: Equatable {
        let run: String
        let task: String?

        init(runID: String?, taskID: String?) {
            task = taskID
            if let runID, !runID.isEmpty { run = "run:" + runID }
            else if let taskID { run = "task:" + taskID }
            else { run = "local" }
        }
    }

    private let lock = NSLock()
    private var current: Target?
    // Keep the last active run between JSONL requests, even without AppKit.
    private var escapeTarget: Target?
    private var firstEscape: UInt64?
    private var interrupted = false
    private var stopOnInput = false
    private var stopped = Set<String>()
    private var paused = Set<String>()
    // One serial input lane. A user intervention invalidates every frame
    // captured before it, including during a model request between commands.
    private var epoch = 0
    var revision: Int {
        lock.lock()
        defer { lock.unlock() }
        return epoch
    }

    func checkRevision(_ args: [String: Any]) throws {
        guard let expected = args["frame_revision"] as? Int else { return }
        guard expected == revision else {
            throw DriverError("CU_FRAME_REVISION 控制状态已变化，请重新观察窗口。", code: "E_REOBSERVE")
        }
    }

    private func stateLocked(_ target: Target) -> State {
        if stopped.contains(target.run) { return .stopped }
        if paused.contains(target.run) { return .paused }
        return .running
    }

    func state(_ target: Target) -> State {
        lock.lock()
        defer { lock.unlock() }
        return stateLocked(target)
    }

    func rejectStopped(_ target: Target) throws {
        lock.lock()
        defer { lock.unlock() }
        if stopped.contains(target.run) { try requireRunning(target) }
    }

    func begin(_ target: Target) throws {
        lock.lock()
        defer { lock.unlock() }
        try requireRunning(target)
        if current != nil && interrupted {
            throw DriverError("当前队列已中断，不能继续。", code: "E_INTERRUPTED")
        }
        if escapeTarget != target { firstEscape = nil }
        escapeTarget = target
        current = target
        interrupted = false
    }

    func endRun(_ run: String) {
        lock.lock()
        defer { lock.unlock() }
        if escapeTarget?.run == run { escapeTarget = nil; firstEscape = nil }
    }

    // Called on the event-tap thread. Commit the stop before scheduling UI work.
    func escape(at timestamp: UInt64) -> Target? {
        lock.lock()
        defer { lock.unlock() }
        guard let target = escapeTarget, !stopped.contains(target.run) else { return nil }
        guard let last = firstEscape, timestamp > last, timestamp - last <= 800_000_000 else {
            firstEscape = timestamp
            return nil
        }
        firstEscape = nil
        stopped.insert(target.run)
        paused.remove(target.run)
        epoch &+= 1
        if current?.run == target.run { interrupted = true }
        return target
    }

    func armTakeover() {
        lock.lock()
        stopOnInput = true
        lock.unlock()
    }

    func humanInput() {
        guard readDesktopPreferences().takeoverOnInput else { return }
        lock.lock()
        if stopOnInput { interrupted = true; epoch &+= 1 }
        lock.unlock()
    }

    func finish() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let active = current != nil
        current = nil
        stopOnInput = false
        return active
    }

    func set(_ state: State, for target: Target) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped.contains(target.run) else { return }
        if stateLocked(target) != state { epoch &+= 1 }
        if state != .running, current?.run == target.run { interrupted = true }
        if state == .paused { paused.insert(target.run) }
        else { paused.remove(target.run) }
        if state == .stopped { stopped.insert(target.run) }
    }

    func pauseActive() {
        lock.lock()
        epoch &+= 1
        defer { lock.unlock() }
        if let current {
            interrupted = true
            if current.task == nil { paused.insert(current.run) }
        }
    }

    func interruptTask(_ id: String) {
        lock.lock()
        epoch &+= 1
        if current?.task == id { interrupted = true }
        lock.unlock()
    }

    private func requireRunning(_ target: Target) throws {
        switch stateLocked(target) {
        case .running: return
        case .paused:
            throw DriverError("用户已暂停桌面操作。等待用户继续，再重新查看窗口。", code: "E_USER_PAUSED")
        case .stopped:
            throw DriverError("用户已停止本轮桌面操作。不要重试。", code: "E_USER_STOPPED")
        }
    }

    func check() throws {
        lock.lock()
        defer { lock.unlock() }
        guard let current else { return }
        try requireRunning(current)
        if interrupted {
            throw DriverError("操作已被打断，可能已部分执行。重新读取窗口后再决定下一步。", code: "E_INTERRUPTED")
        }
    }
}

/// 仅从串行的驱动输入线程调用。任务坞、工具调用和命令行共用同一个派发检查。
func beginDesktopAction(_ args: [String: Any], pid: pid_t, app: String, action: String,
                        taskID: String? = nil) throws {
    let task = taskID ?? TaskRegistry.shared.task(forPid: pid)?.id
    let target = DesktopControl.Target(runID: args["run_id"] as? String, taskID: task)
    try DesktopControl.shared.begin(target)
    try DesktopControl.shared.checkRevision(args)
    if let task {
        guard let state = TaskRegistry.shared.task(id: task) else {
            throw DriverError("桌面任务已停止。", code: "E_TASK_STOPPED")
        }
        if state.humanTakeover { throw DriverError("用户正在接管。", code: "E_HUMAN_TAKEOVER") }
        if state.status == .paused { throw DriverError("桌面任务已暂停。", code: "E_TASK_PAUSED") }
    }
    if Indicator.started {
        let op = (args["op"] as? String ?? "").lowercased()
        let reading = ["read", "watch", "screenshot", "screen", "frame"].contains(op)
            || (op == "cdp" && args["action"] as? String == "read")
        Indicator.shared.note(target: target, pid: pid, app: app, action: action, observing: reading)
    }
}
