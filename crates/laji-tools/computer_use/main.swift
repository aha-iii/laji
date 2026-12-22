// laji-cu 的入口。
//
// Swift 只允许一个叫 main.swift 的文件写顶层语句，所以启动逻辑单独放这儿：
// helper.swift 是驱动本体（AX / 接管保护 / 指示器 / 预览 / 影子桌面），
// cdp.swift 是 Electron 的 DevTools 通道，policy.swift 是打扰三档 + UI 互斥锁，
// monitor.swift 是监视器坞 / 菜单栏 / 观测面板，这个文件只负责参数解析与启动分支。

import Foundation
import CoreMedia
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

    case "headless_queue":
        runHeadlessLoop {
            let gate = DispatchSemaphore(value:0)
            let worker = !Thread.isMainThread
            DispatchQueue.main.async { if Thread.isMainThread { gate.signal() } }
            let ok = worker && gate.wait(timeout:.now()+1) == .success
            emit(["self_test":suite, "ok":ok])
            exit(ok ? 0 : 1)
        }
        return 1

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

    case "control":
        // 走实际的直投输入循环，用内存接收字符，绝不向桌面派发事件。
        let gate = DesktopControl.shared
        let first = DesktopControl.Target(runID: "one", taskID: nil)
        let second = DesktopControl.Target(runID: "two", taskID: "task")
        var sent = ""
        var checks: [String: Bool] = [:]
        checks["reject_partial_operator"] = (try? uniqueMatch(["正负转换","减去"],query:"减")) == nil
        checks["reject_partial_equals"] = (try? uniqueMatch(["不等于"],query:"等于")) == nil
        checks["plus_modifier"] = (try? chordParts("cmd++").1) == [.maskCommand,.maskShift]
        checks["plus_code"] = (try? chordParts("cmd+plus").0) == KEYCODES["equal"]
        checks["bracket_code"] = (try? chordParts("cmd+bracketleft").0) == KEYCODES["leftbracket"]
        checks["brace_shift"] = (try? chordParts("cmd+}").1) == [.maskCommand,.maskShift]
        checks["blank_without_selection"] = editorInsertion("",characters:nil,selection:nil)?.expected("你好🙂") == "你好🙂"
        checks["count_only_blank"] = editorInsertion(nil,characters:0,selection:nil)?.expected("a") == "a"
        checks["unknown_editor"] = editorInsertion(nil,characters:nil,selection:nil) == nil
        checks["existing_without_selection"] = editorInsertion("x",characters:1,selection:nil) == nil
        checks["conflicting_blank"] = editorInsertion("",characters:4,selection:nil) == nil
        let buttons = [("AXButton","A"),("AXButton","B")]
        checks["stable_sibling"] = uniqueSibling(buttons,index:1,name:"B")
        checks["moved_sibling"] = !uniqueSibling(buttons,index:0,name:"B")
        checks["duplicate_sibling"] = !uniqueSibling(buttons + [("AXButton","B")],index:1,name:"B")
        checks["changed_role"] = !uniqueSibling([("AXGroup","B")],index:0,name:"B")
        checks["toggle_readback"] = toggleChanged("0","1") && !toggleChanged(nil,"1") && !toggleChanged("1","1")
        checks["path_duplicate"] = !documentMatches("/tmp/example/tmp/example","/tmp/example")
        checks["exact_before_partial"] = (try? uniqueMatch(["10", "0"], query: "0")) == 1
        do {
            _ = try uniqueMatch(["0", "0"], query: "0")
            checks["ambiguous_rejected"] = false
        } catch { checks["ambiguous_rejected"] = (error as? DriverError)?.code == "ambiguous_control" }
        checks["unknown_input"] = !confirmedInsertion(nil, nil, "abc")
        checks["unrelated_change"] = !confirmedInsertion("a", "ab", "c")
        checks["replacement"] = confirmedInsertion("hello", "你好", "你好")
        checks["insertion"] = confirmedInsertion("ab", "a🙂b", "🙂")
        checks["unchanged"] = !confirmedInsertion("abc", "abc", "abc")
        checks["replacement_scope"] = replacementButton("全部") && replacementButton("Replace All") && !replacementButton("取消")
        checks["paragraph_separator"] = confirmedInsertion("", "a\u{2029}b", "a\nb")
        let path = try? dragPoints(from: .zero, to:CGPoint(x:80,y:40), milliseconds:320)
        checks["drag_endpoints"] = path?.first == .zero && path?.last == CGPoint(x:80,y:40)
        checks["drag_bounds"] = (try? dragPoints(from:.zero, to:.zero, milliseconds:10)) == nil
        rememberInput(987654,run:"test")
        do {
            try guardUncertainInput(987654,run:"test",action:"click",chord:nil)
            checks["uncertain_prevents_click"] = false
        } catch { checks["uncertain_prevents_click"] = (error as? DriverError)?.code == "E_WRITE_UNCERTAIN" }
        clearInputGuard(run:"test")
        checks["literal_punctuation"] = KEYCODES["-"] == 27 && KEYCODES["="] == 24
        let now = CMTime(value: 1000, timescale: 1000)
        let fresh = CMTime(value: 975, timescale: 1000)
        checks["warm_first_frame"] = usableInitialFrame(fresh, action: .invalid, now: now)
        checks["pre_write_frame_rejected"] = !usableInitialFrame(fresh, action: fresh, now: now)
        checks["expired_cache_rejected"] = !usableInitialFrame(.zero, action: .invalid, now: now)
        if let ctx = CGContext(data: nil, width: 128, height: 96, bitsPerComponent: 8,
                               bytesPerRow: 512, space: CGColorSpaceCreateDeviceRGB(),
                               bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
            let bounds = CGRect(x: 0, y: 0, width: 128, height: 96)
            ctx.setFillColor(gray: 0, alpha: 1)
            ctx.fill(bounds)
            checks["black_frame_rejected"] = ctx.makeImage().map(previewHasContent) == false
            ctx.setFillColor(gray: 0.12, alpha: 1)
            ctx.fill(bounds)
            checks["dark_content_preserved"] = ctx.makeImage().map(previewHasContent) == true
            if let dark = ctx.makeImage() {
                ctx.setFillColor(gray: 0.95, alpha: 1)
                ctx.fill(bounds)
                if let light = ctx.makeImage(), let sheet = pageSheet([dark, light, light, dark]) {
                    checks["duplicate_page"] = !pageChanged(pageSample(dark), pageSample(dark))
                    checks["changed_page"] = pageChanged(pageSample(dark), pageSample(light))
                    let first = sheet.cropping(to: bounds)
                    let third = sheet.cropping(to: bounds.offsetBy(dx: 0, dy: 96))
                    checks["ordered_sheet"] = first.map(pageSample) == pageSample(dark) && third.map(pageSample) == pageSample(light)
                    checks["bounded_sheet"] = pageSheet([]) == nil && pageSheet(Array(repeating: dark, count: 5)) == nil
                }
            }
        } else { checks["frame_context"] = false }
        do {
            try gate.begin(first)
            do {
                try forEachInputScalar("输入🙂" + String(repeating: "尾", count: 1000)) { scalar in
                    sent.unicodeScalars.append(scalar)
                    if scalar == "🙂" {
                        gate.set(.paused, for: first)
                        gate.set(.running, for: first)
                    }
                }
            } catch let error as DriverError {
                checks["resume_invalidates_old_input"] = error.code == "E_INTERRUPTED" && sent == "输入🙂"
            }
            _ = gate.finish()
            gate.set(.paused, for: first)
            let resume = handle(["op": "resume", "run_id": "one", "force": true])
            checks["manual_pause"] = resume["code"] as? String == "E_USER_CONTROL" && gate.state(first) == .paused
            gate.set(.running, for: first)
            try gate.begin(first)
            sent = ""
            do {
                try forEachInputScalar(String(repeating: "字", count: 1000)) { scalar in
                    sent.unicodeScalars.append(scalar)
                    if sent.count == 5 { gate.set(.stopped, for: first) }
                }
            } catch let error as DriverError {
                checks["stop_mid_input"] = error.code == "E_USER_STOPPED" && sent.count == 5
            }
            _ = gate.finish()
            try gate.begin(second)
            try gate.check()
            gate.interruptTask("another")
            try gate.check()
            gate.interruptTask("task")
            do { try gate.check() }
            catch let error as DriverError { checks["task_isolation"] = error.code == "E_INTERRUPTED" }
            _ = gate.finish()
            gate.set(.running, for: first)
            let retry = handle(["op": "write", "action": "type", "run_id": "one", "force": true])
            checks["stopped_run_rejected"] = retry["code"] as? String == "E_USER_STOPPED"
            checks["other_run_active"] = gate.state(second) == .running
        } catch {
            emit(["self_test": suite, "error": String(describing: error)])
            return 1
        }
        checks["return_mapping"] = KEYCODES["enter"] == 36 && KEYCODES["return"] == 36 && KEYCODES["keypadenter"] == 76
        checks["navigation_url"] = validNavigationURL("https://www.baidu.com/") && !validNavigationURL("javascript:alert(1)") && !validNavigationURL("https://example.org/\n")
        let safe = [["action": "key", "key": "cmd+f"], ["action": "type", "text": "示例"]]
        checks["queue_valid"] = (try? checkedSteps(["steps": safe]))?.count == 2
        checks["queue_injection"] = (try? checkedSteps(["steps": safe + [["action": "click", "name": "X", "force": "true"]]])) == nil
        checks["queue_bound"] = (try? checkedSteps(["steps": Array(repeating: safe[0], count: 9)])) == nil
        checks["queue_no_enter"] = (try? checkedSteps(["steps": [["action": "key", "key": "enter"]]])) == nil
        checks["queue_no_newline"] = (try? checkedSteps(["steps": [["action": "type", "text": "hello\n"]]])) == nil
        let third = DesktopControl.Target(runID: "queue", taskID: nil)
        do {
            try gate.begin(third)
            gate.armTakeover()
            gate.humanInput()
            do { try gate.begin(third) }
            catch let error as DriverError { checks["takeover_latched"] = error.code == "E_INTERRUPTED" }
            _ = gate.finish()
            try gate.begin(third)
            try gate.check()
            checks["fresh_request_after_takeover"] = gate.finish()
        } catch { checks["queue_error"] = false }
        let staleRevision = gate.revision
        gate.set(.paused, for: third)
        gate.set(.running, for: third)
        do { try gate.checkRevision(["frame_revision": staleRevision]) }
        catch let error as DriverError { checks["stale_frame_blocked"] = error.code == "E_REOBSERVE" }
        catch { checks["stale_frame_blocked"] = false }
        do {
            try gate.checkRevision(["frame_revision": gate.revision])
            checks["fresh_frame_accepted"] = true
        } catch { checks["fresh_frame_accepted"] = false }
        let panel = CGRect(x: -600, y: 200, width: 320, height: 480)
        checks["focused_panel"] = focusedPanelMatches(panel, focused: panel)
        checks["reject_other_panel"] = !focusedPanelMatches(panel.offsetBy(dx: 25, dy: 0), focused: panel)
        checks["reject_tooltip"] = !focusedPanelMatches(.zero, focused: .zero)
        // Pure in-memory tests. No event tap, UI, application or real key events.
        let keyboard = DesktopControl()
        let alpha = DesktopControl.Target(runID:"alpha",taskID:nil)
        let beta = DesktopControl.Target(runID:"beta",taskID:nil)
        do {
            try keyboard.begin(alpha)
            _ = keyboard.finish()
            checks["single_escape_keeps_run"] = keyboard.escape(at:10) == nil && keyboard.state(alpha) == .running
            checks["late_escape_starts_new_pair"] = keyboard.escape(at:900_000_010) == nil
            try keyboard.begin(beta)
            checks["no_cross_run_escape"] = keyboard.escape(at:950_000_010) == nil
            _ = keyboard.finish()
            checks["headless_stop_between_calls"] = keyboard.escape(at:1_050_000_010) == beta && keyboard.state(beta) == .stopped
            do {
                try keyboard.begin(beta)
                checks["stopped_cannot_write"] = false
            } catch { checks["stopped_cannot_write"] = (error as? DriverError)?.code == "E_USER_STOPPED" }
            try keyboard.begin(alpha)
            keyboard.endRun(alpha.run)
            checks["ended_run_disarmed"] = keyboard.escape(at:2_000_000_000) == nil && keyboard.escape(at:2_050_000_000) == nil
        } catch { checks["keyboard_setup"] = false }
        let report = String(repeating:"第19段：验收长文写入的完整性。\n",count:70)
        let insert = TextInsertion("🙂old尾",location:2,length:3)
        checks["utf16_selection"] = insert?.expected(report) == "🙂" + report + "尾"
        checks["invalid_surrogate_range"] = TextInsertion("🙂",location:1,length:0) == nil
        checks["long_chunk_loss"] = !documentMatches(String(report.dropFirst(16)),report)
        checks["exact_document"] = documentMatches(report,report)
        let base = [UInt8](repeating:0,count:100)
        let streamID = UUID()
        let baselineAt = CMTime(value:100,timescale:1000)
        let after = CMTime(value:150,timescale:1000)
        var anchor = SceneAnchor(token:42,sample:SceneSample(coarse:base),streamID:streamID,baselineSeq:3,baselineAt:baselineAt)
        var delta = base
        delta[0] = 20
        checks["suppress_small_delta"] = anchor.consume(SceneSample(coarse:delta),stream:streamID,seq:4,at:after) == nil
        delta[1] = 30
        delta[2] = 40
        let different = SceneSample(coarse:delta)
        checks["old_stream"] = anchor.consume(different,stream:UUID(),seq:5,at:after) == nil
        checks["old_seq"] = anchor.consume(different,stream:streamID,seq:3,at:after) == nil
        checks["older_pts"] = anchor.consume(different,stream:streamID,seq:5,at:.zero) == nil
        checks["equal_pts"] = anchor.consume(different,stream:streamID,seq:5,at:baselineAt) == nil
        checks["invalid_pts"] = anchor.consume(different,stream:streamID,seq:5,at:.invalid) == nil
        let event = anchor.consume(different,stream:streamID,seq:5,at:after)
        checks["push_changed_scene"] = event?["observation"] as? Int == 42
        checks["coalesce_until_rearmed"] = anchor.consume(different,stream:streamID,seq:6,at:after) == nil
        var next = SceneAnchor(token:43,sample:different,streamID:streamID,baselineSeq:3,baselineAt:baselineAt)
        checks["reset_scene_baseline"] = next.consume(different,stream:streamID,seq:4,at:after) == nil &&
            next.consume(SceneSample(coarse:base),stream:streamID,seq:5,at:after)?["observation"] as? Int == 43
        let blank = RegionGrid(pixels:[UInt8](repeating:0,count:RegionGrid.width * RegionGrid.height))
        var tiny = blank.pixels
        for row in 7...8 { for column in 18...19 { tiny[row*192+column] = 100 } }
        var local = SceneAnchor(token:44,sample:SceneSample(coarse:base,fine:blank),streamID:streamID,baselineSeq:3,baselineAt:baselineAt)
        let localEvent = local.consume(SceneSample(coarse:base,fine:RegionGrid(pixels:tiny)),stream:streamID,seq:4,at:after)
        checks["local_box"] = localEvent?["scope"] as? String == "region" && (localEvent?["box"] as? [Int])?.count == 4
        checks["event_sequences"] = localEvent?["seq"] as? UInt64 == 4 && localEvent?["baseline_seq"] as? UInt64 == 3
        var cells = blank.pixels
        for y in 0..<5 { for x in 0..<8 { cells[y*192+x] = 100 } }
        for y in 124..<128 { for x in 188..<192 { cells[y*192+x] = 100 } }
        let regions = RegionGrid(pixels:cells)
        checks["region_priority"] = regions.delta(from:blank,target:CGPoint(x:990,y:990)).box?.maxX == 1000
        checks["region_largest"] = regions.delta(from:blank,target:nil).box?.minX == 0
        checks["region_static"] = blank.delta(from:blank,target:nil).box == nil
        checks["region_scene"] = RegionGrid(pixels:[UInt8](repeating:99,count:blank.pixels.count)).delta(from:blank,target:nil).box == nil
        let basePixels = [UInt8](repeating:0,count:2560)
        var popup = basePixels
        popup[0] = 255
        checks["ignore_pixel_noise"] = !desktopFrameChanged(basePixels,popup)
        for y in 0..<3 { for x in 0..<5 { popup[y*64+x] = 90 } }
        checks["small_popup"] = desktopFrameChanged(basePixels,popup) && !pageChanged(basePixels,popup)
        if let canvas = CGContext(data:nil,width:1200,height:800,bitsPerComponent:8,bytesPerRow:0,
                                  space:CGColorSpaceCreateDeviceGray(),bitmapInfo:CGImageAlphaInfo.none.rawValue) {
            canvas.setFillColor(gray:0,alpha:1)
            canvas.fill(CGRect(x:0,y:0,width:1200,height:800))
            canvas.setFillColor(gray:1,alpha:1)
            canvas.fill(CGRect(x:0,y:700,width:140,height:100))
            if let image = canvas.makeImage(), let grid = RegionGrid(image),
               let box = grid.delta(from:blank,target:nil).box,
               let crop = detailCrop(image,box:box), let encoded = crop["jpeg"] as? String,
               let bytes = Data(base64Encoded:encoded), let decoded = NSBitmapImageRep(data:bytes) {
                checks["crop_top_left"] = box.minX == 0 && box.minY == 0 && box.maxY < 500 &&
                    decoded.pixelsWide <= 640 && decoded.pixelsHigh <= 640 &&
                    (decoded.colorAt(x:30,y:30)?.usingColorSpace(.deviceRGB)?.brightnessComponent ?? 0) > 0.8
            }
        }
        checks["approval_budget"] = approvalSeconds(15000) < 15 && approvalSeconds(120000) < 15 && approvalSeconds(100) == 0
        checks["snapshot_epoch"] = snapshotToken("A",1) != snapshotToken("B",1) && snapshotToken("A",2) != snapshotToken("A",1)
        checks["action_states"] = actionState(["verified":false]) == "uncertain" && actionState([:]) == "dispatched" && actionState(["verified":true]) == "verified"
        let body = "测试🙂"
        checks["append_utf16"] = appendOffset(body,count:4,selection:TextInsertion(body,location:0,length:0)) == 4
        checks["append_no_overwrite"] = appendOffset(body,count:4,selection:TextInsertion(body,location:0,length:1)) == nil
        checks["append_no_truncation"] = appendOffset(body,count:6,selection:TextInsertion(body,location:0,length:0)) == nil
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let lockURL = temp.appendingPathComponent("test.lock")
        defer { try? FileManager.default.removeItem(at:temp) }
        let owner = UIInstanceLock.claim(lockURL:lockURL,ownPid:getpid(),session:"a")
        let other = UIInstanceLock.claim(lockURL:lockURL,ownPid:0,session:"b")
        checks["keep_live_owner"] = owner.active && !other.active && other.holderPid == getpid()
        UIInstanceLock.release(lockURL:lockURL,ownPid:getpid())
        checks["owner_cleanup"] = !FileManager.default.fileExists(atPath:lockURL.path)
        let orphan = UIInstanceLock.claim(lockURL:lockURL,ownPid:0,session:"stale")
        let reclaimed = UIInstanceLock.claim(lockURL:lockURL,ownPid:getpid(),session:"new")
        checks["replace_dead_lock"] = orphan.active && reclaimed.active
        UIInstanceLock.release(lockURL:lockURL,ownPid:0)
        checks["foreign_release_ignored"] = FileManager.default.fileExists(atPath:lockURL.path)
        var high = basePixels
        for i in [0,1,64] { high[i] = 90 }
        checks["three_pixels_quiet"] = !desktopFrameChanged(basePixels,high)
        high[65] = 90
        checks["four_pixels_wake"] = desktopFrameChanged(basePixels,high)
        var glyph = blank.pixels
        for (i,v) in zip([7*192+7,7*192+8,8*192+7,8*192+8],[70,24,45,27]) { glyph[i] = UInt8(v) }
        checks["antialiased_glyph"] = RegionGrid(pixels:glyph).delta(from:blank,target:nil).box != nil
        var caret = blank.pixels
        for i in 0..<5 { caret[i*192+8] = 130 }
        checks["thin_caret_quiet"] = RegionGrid(pixels:caret).delta(from:blank,target:nil).box == nil
        if let fixture = CGContext(data:nil,width:1600,height:1000,bitsPerComponent:8,bytesPerRow:0,
                                   space:CGColorSpaceCreateDeviceGray(),bitmapInfo:CGImageAlphaInfo.none.rawValue) {
            fixture.setFillColor(gray:1,alpha:1)
            fixture.fill(CGRect(x:0,y:0,width:1600,height:1000))
            if let start = fixture.makeImage(), let first = RegionGrid(start) {
                fixture.setFillColor(gray:0,alpha:1)
                fixture.fill(CGRect(x:40,y:924,width:36,height:36))
                let targetPoint = CGPoint(x:36,y:58)
                if let second = fixture.makeImage(), let small = RegionGrid(second) {
                    checks["button_36"] = small.delta(from:first,target:nil).box?.contains(targetPoint) == true
                }
                fixture.fill(CGRect(x:1100,y:380,width:440,height:280))
                if let third = fixture.makeImage(), let both = RegionGrid(third) {
                    checks["button_over_ad"] = both.delta(from:first,target:targetPoint).box?.contains(targetPoint) == true &&
                        both.delta(from:first,target:nil).box?.contains(targetPoint) == false
                }
            }
        }
        var live = SceneAnchor(token:81,sample:SceneSample(coarse:base),streamID:streamID,
            baselineSeq:3,baselineAt:baselineAt,continuous:true)
        let firstWake = live.consume(different,stream:streamID,seq:5,at:after)
        let later = CMTime(value:300,timescale:1000)
        checks["continuous_same_quiet"] = firstWake != nil && live.consume(different,stream:streamID,seq:6,at:later) == nil
        let secondWake = live.consume(SceneSample(coarse:base),stream:streamID,seq:7,at:later)
        checks["continuous_return"] = secondWake?["previous_seq"] as? UInt64 == 5 && secondWake?["baseline_seq"] as? UInt64 == 3
        checks["continuous_stale"] = live.consume(different,stream:streamID,seq:6,at:later) == nil
        for pid:pid_t in [0,-1] {
            do {
                _ = try resolveTarget(pidArg:pid,appQuery:"TextEdit",allowFrontmost:true)
                checks["reject_pid_\(pid)"] = false
            } catch let e as DriverError { checks["reject_pid_\(pid)"] = e.code == "E_INVALID_PID" }
            catch { checks["reject_pid_\(pid)"] = false }
        }
        if let ctx = CGContext(data:nil,width:1600,height:1000,bitsPerComponent:8,bytesPerRow:0,
                     space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) {
            func render(_ rect:CGRect, dot:Bool) -> RegionGrid {
                ctx.setFillColor(red:1,green:1,blue:1,alpha:1)
                ctx.fill(CGRect(x:0,y:0,width:1600,height:1000))
                ctx.setFillColor(red:dot ? 0.93 : 0.09,green:0.18,blue:0.2,alpha:1)
                if dot { ctx.fillEllipse(in:rect) } else { ctx.fill(rect) }
                return RegionGrid(ctx.makeImage()!)!
            }
            let white = render(.zero,dot:false)
            let dotHits = (0..<16).filter { i in
                render(CGRect(x:1400+i,y:854+i,width:8,height:8),dot:true).delta(from:white,target:nil).box != nil
            }
            checks["tiny_status_indicator"] = dotHits.count == 16
            checks["caret_2x20"] = (0..<16).allSatisfy { i in
                render(CGRect(x:400+i,y:500,width:2,height:20),dot:false).delta(from:white,target:nil).box == nil
            }
            let tight = render(CGRect(x:40,y:924,width:36,height:36),dot:false).delta(from:white,target:nil).box
            checks["tight_bounds"] = tight.map { $0.width < 40 && $0.height < 55 && $0.contains(CGPoint(x:36,y:58)) } ?? false
        }
        checks["empty_field_expected"] = pendingInsertion("",selection:nil,text:"abc") == "abc"
        checks["missing_field_unknown"] = pendingInsertion(nil,selection:nil,text:"abc") == nil
        checks["unknown_selection_no_guess"] = pendingInsertion("prev",selection:nil,text:"abc") == nil
        checks["web_placeholder"] = webFieldFallback { ["AXPlaceholderValue":" 收件人 ","AXDOMIdentifier":"to"][$0] } == "收件人"
        checks["web_dom_id"] = webFieldFallback { ["AXDOMIdentifier":"subj"][$0] } == "subj"
        checks["web_no_value_label"] = webFieldFallback { ["AXValue":"内容"][$0] }.isEmpty
        checks["toolbar_role_rejected"] = !browserFieldAllowed(role:"AXTextField",inWebArea:false,requestedName:"")
        checks["explicit_toolbar"] = browserFieldAllowed(role:"AXTextField",inWebArea:false,requestedName:"地址和搜索栏")
        checks["web_field_allowed"] = browserFieldAllowed(role:"AXTextField",inWebArea:true,requestedName:"")
        var targeted = SceneAnchor(token:91,sample:SceneSample(coarse:base,fine:blank),streamID:streamID,
                                   baselineSeq:1,baselineAt:baselineAt,target:CGPoint(x:990,y:990))
        let selected = targeted.consume(SceneSample(coarse:base,fine:regions),stream:streamID,seq:2,at:after)
        checks["event_region_target"] = (selected?["change_box"] as? [Int])?.last == 1000
        var splitCaret = blank.pixels
        for y in 16..<20 { for x in 0..<2 { splitCaret[y*192+x] = 70 } }
        checks["split_caret"] = RegionGrid(pixels:splitCaret).delta(from:blank,target:nil).box == nil
        checks["web_ax_warm_skip"] = webAXRetryOffsets(elapsed:2.31).isEmpty
        checks["web_ax_cold_budget"] = webAXRetryOffsets(elapsed:0.33) == [2.05,2.30]
        checks["region_target_point"] = (try? normalizedRegionTarget([125.5,900])) == CGPoint(x:125.5,y:900)
        checks["region_target_box_rejected"] = (try? normalizedRegionTarget([0,0,3,4])) == nil
        checks["region_target_bool_rejected"] = (try? normalizedRegionTarget([true, false])) == nil
        checks["region_target_bounds"] = (try? normalizedRegionTarget([-1,1001])) == nil
        let ok = checks.count == 128 && checks.values.allSatisfy { $0 }
        emit(["self_test": suite, "ok": ok, "checks": checks])
        return ok ? 0 : 1

    case "permission":
        // 强制三项中的两项为未授权，回包中文引导文案原样输出。
        let advice = PermissionAdvisor.advice(axTrusted: false, screenCapture: false, inputTap: true)
        emit(["self_test": "permission", "advice": advice])
        return 0

    default:
        FileHandle.standardError.write("未知 self-test 套件：\(suite)（可用 layout / policy / cpu / headless / headless_queue / platform / state / control / permission）\n".data(using: .utf8)!)
        return 2
    }
}

// ---------------------------------------------------------------------------
// 本地输入循环：helper.dispatchOp 的 switch 在不可改的 helper.swift 内，这里在分发前
// 拦截 op=="monitor" 转调 opMonitor；其余请求走 helper 的 handle(_:)。
// ---------------------------------------------------------------------------

func runHeadlessLoop(_ body: @escaping @Sendable () -> Void) {
    // Keep the run loop alive before the first capture timer is installed.
    let port = Port()
    RunLoop.main.add(port, forMode:.default)
    Thread.detachNewThread(body)
    CFRunLoopRun()
    port.invalidate()
}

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
        if op == "monitor" && !hasTestWindowRestriction {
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
            autoreleasepool { emit(handle(req)) }
        }
    }
    releaseBrowserAX()
    // Release metadata even if the host closes before the UI queue drains.
    if uiClaim?.active == true {
        UIInstanceLock.release(lockURL:UIInstanceLock.defaultURL(),ownPid:getpid())
    }
    // stdin 关了＝宿主不要我们了。先收掉浮层再退，别留孤儿。
    DispatchQueue.main.async { exit(0) }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

// Help must exit before taking ownership of an active desktop session.
if CommandLine.arguments.dropFirst().contains(where: { $0 == "--help" || $0 == "-h" }) {
    print("laji-cu [--headless | --ui] [--session NAME] [--pidfile PATH] | --preview-controls | --self-test SUITE")
    print("Reads one JSON request per line from stdin. Use --headless for diagnostics.")
    exit(0)
}

// Local UI smoke test. No event tap, screen capture or desktop actions.
if CommandLine.arguments.dropFirst().elementsEqual(["--preview-controls"]) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    guard !NSScreen.screens.isEmpty else {
        FileHandle.standardError.write(Data("没有可用的桌面显示器。\n".utf8))
        exit(1)
    }
    FocusPolicy.shared.reload()
    guard FocusPolicy.shared.canShowPanel else {
        FileHandle.standardError.write(Data("当前专注策略隐藏了控制条。\n".utf8))
        exit(1)
    }
    let target = DesktopControl.Target(runID: "preview", taskID: nil)
    Indicator.shared.start()
    _ = NotificationCenter.default.addObserver(forName: NSApplication.didFinishLaunchingNotification,
                                                           object: app, queue: .main) { _ in
        Indicator.shared.note(target: target, pid: 0, app: "Laji · 控制条预览", action: "试试暂停、继续或停止")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
            Indicator.shared.reportPreview()
        }
    }
    _ = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { timer in
        if DesktopControl.shared.state(target) == .stopped {
            timer.invalidate()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.3) { exit(0) }
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { exit(0) }
    app.run()
    exit(0)
}

let opts = parseCli(CommandLine.arguments)

if let suite = opts.selfTest {
    exit(runSelfTest(suite))
}

// stderr 只写真正要人看的启动信息，模型看不到它。
FileHandle.standardError.write("laji-cu \(VERSION) ready\n".data(using: .utf8)!)

// Retest drivers must not replay saved desktop state or clean up another session.
if !hasTestWindowRestriction {
    installShadowCleanup()
    Shadow.shared.recover()
    watchForDeadInstance(pidfile: opts.pidfile)
}
if !missingTestWindowBinding { InputGate.shared.install() }

// pidfile（调用方拿 pid 用；headless / UI 都可写）。
if !hasTestWindowRestriction, let pf = opts.pidfile {
    try? "\(getpid())\n".write(toFile: pf, atomically: true, encoding: .utf8)
}

// UI 决策：--headless / --ui=0 / LAJI_CU_UI=0 关 UI；--ui=1 显式开。
let envUIOff = ProcessInfo.processInfo.environment["LAJI_CU_UI"] == "0"
var wantUI = !opts.headless && opts.uiExplicit != false && !envUIOff
if opts.uiExplicit == true { wantUI = true }
if missingTestWindowBinding { wantUI = false }

let showControls = wantUI
var uiClaim: UIInstanceLock.Claim?
if wantUI && !hasTestWindowRestriction {
    uiClaim = UIInstanceLock.claim(lockURL: UIInstanceLock.defaultURL(),
                                    ownPid: getpid(), session: opts.session)
    if let claim = uiClaim, !claim.active {
        // 第二个带 UI 的启动请求：仅显示本进程控制条，不抢、不顶掉已有实例、不碰锁文件。
        FileHandle.standardError.write(
            "laji-cu: 已有 UI 实例 pid=\(claim.holderPid ?? -1)，本实例仅显示本进程控制条（不抢、不顶掉）。\n"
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

if showControls {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)      // 菜单栏常驻，不进 Dock
    FocusPolicy.shared.reload()
    if wantUI && !hasTestWindowRestriction {
        MonitorMenu.shared.install()
        MonitorDock.shared.start()
    }
    Indicator.shared.start()
    Thread.detachNewThread { runInputLoop() }
    app.run()
} else {
    // ScreenCaptureKit binding and teardown run on MainActor even without
    // AppKit. Blocking stdin or frame waits here would starve that queue.
    runHeadlessLoop { runInputLoop() }
}
