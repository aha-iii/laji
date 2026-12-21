// policy.swift —— R2-B：打扰策略三档（契约 2.4）+ UI 单实例互斥锁。
//
// 三档语义：
//   none   ：不弹坞、不弹徽标、不发通知、不动光标；只有退出才结束。
//   notify ：只允许坞 + 菜单栏 + 行内提示，全部不抢焦点（默认档）。
//   allow  ：允许抬窗与真光标（演示用）；从 allow 切回低档位需要一次显式点击。
//
// 持久化：~/.laji/cu.json（不存在则创建）；环境变量 LAJI_CU_DISTURB 覆盖文件值；
// 文件 / 环境变量里的非法值回落默认 notify。菜单勾选即时生效（改内存 + 落盘，不重启）。
//
// 驱动侧挂钩说明：本棒写权不含 helper.swift / taskcore.swift，因此这里只提供纯判定
// `PolicyGate.check(...)` 与档位门控属性；helper 的 opWrite（focus/activate、
// via=cursor、keyboard_policy=activate）与 taskcore 的 BadgeOverlay.show() 在接入点
// 各加一行 `PolicyGate.check(...)` / `guard FocusPolicy.shared.canShowBadge` 即可，
// 具体位置见 docs/internal/computer-use/cu-round2.part-B.md 第 4 节。

import Foundation
import AppKit

// ---------------------------------------------------------------------------
// 档位枚举（契约 2.4，类型名 / 原始值不得改）
// ---------------------------------------------------------------------------

enum DisturbLevel: String {
    case none, notify, allow

    /// 非法值回落默认档。
    static let fallback: DisturbLevel = .notify

    /// 宽松解析：大小写 / 首尾空白不敏感；解析不出来返回 nil（由调用方回落默认）。
    init?(loose raw: String?) {
        guard let s = raw?.lowercased().trimmingCharacters(in: .whitespacesAndNewlines),
              !s.isEmpty,
              let v = DisturbLevel(rawValue: s) else { return nil }
        self = v
    }
}

/// 单个 app 的审批决策：once 本次放行不持久化；always 进白名单；denied 拒绝。
enum ApprovalDecision: String {
    case once, always, denied
}

// ---------------------------------------------------------------------------
// 配置文件读写
// ---------------------------------------------------------------------------

enum PolicyConfig {
    static let envKey = "LAJI_CU_DISTURB"
    /// 徽标只允许画在任务虚拟屏内（主屏永不绘制）；默认开。
    static let defaultBadgeOnTaskDisplay = true
    /// 人接管暂停：默认关——人和 agent 各干各的，不互相打断。
    /// 想要「人一动就暂停」的老行为，文件里写 `"pause_on_human": true`，
    /// 或环境变量 `LAJI_CU_PAUSE_ON_HUMAN=1`。
    static let pauseEnvKey = "LAJI_CU_PAUSE_ON_HUMAN"
    static let defaultPauseOnHuman = false

    static func defaultURL() -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent(".laji/cu.json", isDirectory: false)
    }

    struct FileRow {
        let level: DisturbLevel?
        let levelRaw: String?
        let levelInvalid: Bool
        /// 徽标开关；文件缺字段时取默认 true。
        let badgeOnTaskDisplay: Bool
        /// 人接管暂停；文件缺字段时取默认 false（不暂停）。
        let pauseOnHuman: Bool
        /// app 审批白名单：key=bundle 或 app 名，value=always/denied；once 不落盘。
        let approvals: [String: String]
    }

    /// 读配置文件；文件不存在 / 损坏 / 缺档位字段时 level 为 nil（按缺省处理，不算非法值）。
    static func read(at url: URL) -> FileRow {
        guard let data = try? Data(contentsOf: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return FileRow(level: nil, levelRaw: nil, levelInvalid: false,
                           badgeOnTaskDisplay: defaultBadgeOnTaskDisplay,
                           pauseOnHuman: defaultPauseOnHuman, approvals: [:])
        }
        let raw = json["disturb"] as? String
        let level = DisturbLevel(loose: raw)
        let badge: Bool
        if let b = json["badge_on_task_display"] as? Bool { badge = b }
        else if let n = json["badge_on_task_display"] as? Int { badge = n != 0 }
        else { badge = defaultBadgeOnTaskDisplay }
        let approvals = (json["approvals"] as? [String: String]) ?? [:]
        let pause: Bool
        if let b = json["pause_on_human"] as? Bool { pause = b }
        else if let n = json["pause_on_human"] as? Int { pause = n != 0 }
        else { pause = defaultPauseOnHuman }
        return FileRow(level: level, levelRaw: raw,
                        levelInvalid: raw != nil && level == nil,
                        badgeOnTaskDisplay: badge, pauseOnHuman: pause, approvals: approvals)
    }

    /// 原子落盘：先写临时文件再 rename，避免半截 JSON。
    static func write(level: DisturbLevel, badgeOnTaskDisplay: Bool,
                      pauseOnHuman: Bool = PolicyConfig.defaultPauseOnHuman,
                      approvals: [String: String] = [:], at url: URL) {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var row: [String: Any] = [
            "disturb": level.rawValue,
            "badge_on_task_display": badgeOnTaskDisplay,
            "pause_on_human": pauseOnHuman,
            "updatedAt": TaskState.iso(Date()),
        ]
        if !approvals.isEmpty { row["approvals"] = approvals }
        guard let data = try? JSONSerialization.data(withJSONObject: row, options: [.prettyPrinted, .sortedKeys]) else { return }
        let tmp = url.appendingPathExtension("tmp")
        do {
            try data.write(to: tmp, options: .atomic)
            _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
        } catch {
            NSLog("[policy] 落盘失败 %@: %@", url.path, "\(error)")
            try? FileManager.default.removeItem(at: tmp)
        }
    }
}

// ---------------------------------------------------------------------------
// FocusPolicy：档位单例 + 门控属性 + 观察者（菜单 / 坞 / 徽标订阅档位变化）。
// ---------------------------------------------------------------------------

final class FocusPolicy {
    static let shared = FocusPolicy(
        configURL: PolicyConfig.defaultURL(),
        env: { ProcessInfo.processInfo.environment[PolicyConfig.envKey] }
    )

    private let lock = NSLock()
    private var _level: DisturbLevel = .fallback
    private var _badgeOnTaskDisplay = PolicyConfig.defaultBadgeOnTaskDisplay
    private var _pauseOnHuman = PolicyConfig.defaultPauseOnHuman
    private var _approvals: [String: ApprovalDecision] = [:]
    private var _lastMtime: Date?
    private let configURL: URL
    private let envProvider: () -> String?
    private var observers: [UUID: (DisturbLevel) -> Void] = [:]

    /// 最近一次 reload 的诊断信息（自测 / 日志用，不参与门控）。
    private(set) var lastDiagnostics: [String: Any] = [:]

    init(configURL: URL, env: @escaping () -> String?) {
        self.configURL = configURL
        self.envProvider = env
        reload()
    }

    /// 宽松解析布尔：1/true/on/yes 与 0/false/off/no；其他返回 nil 由调用方回落。
    static func parseBool(_ raw: String?) -> Bool? {
        guard let s = raw?.lowercased().trimmingCharacters(in: .whitespacesAndNewlines),
              !s.isEmpty else { return nil }
        switch s {
        case "1", "true", "on", "yes", "y": return true
        case "0", "false", "off", "no", "n": return false
        default: return nil
        }
    }

    // MARK: 门控属性（契约 2.4）

    /// 允许抬窗 / 抢前台（focus / activate / keyboard_policy=activate）。
    var canActivate: Bool { level == .allow }
    /// 允许移动真实光标（via=cursor / 全局鼠标事件）。
    var canMoveCursor: Bool { level == .allow }
    /// 允许画坞 / 菜单栏 / 行内提示等非激活浮层。
    var canShowPanel: Bool { level != .none }
    /// 监视器坞显隐。
    var canShowDock: Bool { level != .none }
    /// 任务窗口徽标显隐：none 档强制不画；notify/allow 下再受 `badge_on_task_display` 配置控制。
    /// 口径：徽标只存在于任务虚拟屏内，主屏永不绘制。
    var canShowBadge: Bool {
        level != .none && badgeOnTaskDisplay
    }
    /// 徽标配置项（只作用于任务屏内徽标，不影响坞 / 菜单栏）。
    var badgeOnTaskDisplay: Bool {
        lock.lock(); defer { lock.unlock() }
        return _badgeOnTaskDisplay
    }

    /// 人接管暂停开关：默认 false（人操作不打断 agent，write 不会被拦）。
    /// true 时恢复旧行为：人一动鼠标/键盘就 paused，write 回 user_took_over。
    var pauseOnHuman: Bool {
        lock.lock(); defer { lock.unlock() }
        return _pauseOnHuman
    }

    // MARK: app 审批白名单

    /// 若 `~/.laji/cu.json` 在磁盘上被设置页修改过，即时重新加载审批列表。
    private func refreshApprovalsIfChanged() {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: configURL.path)[.modificationDate]) as? Date
        lock.lock()
        let unchanged = (mtime == _lastMtime)
        lock.unlock()
        if unchanged { return }
        let file = PolicyConfig.read(at: configURL)
        lock.lock()
        _approvals = file.approvals.compactMapValues { ApprovalDecision(rawValue: $0) }
        _lastMtime = mtime
        lock.unlock()
    }

    /// 读某个 app 的已存决策；未审批返回 nil（once 不入库，读不到）。
    func approval(forKey key: String) -> ApprovalDecision? {
        refreshApprovalsIfChanged()
        lock.lock(); defer { lock.unlock() }
        return _approvals[key]
    }

    /// 已进「总是允许」白名单的 key 列表（齿轮里展示 / 删除用）。
    var approvalWhitelist: [String] {
        refreshApprovalsIfChanged()
        lock.lock(); defer { lock.unlock() }
        return _approvals.filter { $0.value == .always }.map { $0.key }.sorted()
    }

    /// 记一次决策：always 落盘白名单；denied 落盘拒绝；once 只本次放行，不写配置。
    func setApproval(_ decision: ApprovalDecision, forKey key: String) {
        lock.lock()
        switch decision {
        case .always: _approvals[key] = .always
        case .denied: _approvals[key] = .denied
        case .once: _approvals.removeValue(forKey: key)
        }
        let snapshot = approvalsSnapshot()
        let level = _level, badge = _badgeOnTaskDisplay, pause = _pauseOnHuman
        lock.unlock()
        PolicyConfig.write(level: level, badgeOnTaskDisplay: badge, pauseOnHuman: pause,
                           approvals: snapshot, at: configURL)
    }

    /// 从白名单 / 拒绝名单里移除该 app（下次操作重新弹审批）。
    func removeApproval(forKey key: String) {
        lock.lock()
        _approvals.removeValue(forKey: key)
        let snapshot = approvalsSnapshot()
        let level = _level, badge = _badgeOnTaskDisplay, pause = _pauseOnHuman
        lock.unlock()
        PolicyConfig.write(level: level, badgeOnTaskDisplay: badge, pauseOnHuman: pause,
                           approvals: snapshot, at: configURL)
    }

    private func approvalsSnapshot() -> [String: String] {
        _approvals.mapValues { $0.rawValue }
    }

    var level: DisturbLevel {
        lock.lock(); defer { lock.unlock() }
        return _level
    }

    // MARK: 加载 / 落盘

    /// 重新读文件 + 环境变量覆盖；非法值回落默认。返回诊断字典供自测打印。
    @discardableResult
    func reload() -> [String: Any] {
        let file = PolicyConfig.read(at: configURL)
        let envRaw = envProvider()
        let envLevel = DisturbLevel(loose: envRaw)

        var resolved: DisturbLevel
        var source: String
        if envLevel != nil {
            resolved = envLevel!
            source = "env"
        } else if let fileLevel = file.level {
            resolved = fileLevel
            source = "file"
        } else {
            resolved = .fallback
            source = "default"
        }

        let invalid: Bool
        if envRaw != nil && envLevel == nil { invalid = true }
        else if file.levelInvalid { invalid = true }
        else { invalid = false }

        // 环境变量优先于文件；两者都没给就走默认（false，不暂停）。
        let envPause = Self.parseBool(ProcessInfo.processInfo.environment[PolicyConfig.pauseEnvKey])
        let resolvedPause = envPause ?? file.pauseOnHuman

        let mtime = (try? FileManager.default.attributesOfItem(atPath: configURL.path)[.modificationDate]) as? Date
        lock.lock()
        _level = resolved
        _badgeOnTaskDisplay = file.badgeOnTaskDisplay
        _pauseOnHuman = resolvedPause
        _approvals = file.approvals.compactMapValues { ApprovalDecision(rawValue: $0) }
        _lastMtime = mtime
        lock.unlock()

        lastDiagnostics = [
            "resolved": resolved.rawValue,
            "source": source,
            "fileRaw": file.levelRaw ?? NSNull(),
            "envRaw": envRaw ?? NSNull(),
            "invalid": invalid,
            "badgeOnTaskDisplay": file.badgeOnTaskDisplay,
            "pauseOnHuman": resolvedPause,
            "configURL": configURL.path,
        ]
        NSLog("[policy] reload resolved=%@ source=%@ invalid=%@ badge=%@ pauseOnHuman=%@",
              resolved.rawValue, source, invalid ? "true" : "false",
              file.badgeOnTaskDisplay ? "on" : "off", resolvedPause ? "on" : "off")
        notify(resolved)
        return lastDiagnostics
    }

    /// 菜单勾选即时生效：改内存 + 落盘，不重启。
    /// - Parameter persist: false 时只改内存（自测 / 临时覆盖用）。
    func setLevel(_ newValue: DisturbLevel, persist: Bool = true) {
        lock.lock()
        _level = newValue
        let badge = _badgeOnTaskDisplay, pause = _pauseOnHuman
        lock.unlock()
        if persist { PolicyConfig.write(level: newValue, badgeOnTaskDisplay: badge, pauseOnHuman: pause, at: configURL) }
        // 同步刷新诊断：status / policy status 读到的来源与当前内存档位一致。
        lastDiagnostics = [
            "resolved": newValue.rawValue,
            "source": persist ? "file" : "memory",
            "fileRaw": newValue.rawValue,
            "envRaw": envProvider() ?? NSNull(),
            "invalid": false,
            "badgeOnTaskDisplay": badge,
            "configURL": configURL.path,
        ]
        NSLog("[policy] setLevel=%@ persist=%@", newValue.rawValue, persist ? "true" : "false")
        notify(newValue)
    }

    /// 切换任务屏内徽标开关；none 档下读回恒为不画（canShowBadge 强制 false）。
    func setBadgeOnTaskDisplay(_ on: Bool, persist: Bool = true) {
        lock.lock()
        _badgeOnTaskDisplay = on
        let level = _level, pause = _pauseOnHuman
        lock.unlock()
        if persist { PolicyConfig.write(level: level, badgeOnTaskDisplay: on, pauseOnHuman: pause, at: configURL) }
        NSLog("[policy] setBadgeOnTaskDisplay=%@ persist=%@", on ? "on" : "off", persist ? "true" : "false")
        notify(level)
    }

    /// 切换「人接管暂停」：false（默认）时人操作不拦，true 时人一动就 paused。
    /// 环境变量给了值就以环境变量为准，不回写文件（否则会把临时覆盖写死）。
    func setPauseOnHuman(_ on: Bool, persist: Bool = true) {
        lock.lock()
        _pauseOnHuman = on
        let level = _level, badge = _badgeOnTaskDisplay
        let approvals = approvalsSnapshot()
        lock.unlock()
        let envPinned = Self.parseBool(ProcessInfo.processInfo.environment[PolicyConfig.pauseEnvKey]) != nil
        if persist && !envPinned {
            PolicyConfig.write(level: level, badgeOnTaskDisplay: badge, pauseOnHuman: on,
                               approvals: approvals, at: configURL)
        }
        NSLog("[policy] setPauseOnHuman=%@ persist=%@ envPinned=%@",
              on ? "on" : "off", persist ? "true" : "false", envPinned ? "true" : "false")
    }

    // MARK: 观察者

    func observe(_ cb: @escaping (DisturbLevel) -> Void) -> UUID {
        lock.lock()
        let id = UUID()
        observers[id] = cb
        lock.unlock()
        cb(level)
        return id
    }

    func removeObserver(_ id: UUID) {
        lock.lock(); observers.removeValue(forKey: id); lock.unlock()
    }

    private func notify(_ level: DisturbLevel) {
        lock.lock()
        let cbs = Array(observers.values)
        lock.unlock()
        for cb in cbs { cb(level) }
    }
}

// ---------------------------------------------------------------------------
// 驱动侧挂钩点（包装层）：需要前台 / 真光标的动作在这里统一过闸。
//
// 现状：helper.swift 本棒不可改，opWrite 内的 focus/activate、via=cursor、
// keyboard_policy=activate 尚未调用本闸；这里把判定写成纯函数，接入点各加一行即可
// （位置见 part-B 报告第 4 节）。新写的 UI 路径与后续棒次一律先走这里。
// ---------------------------------------------------------------------------

enum PolicyGate {
    /// 按当前档位判定动作是否放行；不满足档位抛 `E_FOCUS_REQUIRED`（契约错误表）。
    /// 错误 payload 带当前档位、所需档位与切换方式，不抛裸英文错误码。
    /// - Parameters:
    ///   - action: write 的 action（focus / activate / scroll / click_at / …）
    ///   - via: 通道（ax / cursor / cdp / direct）
    ///   - keyboardPolicy: 键盘策略（direct / activate）
    static func check(action: String?, via: String?, keyboardPolicy: String?) throws {
        let policy = FocusPolicy.shared
        let action = action?.lowercased() ?? ""
        let via = via?.lowercased()
        let kb = keyboardPolicy?.lowercased()
        let level = policy.level

        let needActivate = (action == "focus" || action == "activate" || kb == "activate")
        let needCursor = via == "cursor"
        // scroll 走全局 HID 滚轮，与光标 / 前台同属全局资源；none 档一律拒绝。
        let needGlobalScroll = action == "scroll"

        if needActivate && level == .none {
            throw TaskError(
                code: "E_FOCUS_REQUIRED",
                message: """
                当前打扰档位 none（只读档）不允许抬窗 / 抢前台；\
                请将档位切到 allow：{"op":"policy","action":"set","level":"allow"}。
                """,
                payload: [
                    "level": level.rawValue,
                    "required": "allow",
                    "switch_op": "{\"op\":\"policy\",\"action\":\"set\",\"level\":\"allow\"}",
                ]
            )
        }
        if needCursor && level == .none {
            throw TaskError(
                code: "E_FOCUS_REQUIRED",
                message: """
                当前打扰档位 none（只读档）不允许移动真实光标；\
                请将档位切到 allow：{"op":"policy","action":"set","level":"allow"}。
                """,
                payload: [
                    "level": level.rawValue,
                    "required": "allow",
                    "switch_op": "{\"op\":\"policy\",\"action\":\"set\",\"level\":\"allow\"}",
                ]
            )
        }
        if needGlobalScroll && level == .none {
            throw TaskError(
                code: "E_FOCUS_REQUIRED",
                message: """
                当前打扰档位 none 不允许全局滚轮（scroll 走 HID 全局事件）；改用页面内 AX 滚动，\
                或把档位切到 notify / allow：{"op":"policy","action":"set","level":"notify"}。
                """,
                payload: [
                    "level": level.rawValue,
                    "required": "notify",
                    "switch_op": "{\"op\":\"policy\",\"action\":\"set\",\"level\":\"notify\"}",
                ]
            )
        }
    }
}

// ---------------------------------------------------------------------------
// UI 单实例互斥锁：同一台机器只允许一只带 UI 的实例。
//
// 锁文件 ~/.laji/cu-ui.lock 存 pid（+ session + 启动时间）。第二个带 UI 的启动请求
// 降级为 headless：不抢、不顶掉已有的、不碰锁文件。headless 实例从不注册菜单栏 / 坞，
// 也不碰锁文件。
// ---------------------------------------------------------------------------

final class UIInstanceLock {
    struct Claim {
        /// 本实例是否拿到 UI 资格。
        let active: Bool
        /// 占用者 pid（降级时为已有实例 pid；首启动为 nil）。
        let holderPid: pid_t?
        /// 是否由第二个 UI 启动请求降级而来。
        let degraded: Bool
        let session: String
    }

    static func defaultURL() -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent(".laji/cu-ui.lock", isDirectory: false)
    }

    private static func alive(_ pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        return kill(pid, 0) == 0 || errno == EPERM
    }

    /// 申请 UI 资格。
    /// - Parameters:
    ///   - lockURL: 锁文件路径（自测可注入临时路径）
    ///   - ownPid: 本实例 pid
    ///   - session: 会话 id（写入锁文件供排查）
    static func claim(lockURL: URL, ownPid: pid_t, session: String) -> Claim {
        let unavailable = Claim(active:false,holderPid:nil,degraded:true,session:session)
        try? FileManager.default.createDirectory(at:lockURL.deletingLastPathComponent(),withIntermediateDirectories:true)
        // Serialize read/replace separately from the atomically renamed metadata.
        let fd = open(lockURL.path + ".guard", O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return unavailable }
        defer { close(fd) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return unavailable }
        if let data = try? Data(contentsOf:lockURL),
           let json = try? JSONSerialization.jsonObject(with:data) as? [String:Any],
           let holder = json["pid"] as? Int, let pid = pid_t(exactly:holder),
           pid != ownPid, alive(pid) {
            return Claim(active:false,holderPid:pid,degraded:true,session:session)
        }
        let row: [String: Any] = [
            "pid": Int(ownPid),
            "session": session,
            "startedAt": TaskState.iso(Date()),
        ]
        do {
            let data = try JSONSerialization.data(withJSONObject:row,options:[.sortedKeys])
            try data.write(to:lockURL,options:.atomic)
        } catch { return unavailable }
        return Claim(active: true, holderPid: ownPid, degraded: false, session: session)
    }

    /// 退出时释放：只有锁文件里写的是自己 pid 才删，避免删掉别人的锁。
    static func release(lockURL: URL, ownPid: pid_t) {
        let fd = open(lockURL.path + ".guard", O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        defer { close(fd) }
        guard flock(fd,LOCK_EX) == 0 else { return }
        guard let data = try? Data(contentsOf: lockURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let holder = json["pid"] as? Int, holder == ownPid else { return }
        try? FileManager.default.removeItem(at: lockURL)
    }
}

// ---------------------------------------------------------------------------
// 权限 UX（R2-C）：权限未授予时，回包给中文可操作引导，不只抛英文错误码。
// 文案复用 requireTrusted 既有口径；这里把三项权限拆成可回包的结构化条目。
// ---------------------------------------------------------------------------

enum PermissionAdvisor {
    struct Item {
        let capability: String
        let granted: Bool
        let settingPath: String
        let tickWhich: String
        let restartNeeded: Bool
        let note: String
    }

    static func items(axTrusted: Bool, screenCapture: Bool, inputTap: Bool) -> [Item] {
        [
            Item(
                capability: "ax_trusted",
                granted: axTrusted,
                settingPath: "系统设置 → 隐私与安全性 → 辅助功能",
                tickWhich: "运行 Laji 的进程（开发态是终端 / iTerm；打包后是 Laji）",
                restartNeeded: true,
                note: "勾上后需要重跑本驱动实例才生效；已在运行的旧进程读不到新授权。"
            ),
            Item(
                capability: "screen_capture",
                granted: screenCapture,
                settingPath: "系统设置 → 隐私与安全性 → 屏幕录制（屏幕与系统录音）",
                tickWhich: "运行 Laji 的进程（终端 / iTerm / Laji）",
                restartNeeded: true,
                note: "截图 / 监视器取帧依赖该项；勾选后重跑实例。"
            ),
            Item(
                capability: "input_tap",
                granted: inputTap,
                settingPath: "系统设置 → 隐私与安全性 → 输入监听",
                tickWhich: "运行 Laji 的进程（终端 / iTerm / Laji）",
                restartNeeded: true,
                note: "全局按键 / 光标事件监听依赖该项；直投 pid 的 AX 路径不依赖它。"
            ),
        ]
    }

    /// 生成回包字典：未授予的条目带操作路径、勾选对象与是否需要重启实例。
    static func advice(axTrusted: Bool, screenCapture: Bool, inputTap: Bool) -> [String: Any] {
        let list = items(axTrusted: axTrusted, screenCapture: screenCapture, inputTap: inputTap)
        let missing = list.filter { !$0.granted }
        let items = list.map { item -> [String: Any] in
            [
                "capability": item.capability,
                "granted": item.granted,
                "setting_path": item.settingPath,
                "tick": item.tickWhich,
                "restart_needed": item.restartNeeded,
                "note": item.note,
            ]
        }
        let actions: [String] = missing.map {
            "打开 \($0.settingPath)，勾选 \($0.tickWhich)\($0.restartNeeded ? "，然后重跑本驱动实例" : "")。"
        }
        return [
            "granted": missing.isEmpty,
            "missing": missing.map { $0.capability },
            "items": items,
            "actions": actions,
        ]
    }
}

// ---------------------------------------------------------------------------
// 通道回退（R2-C）：AX → CDP → 坐标，逐级降级；每次回退记原因并落 ActionFeed，
// 最终失败聚合全部原因，不吞错。
// ---------------------------------------------------------------------------

final class ChannelFallback {
    static let shared = ChannelFallback()

    /// 通道优先级（从后台无打扰到需要全局资源）。
    static let order = ["ax", "cdp", "cursor"]

    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    private var recent: [String] = []
    private let cap = 50

    /// 记录一次回退：from 通道失败，降级到 to 通道，原因码 + 原因文本。
    func record(from: String, to: String, reason: String) {
        let entry = "\(from)→\(to): \(reason)"
        lock.lock()
        counts[from] = (counts[from] ?? 0) + 1
        recent.append(entry)
        if recent.count > cap { recent.removeFirst(recent.count - cap) }
        lock.unlock()

        ActionFeed.shared.record(TaskAction(
            ts: Date(), taskID: "default", op: "fallback",
            target: entry, channel: from, ok: false, errCode: reason, ms: 0,
            point: nil, elementBounds: nil, app: "", pid: 0))
        NSLog("[policy] 通道回退 %@", entry)
    }

    func snapshot() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return [
            "counts": counts,
            "total": counts.values.reduce(0, +),
            "recent": Array(recent.suffix(10)),
        ]
    }

    func reset() {
        lock.lock(); counts.removeAll(); recent.removeAll(); lock.unlock()
    }
}

// ---------------------------------------------------------------------------
// 任务状态机（R2-C）：plan → act → observe → verify → retry，最多 N=3 次。
// 每步记时间戳与结果；失败进入 retry 并记录原因；通道按 AX → CDP → cursor 降级。
// 执行器可注入（假执行器用于离线单测），真实驱动把通道动作包成 executor 接入。
// ---------------------------------------------------------------------------

enum FlowStep: String {
    case plan, act, observe, verify, retry, done
}

struct FlowRecord {
    let ts: Date
    let step: FlowStep
    let channel: String
    let ok: Bool
    let reason: String?
    let ms: Int

    var dict: [String: Any] {
        var row: [String: Any] = [
            "ts": TaskState.iso(ts),
            "step": step.rawValue,
            "channel": channel,
            "ok": ok,
            "ms": ms,
        ]
        if let reason { row["reason"] = reason }
        return row
    }
}

struct ExecOutcome {
    let ok: Bool
    let reason: String?
    let detail: [String: Any]?
}

/// 通道执行器：按给定通道跑一次动作，返回成败与原因；抛错视同失败，原因取 error 描述。
protocol ActionExecutor {
    func attempt(channel: String) throws -> ExecOutcome
}

struct PlanResult {
    let ok: Bool
    let finalChannel: String?
    let attempts: Int
    let trace: [FlowRecord]
    /// 逐级失败聚合原因（最终失败时不吞错）。
    let aggregatedReasons: [String]

    var dict: [String: Any] {
        [
            "ok": ok,
            "final_channel": finalChannel ?? NSNull(),
            "attempts": attempts,
            "max_attempts": ActionPlanner.maxAttempts,
            "trace": trace.map { $0.dict },
            "aggregated_reasons": aggregatedReasons,
        ]
    }
}

final class ActionPlanner {
    static let maxAttempts = 3

    private(set) var trace: [FlowRecord] = []
    private(set) var fallbacks: [String] = []
    private var aggregated: [String] = []

    /// 跑一轮状态机。通道顺序即 `ChannelFallback.order`；第 i 次尝试用第 i 个通道。
    func run(executor: ActionExecutor) -> PlanResult {
        trace = []
        fallbacks = []
        aggregated = []

        record(.plan, channel: "-", ok: true, reason: nil, ms: 0)

        for attempt in 1...Self.maxAttempts {
            let channel = ChannelFallback.order[min(attempt, ChannelFallback.order.count) - 1]
            let started = Date()

            record(.act, channel: channel, ok: true, reason: nil, ms: 0)

            let outcome: ExecOutcome
            do {
                outcome = try executor.attempt(channel: channel)
            } catch {
                outcome = ExecOutcome(ok: false, reason: "executor_exception: \(error)", detail: nil)
            }

            let ms = Int(Date().timeIntervalSince(started) * 1000)
            record(.observe, channel: channel, ok: outcome.ok, reason: outcome.reason, ms: ms)

            if outcome.ok {
                record(.verify, channel: channel, ok: true, reason: nil, ms: 0)
                record(.done, channel: channel, ok: true, reason: nil, ms: 0)
                return PlanResult(ok: true, finalChannel: channel, attempts: attempt,
                                  trace: trace, aggregatedReasons: aggregated)
            }

            let reason = outcome.reason ?? "unknown_failure"
            aggregated.append("\(channel): \(reason)")
            record(.verify, channel: channel, ok: false, reason: reason, ms: ms)

            if attempt < Self.maxAttempts {
                let next = ChannelFallback.order[min(attempt + 1, ChannelFallback.order.count) - 1]
                ChannelFallback.shared.record(from: channel, to: next, reason: reason)
                let entry = "\(channel)→\(next): \(reason)"
                fallbacks.append(entry)
                record(.retry, channel: next, ok: true, reason: entry, ms: 0)
            }
        }

        return PlanResult(ok: false, finalChannel: nil, attempts: Self.maxAttempts,
                          trace: trace, aggregatedReasons: aggregated)
    }

    private func record(_ step: FlowStep, channel: String, ok: Bool, reason: String?, ms: Int) {
        trace.append(FlowRecord(ts: Date(), step: step, channel: channel, ok: ok, reason: reason, ms: ms))
    }
}

// ---------------------------------------------------------------------------
// policy op：{"op":"policy","action":"status|set","level":"none|notify|allow"}
// 与 task op 同风格；返回当前档位、来源（file/env/default）、最近回退统计。
// ---------------------------------------------------------------------------

func opPolicy(_ args: [String: Any]) throws -> Any {
    let action = (args["action"] as? String ?? "status").lowercased()
    let policy = FocusPolicy.shared

    switch action {
    case "status":
        let diag = policy.lastDiagnostics
        return [
            "level": policy.level.rawValue,
            "source": diag["source"] ?? NSNull(),
            "badge_on_task_display": policy.badgeOnTaskDisplay,
            "can_show_badge": policy.canShowBadge,
            "diagnostics": diag,
            "fallbacks": ChannelFallback.shared.snapshot(),
        ]

    case "set":
        guard let raw = args["level"] as? String else {
            throw TaskError(code: "E_POLICY_BAD_LEVEL",
                            message: "policy set 要给 level：none / notify / allow。")
        }
        guard let level = DisturbLevel(loose: raw) else {
            // 非法值回落默认档，不写非法值进配置；回包带 invalid 与原始输入。
            policy.setLevel(.fallback, persist: true)
            return [
                "level": DisturbLevel.fallback.rawValue,
                "source": "default",
                "invalid": true,
                "raw": raw,
                "note": "档位值无法识别，已回落默认 \(DisturbLevel.fallback.rawValue)。",
            ]
        }
        policy.setLevel(level, persist: true)
        return [
            "level": level.rawValue,
            "persisted": true,
            "source": "file",
        ]

    default:
        throw DriverError("不认识 policy action \(action)。可用：status / set")
    }
}
