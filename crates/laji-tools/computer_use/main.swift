// laji-cu 的入口。
//
// Swift 只允许一个叫 main.swift 的文件写顶层语句，所以启动逻辑单独放这儿：
// helper.swift 是驱动本体（AX / 接管保护 / 指示器 / 预览 / 影子桌面），
// cdp.swift 是 Electron 的 DevTools 通道，policy.swift 是打扰三档 + UI 互斥锁，
// monitor.swift 是监视器坞 / 菜单栏 / 观测面板，这个文件只负责参数解析与启动分支。

import Foundation
import AppKit

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

struct CliOptions {
    var headless: Bool = false
    var uiExplicit: Bool?          // nil = 未显式给
    var pidfile: String?
    var session: String = ""
    var selfTest: String?
}

func parseCli(_ args: [String]) -> CliOptions {
    var opts = CliOptions()
    var i = 1
    while i < args.count {
        let a = args[i]
        switch a {
        case "--headless":
            opts.headless = true
        case "--ui":
            if i + 1 < args.count {
                opts.uiExplicit = (args[i + 1] == "1")
                i += 1
            }
        case _ where a.hasPrefix("--ui="):
            opts.uiExplicit = (a.components(separatedBy: "=").last == "1")
        case "--pidfile":
            if i + 1 < args.count { opts.pidfile = args[i + 1]; i += 1 }
        case "--session":
            if i + 1 < args.count { opts.session = args[i + 1]; i += 1 }
        case "--self-test":
            if i + 1 < args.count { opts.selfTest = args[i + 1]; i += 1 }
        default:
            break
        }
        i += 1
    }
    return opts
}

/// 状态机离线假执行器：按通道返回预置结果，供 `--self-test state` 跑步进轨迹。
final class ScriptedExecutor: ActionExecutor {
    private let script: [String: ExecOutcome]
    init(script: [String: ExecOutcome]) { self.script = script }
    func attempt(channel: String) throws -> ExecOutcome {
        script[channel] ?? ExecOutcome(ok: false, reason: "no_script_for_\(channel)", detail: nil)
    }
}

// ---------------------------------------------------------------------------
// 内置自测（不依赖肉眼 / 真实靶窗）：layout 布局数学、policy 配置三轮、cpu 负载。
// ---------------------------------------------------------------------------

func runSelfTest(_ suite: String) -> Int32 {
    switch suite {
    case "layout":
        let counts = [1, 2, 4, 5, 9, 12]
        var plans: [[String: Any]] = []
        for n in counts {
            let plan = DockLayout.plan(count: n)
            plans.append([
                "count": n,
                "columns": plan.columns,
                "rows": plan.rows,
                "cell": [Int(plan.cellSize.width), Int(plan.cellSize.height)],
                "dock": [Int(plan.dockSize.width), Int(plan.dockSize.height)],
                "frames": plan.frames.map {
                    [Int($0.minX), Int($0.minY), Int($0.width), Int($0.height)]
                },
            ])
        }
        emit(["self_test": "layout", "plans": plans])
        return 0

    case "policy":
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("cu-policy-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        let url = tmp.appendingPathComponent("cu.json")

        // 轮 1：文件不存在、无环境变量 → 回落默认 notify。
        let p1 = FocusPolicy(configURL: url, env: { nil })
        let r1 = p1.reload()

        // 轮 2：文件写 none，环境变量 allow 覆盖文件 → resolved=allow, source=env。
        PolicyConfig.write(level: .none, badgeOnTaskDisplay: true, at: url)
        let p2 = FocusPolicy(configURL: url, env: { "allow" })
        let r2 = p2.reload()

        // 轮 3：文件非法值 + 环境变量非法值 → 回落 notify，invalid=true。
        if let bogus = "{\"disturb\":\"zzz\"}".data(using: .utf8) {
            try? bogus.write(to: url, options: .atomic)
        }
        let p3 = FocusPolicy(configURL: url, env: { "bogus" })
        let r3 = p3.reload()

        // 轮 4：setLevel 落盘后新实例读回 → 持久化往返一致。
        p3.setLevel(.allow)
        let p4 = FocusPolicy(configURL: url, env: { nil })
        let r4 = p4.reload()

        // 轮 5：徽标开关落盘往返；none 档强制 canShowBadge=false。
        p4.setBadgeOnTaskDisplay(false)
        let p5 = FocusPolicy(configURL: url, env: { nil })
        let r5 = p5.reload()
        p5.setLevel(.none, persist: false)
        let badgeBlockedInNone = !p5.canShowBadge

        // 轮 6：人接管暂停开关落盘往返（默认关 → 打开 → 再关）。
        p5.setPauseOnHuman(true)
        let p6 = FocusPolicy(configURL: url, env: { nil })
        let r6 = p6.reload()
        p6.setPauseOnHuman(false)
        let p7 = FocusPolicy(configURL: url, env: { nil })
        let r7 = p7.reload()

        emit(["self_test": "policy", "rounds": [r1, r2, r3, r4, r5, r6, r7],
              "badge_check": ["persisted_off": !(r5["badgeOnTaskDisplay"] as? Bool ?? true),
                              "none_blocks_badge": badgeBlockedInNone],
              "pause_check": ["default_off": !(r1["pauseOnHuman"] as? Bool ?? true),
                              "persisted_on": (r6["pauseOnHuman"] as? Bool ?? false),
                              "back_to_off": !(r7["pauseOnHuman"] as? Bool ?? true)]])
        return 0

    case "cpu":
        let result = DockLoadTest.run(seconds: 30, cells: 4)
        emit(["self_test": "cpu", "result": result])
        return 0

    case "headless":
        let app = NSApplication.shared
        emit([
            "self_test": "headless",
            "windows": app.windows.count,
            "menu_installed": MonitorMenu.installed,
            "dock_started": MonitorDock.started,
            "note": "headless 分支不注册菜单栏 / 坞；UI 组件只在 wantUI 分支实例化。",
        ])
        return 0

    case "platform":
        emit(PlatformMatrix.selfTestJSON())
        return 0

    case "state":
        // 假执行器：第 1 次 AX 失败（元素不可操作）→ 第 2 次 CDP 成功。
        ChannelFallback.shared.reset()
        let recovered = ActionPlanner().run(executor: ScriptedExecutor(script: [
            "ax": ExecOutcome(ok: false, reason: "element_not_actionable", detail: nil),
            "cdp": ExecOutcome(ok: true, reason: nil, detail: ["selector": "button#go"]),
            "cursor": ExecOutcome(ok: false, reason: "should_not_reach", detail: nil),
        ]))
        // 假执行器：三条通道全部失败 → 跑满 N=3，聚合原因不吞错。
        let exhausted = ActionPlanner().run(executor: ScriptedExecutor(script: [
            "ax": ExecOutcome(ok: false, reason: "element_not_actionable", detail: nil),
            "cdp": ExecOutcome(ok: false, reason: "target_not_found", detail: nil),
            "cursor": ExecOutcome(ok: false, reason: "target_not_frontmost", detail: nil),
        ]))
        emit([
            "self_test": "state",
            "max_attempts": ActionPlanner.maxAttempts,
            "recovered": recovered.dict,
            "exhausted": exhausted.dict,
            "fallbacks": ChannelFallback.shared.snapshot(),
        ])
        return 0

    case "permission":
        // 强制三项中的两项为未授权，回包中文引导文案原样输出。
        let advice = PermissionAdvisor.advice(axTrusted: false, screenCapture: false, inputTap: true)
        emit(["self_test": "permission", "advice": advice])
        return 0

    default:
        FileHandle.standardError.write("未知 self-test 套件：\(suite)（可用 layout / policy / cpu / headless / platform / state / permission）\n".data(using: .utf8)!)
        return 2
    }
}

// ---------------------------------------------------------------------------
// 本地输入循环：helper.dispatchOp 的 switch 在不可改的 helper.swift 内，这里在分发前
// 拦截 op=="monitor" 转调 opMonitor；其余请求走 helper 的 handle(_:)。
// ---------------------------------------------------------------------------

func runInputLoop() {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            emit(["id": 0, "ok": false, "error": "请求不是合法 JSON：\(clip(trimmed, 120))"])
            continue
        }
        let op = (req["op"] as? String ?? "").lowercased()
        if op == "panic" {
            // 无条件逃生：关所有浮层、归还光标、全部任务暂停。不依赖窗口焦点。
            let id = req["id"] ?? 0
            MonitorDock.shared.panic()
            emit(["id": id, "ok": true, "data": ["panic": true]])
            continue
        }
        if op == "monitor" {
            let id = req["id"] ?? 0
            do {
                let data = try opMonitor(req)
                emit(["id": id, "ok": true, "data": data])
            } catch let e as TaskError {
                emit(["id": id, "ok": false, "error": e.message, "code": e.code])
            } catch let e as DriverError {
                var out: [String: Any] = ["id": id, "ok": false, "error": e.message]
                if let code = e.code { out["code"] = code }
                emit(out)
            } catch {
                emit(["id": id, "ok": false, "error": "\(error)"])
            }
        } else {
            emit(handle(req))
        }
    }
    // stdin 关了＝宿主不要我们了。先收掉浮层再退，别留孤儿。
    DispatchQueue.main.async { exit(0) }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

let opts = parseCli(CommandLine.arguments)

if let suite = opts.selfTest {
    exit(runSelfTest(suite))
}

// stderr 只写真正要人看的启动信息，模型看不到它。
FileHandle.standardError.write("laji-cu \(VERSION) ready\n".data(using: .utf8)!)

installShadowCleanup()
Shadow.shared.recover()
InputGate.shared.install()

// 启动前看门狗：旧 pid 已死则打 instance_died，不静默消失。
watchForDeadInstance(pidfile: opts.pidfile)

// pidfile（调用方拿 pid 用；headless / UI 都可写）。
if let pf = opts.pidfile {
    try? "\(getpid())\n".write(toFile: pf, atomically: true, encoding: .utf8)
}

// UI 决策：--headless / --ui=0 / LAJI_CU_UI=0 关 UI；--ui=1 显式开。
let envUIOff = ProcessInfo.processInfo.environment["LAJI_CU_UI"] == "0"
var wantUI = !opts.headless && opts.uiExplicit != false && !envUIOff
if opts.uiExplicit == true { wantUI = true }

var uiClaim: UIInstanceLock.Claim?
if wantUI {
    uiClaim = UIInstanceLock.claim(lockURL: UIInstanceLock.defaultURL(),
                                    ownPid: getpid(), session: opts.session)
    if let claim = uiClaim, !claim.active {
        // 第二个带 UI 的启动请求：降级 headless，不抢、不顶掉已有实例、不碰锁文件。
        FileHandle.standardError.write(
            "laji-cu: 已有 UI 实例 pid=\(claim.holderPid ?? -1)，本实例降级 headless（不抢、不顶掉）。\n"
                .data(using: .utf8)!)
        wantUI = false
    }
}

// 干净退出时只释放自己持有的 UI 锁。
if uiClaim?.active == true {
    atexit {
        UIInstanceLock.release(lockURL: UIInstanceLock.defaultURL(), ownPid: getpid())
    }
}

if wantUI {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)      // 菜单栏常驻，不进 Dock
    Thread.detachNewThread { runInputLoop() }
    FocusPolicy.shared.reload()
    MonitorMenu.shared.install()
    MonitorDock.shared.start()
    Indicator.shared.start()
    app.run()
} else {
    // headless：不注册菜单栏、不建坞、不碰 UI 锁文件；输入循环同样拦截 monitor op。
    runInputLoop()
}
