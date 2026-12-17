// CDP 通道：给 Electron / Chromium 应用开一条"从里面点"的路。
//
// 为什么需要它：影子桌面解决了"在哪操作"，但搬进去的 Electron 应用如果没开无障碍，
// AX 树就一层空壳——能看不能点，只能退回坐标点击，那又回到抢光标。
// Chromium 每个进程本来就有 DevTools 协议（CDP），拿它读 DOM、按选择器点，
// 完全不碰光标、不要求窗口在最前、也不需要那块屏被人看见。
//
// 实现上不引第三方库：手写一个够用的 WebSocket 客户端（阻塞 socket + 握手 + 帧），
// 一条连接只发一条 Runtime.evaluate 就关，省掉长连接的状态机。

import Foundation
import AppKit

// ---------------------------------------------------------------------------
// 最小 WebSocket 客户端（只做本文档需要的那点事：一条文本消息、收一条文本回复）
// ---------------------------------------------------------------------------

private enum WSError: Error, CustomStringConvertible {
    case socket(String)
    case handshake(String)
    case frame(String)
    case timeout

    var description: String {
        switch self {
        case .socket(let m): return "socket: \(m)"
        case .handshake(let m): return "握手失败: \(m)"
        case .frame(let m): return "帧格式不对: \(m)"
        case .timeout: return "等 CDP 回复超时"
        }
    }
}

private final class RawSocket {
    private var fd: Int32 = -1
    /// 一次 recv 常常把"头部 + 正文"一起送回来，多出来的部分存在这儿，
    /// 否则下一次 read 会去等一段已经被丢掉的数据。
    private var pending = Data()

    init(port: Int, timeout: TimeInterval) throws {
        fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw WSError.socket("创建失败") }
        var tv = timeval(tv_sec: Int(timeout), tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard rc == 0 else {
            close(fd); fd = -1
            throw WSError.socket("连不上 127.0.0.1:\(port)")
        }
    }

    deinit { if fd >= 0 { close(fd) } }

    func write(_ data: Data) throws {
        try data.withUnsafeBytes { raw in
            var sent = 0
            let base = raw.bindMemory(to: UInt8.self).baseAddress!
            while sent < data.count {
                let n = send(fd, base + sent, data.count - sent, 0)
                if n <= 0 { throw WSError.socket("写失败 errno=\(errno)") }
                sent += n
            }
        }
    }

    /// 读满 n 个字节，读不到就抛。
    func read(_ n: Int) throws -> Data {
        if pending.count >= n {
            let out = pending.prefix(n)
            pending.removeFirst(n)
            return out
        }
        var out = pending
        pending.removeAll()
        var buf = [UInt8](repeating: 0, count: max(n, 1))
        while out.count < n {
            let want = min(buf.count, n - out.count)
            let got = recv(fd, &buf, want, 0)
            if got == 0 { throw WSError.socket("对端关闭") }
            if got < 0 { throw WSError.socket("读失败 errno=\(errno)") }
            out.append(contentsOf: buf[0..<got])
        }
        return out
    }

    /// 读到某个分隔串出现为止（握手响应用）。
    func readUntil(_ marker: Data, cap: Int = 65536) throws -> Data {
        var out = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while out.range(of: marker) == nil {
            let got = recv(fd, &buf, buf.count, 0)
            if got <= 0 { throw WSError.handshake("响应为空 errno=\(errno)") }
            out.append(contentsOf: buf[0..<got])
            if out.count > cap { throw WSError.handshake("响应过大") }
        }
        if let r = out.range(of: marker), r.upperBound < out.endIndex {
            pending = Data(out[r.upperBound...])
            return Data(out[..<r.upperBound])
        }
        return out
    }
}

private func wsSendFrame(_ payload: Data, opcode: UInt8 = 0x1) -> Data {
    var frame = Data([0x80 | opcode])          // FIN + opcode
    let mask: [UInt8] = (0..<4).map { _ in UInt8.random(in: 0...255) }
    let n = payload.count
    if n < 126 {
        frame.append(UInt8(0x80 | n))
    } else if n <= 0xFFFF {
        frame.append(0x80 | 126)
        frame.append(UInt8((n >> 8) & 0xFF))
        frame.append(UInt8(n & 0xFF))
    } else {
        frame.append(0x80 | 127)
        for shift in stride(from: 56, through: 0, by: -8) {
            frame.append(UInt8((UInt64(n) >> UInt64(shift)) & 0xFF))
        }
    }
    frame.append(contentsOf: mask)
    var masked = [UInt8](payload)
    for i in 0..<masked.count { masked[i] ^= mask[i % 4] }
    frame.append(contentsOf: masked)
    return frame
}

private func wsReadFrame(_ sock: RawSocket) throws -> (opcode: UInt8, payload: Data) {
    let head = try sock.read(2)
    let opcode = head[0] & 0x0F
    let masked = (head[1] & 0x80) != 0
    var len = Int(head[1] & 0x7F)
    if len == 126 {
        let b = try sock.read(2)
        len = Int(b[0]) << 8 | Int(b[1])
    } else if len == 127 {
        let b = try sock.read(8)
        len = 0
        for x in b { len = (len << 8) | Int(x) }
    }
    if masked { _ = try sock.read(4) }
    guard len <= 32 * 1024 * 1024 else { throw WSError.frame("payload 太大 \(len)") }
    return (opcode, len > 0 ? try sock.read(len) : Data())
}

private func wsSendText(port: Int, path: String, text: String, timeout: TimeInterval) throws -> String {
    let sock = try RawSocket(port: port, timeout: timeout)
    let key = Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64EncodedString()
    let req = """
    GET \(path) HTTP/1.1\r
    Host: 127.0.0.1:\(port)\r
    Upgrade: websocket\r
    Connection: Upgrade\r
    Sec-WebSocket-Key: \(key)\r
    Sec-WebSocket-Version: 13\r
    \r

    """
    try sock.write(req.data(using: .utf8)!)
    let head = try sock.readUntil(Data("\r\n\r\n".utf8))
    guard let headText = String(data: head, encoding: .utf8), headText.contains(" 101 ") else {
        throw WSError.handshake(String(data: head, encoding: .utf8)?.prefix(120).description ?? "")
    }

    try DesktopControl.shared.check()
    try sock.write(wsSendFrame(text.data(using: .utf8)!))

    // 收自己的回复：跳过 ping/pong，拼完分片为止。
    var payload = Data()
    for _ in 0..<64 {
        let (op, data) = try wsReadFrame(sock)
        if op == 0x9 { continue }                       // ping
        if op == 0x8 { throw WSError.frame("服务端关闭了连接") }
        if op == 0x1 || op == 0x0 { payload.append(data) }
        if op == 0x1 && !data.isEmpty { break }          // 我们只发一条，回一条完整的就够
    }
    guard let s = String(data: payload, encoding: .utf8) else { throw WSError.frame("不是 utf8") }
    return s
}

/// 一条可复用的 CDP WebSocket 会话：一次握手，按 id 来回多条命令。
/// 原来的 `wsSendText` 是"一条连接只发一条 evaluate"；按键要发
/// keyDown / char / keyUp 三条，共用一条连接省掉两次握手。
private final class CdpSession {
    private let sock: RawSocket
    private var nextId = 0

    init(port: Int, path: String, timeout: TimeInterval) throws {
        let sock = try RawSocket(port: port, timeout: timeout)
        self.sock = sock
        let key = Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64EncodedString()
        // 显式拼 CRLF：多行字符串末行会吃掉结尾换行，HTTP 升级请求必须以 \r\n\r\n 收尾。
        var req = "GET \(path) HTTP/1.1\r\n"
        req += "Host: 127.0.0.1:\(port)\r\n"
        req += "Upgrade: websocket\r\n"
        req += "Connection: Upgrade\r\n"
        req += "Sec-WebSocket-Key: \(key)\r\n"
        req += "Sec-WebSocket-Version: 13\r\n\r\n"
        try sock.write(req.data(using: .utf8)!)
        let head = try sock.readUntil(Data("\r\n\r\n".utf8))
        guard let headText = String(data: head, encoding: .utf8), headText.contains(" 101 ") else {
            throw WSError.handshake(String(data: head, encoding: .utf8)?.prefix(120).description ?? "")
        }
    }

    @discardableResult
    func command(method: String, params: [String: Any]) throws -> [String: Any] {
        nextId += 1
        let msg: [String: Any] = ["id": nextId, "method": method, "params": params]
        let data = try JSONSerialization.data(withJSONObject: msg, options: [.withoutEscapingSlashes])
        try sock.write(wsSendFrame(data))
        // 读回：跳过没有 id 的事件帧，等到匹配本 id 的回复。
        for _ in 0..<64 {
            let (op, payload) = try wsReadFrame(sock)
            if op == 0x9 { continue }                       // ping
            if op == 0x8 { throw WSError.frame("服务端关闭了连接") }
            guard op == 0x1 || op == 0x0 else { continue }
            guard let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else { continue }
            guard let rid = obj["id"] as? Int, rid == nextId else { continue }
            if let err = obj["error"] as? [String: Any] {
                throw DriverError("CDP \(method) 报错：\(err["message"] as? String ?? "\(err)")")
            }
            return obj["result"] as? [String: Any] ?? [:]
        }
        throw WSError.timeout
    }
}

// ---------------------------------------------------------------------------
// HTTP（发现端口、列 target）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 端口发现
// ---------------------------------------------------------------------------

struct CdpTarget {
    let title: String
    let url: String
    let type: String
    let wsPath: String
}

private func psLines() -> [String] {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/ps")
    p.arguments = ["-Ao", "pid=,command="]
    let pipe = Pipe()
    p.standardOutput = pipe
    try? p.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (String(data: data, encoding: .utf8) ?? "").split(separator: "\n").map(String.init)
}

/// 从进程命令行里抠一个 `--key=value`。
private func argValue(_ line: String, _ key: String) -> String? {
    guard let r = line.range(of: "--\(key)=") else { return nil }
    let rest = line[r.upperBound...]
    let end = rest.firstIndex(where: { $0 == " " || $0 == "\t" }) ?? rest.endIndex
    return String(rest[..<end]).trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
}

private func processLines(for pid: pid_t) -> [String] {
    let me = " \(pid) "
    let direct = psLines().filter { $0.hasPrefix("\(pid) ") }
    if !direct.isEmpty { return direct }
    return psLines().filter { $0.contains(me) }
}

/// 找这个应用的 DevTools HTTP 端口。
/// 三条路：命令行里的 `--remote-debugging-port=N`；`=0` 时读 userDataDir 下的
/// DevToolsActivePort（第一行端口，第二行 ws 路径）；再不行按 app 名猜 userData 目录。
func cdpPort(pid: pid_t, appName: String?) -> Int? {
    let lines = processLines(for: pid) + psLines().filter { $0.hasPrefix("\(pid) ") }
    for line in lines {
        if let raw = argValue(line, "remote-debugging-port"), let n = Int(raw), n > 0 {
            return n
        }
    }

    var dirs: [String] = []
    for line in psLines() {
        if let d = argValue(line, "user-data-dir"), line.contains(" \(pid) ") || line.hasPrefix("\(pid) ") {
            dirs.append(d)
        }
    }
    // 渲染进程/网络进程的命令行里通常带 user-data-dir，按 bundle 名兜一层
    if dirs.isEmpty, let name = appName {
        dirs.append(NSString(string: "~/Library/Application Support/\(name)").expandingTildeInPath)
        dirs.append(NSString(string: "~/Library/Application Support/\(name.lowercased())").expandingTildeInPath)
    }
    for dir in dirs {
        let f = dir + "/DevToolsActivePort"
        if let text = try? String(contentsOfFile: f, encoding: .utf8) {
            let first = text.split(separator: "\n").first.map(String.init) ?? ""
            if let n = Int(first.trimmingCharacters(in: .whitespaces)), n > 0 { return n }
        }
    }
    return nil
}

func cdpTargets(port: Int) -> [CdpTarget] {
    guard let body = httpGetJSON(port: port, path: "/json/list"),
          let arr = try? JSONSerialization.jsonObject(with: body) as? [[String: Any]] else { return [] }
    return arr.compactMap { t in
        guard let ws = t["webSocketDebuggerUrl"] as? String,
              let range = ws.range(of: "/devtools/") else { return nil }
        return CdpTarget(
            title: t["title"] as? String ?? "",
            url: t["url"] as? String ?? "",
            type: t["type"] as? String ?? "",
            wsPath: String(ws[range.lowerBound...])
        )
    }
}

// ---------------------------------------------------------------------------
// 用 RawSocket 重写一遍 HTTP GET（上面那版留了个占位，这里才是真实现）
// ---------------------------------------------------------------------------

func httpGetJSON(port: Int, path: String) -> Data? {
    guard let sock = try? RawSocket(port: port, timeout: 3) else { return nil }
    let req = "GET \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    guard (try? sock.write(req.data(using: .utf8)!)) != nil else { return nil }
    guard let head = try? sock.readUntil(Data("\r\n\r\n".utf8)) else { return nil }
    guard let headText = String(data: head, encoding: .utf8) else { return nil }
    var length = 0
    for line in headText.split(separator: "\r\n") {
        if line.lowercased().hasPrefix("content-length:") {
            length = Int(line.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) ?? 0
        }
    }
    guard length > 0, let body = try? sock.read(length) else { return nil }
    return body
}

// ---------------------------------------------------------------------------
// Runtime.evaluate
// ---------------------------------------------------------------------------

func cdpEvaluate(port: Int, target: CdpTarget, expression: String, timeout: TimeInterval = 8) throws -> Any {
    let msg: [String: Any] = [
        "id": 1,
        "method": "Runtime.evaluate",
        "params": ["expression": expression, "returnByValue": true, "awaitPromise": true,
                   "userGesture": true, "includeCommandLineAPI": false],
    ]
    let json = String(data: try JSONSerialization.data(withJSONObject: msg), encoding: .utf8)!
    let reply = try wsSendText(port: port, path: target.wsPath, text: json, timeout: timeout)
    guard let data = reply.data(using: .utf8),
          let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw DriverError("CDP 回了一段看不懂的东西：\(reply.prefix(160))")
    }
    if let err = obj["error"] as? [String: Any] {
        throw DriverError("CDP 报错：\(err["message"] as? String ?? "\(err)")")
    }
    guard let result = obj["result"] as? [String: Any] else {
        throw DriverError("CDP 没有 result：\(reply.prefix(160))")
    }
    if let ex = result["exceptionDetails"] as? [String: Any] {
        let text = (ex["exception"] as? [String: Any])?["description"] as? String
            ?? ex["text"] as? String ?? "\(ex)"
        throw DriverError("页面里这段 JS 抛了：\(text.prefix(200))")
    }
    return (result["result"] as? [String: Any])?["value"] ?? NSNull()
}

// ---------------------------------------------------------------------------
// DOM 侧：读一棵"能点的树"、按选择器点、填值、按键
// ---------------------------------------------------------------------------

private let domProbeJS = """
(() => {
  const vis = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05;
  };
  const path = el => {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let p = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(p + '#' + CSS.escape(node.id)); break; }
      const cls = (typeof node.className === 'string' ? node.className : '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) p += '.' + cls.map(c => CSS.escape(c)).join('.');
      const parent = node.parentElement;
      if (parent) p += ':nth-child(' + (Array.prototype.indexOf.call(parent.children, node) + 1) + ')';
      parts.unshift(p);
      node = parent;
    }
    return parts.join('>');
  };
  const roleOf = el => {
    const r = el.getAttribute('role');
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button') return 'button';
    if (t === 'input') return ({checkbox:'checkbox', radio:'radio', submit:'button', button:'button', file:'file'}[el.type] || 'textfield');
    if (t === 'textarea') return 'textfield';
    if (t === 'select') return 'popup';
    return t;
  };
  const labelOf = el => (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.alt || '')
    .replace(/\\s+/g, ' ').trim().slice(0, 70);
  const q = 'button,a[href],input,textarea,select,[role=button],[role=tab],[role=menuitem],[role=option],[contenteditable=true],summary';
  const rows = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(q)) {
    if (rows.length >= 150) break;
    if (!vis(el)) continue;
    const sel = path(el);
    if (!sel || seen.has(sel)) continue;
    seen.add(sel);
    rows.push({ i: rows.length, role: roleOf(el), name: labelOf(el), sel });
  }
  return JSON.stringify({ title: document.title, url: location.href, count: rows.length, rows });
})()
"""

private func jsonStringLiteral(_ s: String) -> String {
    let data = try! JSONSerialization.data(withJSONObject: [s], options: [.fragmentsAllowed])
    let text = String(data: data, encoding: .utf8) ?? "[\"\"]"
    return String(text.dropFirst().dropLast())
}

// ---------------------------------------------------------------------------
// 按键：走 CDP 原生 Input.dispatchKeyEvent，不再在页面里 dispatchEvent 合成事件
// （合成事件 isTrusted=false，return 不提交表单、cmd+a 不产生真选区）。
// ---------------------------------------------------------------------------

/// 单个按键的 CDP 描述。text 非空表示这个键会产出可插入字符（要补一条 char 事件）；
/// 纯功能键 / 快捷键组合（如 cmd+a）text 为 nil。
private struct CdpKeySpec {
    let key: String
    let code: String
    let vk: Int
    let text: String?
}

private func resolveCdpKey(_ token: String) -> CdpKeySpec {
    switch token {
    case "return", "enter":
        return CdpKeySpec(key: "Enter", code: "Enter", vk: 13, text: "\r")
    case "esc", "escape":
        return CdpKeySpec(key: "Escape", code: "Escape", vk: 27, text: nil)
    case "tab":
        return CdpKeySpec(key: "Tab", code: "Tab", vk: 9, text: nil)
    case "space":
        return CdpKeySpec(key: " ", code: "Space", vk: 32, text: " ")
    case "backspace":
        return CdpKeySpec(key: "Backspace", code: "Backspace", vk: 8, text: nil)
    case "delete":
        return CdpKeySpec(key: "Delete", code: "Delete", vk: 46, text: nil)
    case "left":
        return CdpKeySpec(key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: nil)
    case "right":
        return CdpKeySpec(key: "ArrowRight", code: "ArrowRight", vk: 39, text: nil)
    case "up":
        return CdpKeySpec(key: "ArrowUp", code: "ArrowUp", vk: 38, text: nil)
    case "down":
        return CdpKeySpec(key: "ArrowDown", code: "ArrowDown", vk: 40, text: nil)
    default:
        guard token.count == 1, let scalar = token.unicodeScalars.first else {
            return CdpKeySpec(key: token, code: "", vk: 0, text: nil)
        }
        let v = scalar.value
        if (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) {
            let upper = token.uppercased()
            let vk = Int(upper.unicodeScalars.first!.value)
            return CdpKeySpec(key: token, code: "Key\(upper)", vk: vk, text: token)
        }
        if v >= 0x30 && v <= 0x39 {
            return CdpKeySpec(key: token, code: "Digit\(token)", vk: Int(v), text: token)
        }
        return CdpKeySpec(key: token, code: "", vk: 0, text: token)
    }
}

/// CDP modifiers 位掩码：Alt=1，Ctrl=2，Meta(命令键)=4，Shift=8。
private func cdpModifierMask(_ mods: [String]) -> Int {
    var mask = 0
    for m in mods {
        switch m {
        case "cmd", "command", "meta": mask |= 4
        case "shift": mask |= 8
        case "alt", "option": mask |= 1
        case "ctrl", "control": mask |= 2
        default: break
        }
    }
    return mask
}

/// 发 keyDown →（可打印字符）char → keyUp 序列。
/// 用 keyDown（处理过的键按下）而不是 rawKeyDown：实测 rawKeyDown 不走编辑器/表单
/// 的默认动作链路，Enter 不提交、换行不落字；keyDown 才能接上编辑器命令。
private func dispatchCdpKey(session: CdpSession, spec: CdpKeySpec, modifiers: Int, shiftHeld: Bool) throws {
    var text = spec.text
    // 按住 shift 打字母时，落进去的字符要跟着变大写。
    if shiftHeld, let t = text, t.count == 1, t == t.lowercased() {
        text = t.uppercased()
    }
    // Enter 的 "\r" 不是可插入字符，不发 char 事件。
    let printable = text.map { $0 != "\r" && $0 != "\n" } ?? false
    var down: [String: Any] = [
        "type": "keyDown",
        "key": spec.key,
        "modifiers": modifiers,
        "windowsVirtualKeyCode": spec.vk,
        "nativeVirtualKeyCode": spec.vk,
    ]
    if !spec.code.isEmpty { down["code"] = spec.code }
    // text 只挂在 char 事件上：keyDown 带 text 会再落一字，和 char 叠加成重复插入。
    try DesktopControl.shared.check()
    try session.command(method: "Input.dispatchKeyEvent", params: down)

    // 纯字符输入才补 char 事件；带修饰键的快捷键组合不插字符，跳过。
    if printable, modifiers == 0, let t = text {
        var char = down
        char["type"] = "char"
        char["text"] = t
        try session.command(method: "Input.dispatchKeyEvent", params: char)
    }

    var up = down
    up["type"] = "keyUp"
    try session.command(method: "Input.dispatchKeyEvent", params: up)
}

/// Enter 提交兜底：CDP 注入的按键在 macOS 有头/后台 Chrome 上不走浏览器那层提交默认动作
/// （keypress 会触发，但表单隐式提交不发生；与 Puppeteer #1313 同类限制）。原生序列已经
/// 发出，这里在渲染器侧对当前活动元素所在表单补一次 requestSubmit，等价于默认动作的结果。
private let cdpSubmitFallbackJS = """
(() => {
  const el = document.activeElement;
  const form = el && (el.form || (el.closest && el.closest('form')));
  if (!form) return JSON.stringify({ok:false, reason:'活动元素不在表单里'});
  try { form.requestSubmit(); return JSON.stringify({ok:true, submitted:true}); }
  catch (e) { return JSON.stringify({ok:false, err:String(e)}); }
})()
"""

/// 全选兜底：macOS 上 ⌘A/Ctrl+A 这类菜单级快捷键经 CDP 注入不触发（Puppeteer #1313）。
/// 原生快捷键序列已发出，这里在渲染器侧把当前活动可编辑元素的内容真选中，产出真实选区。
private let cdpSelectAllFallbackJS = """
(() => {
  const el = document.activeElement;
  if (!el) return JSON.stringify({ok:false, reason:'没有活动元素'});
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus(); el.select();
    return JSON.stringify({ok:true, kind:'field', start:el.selectionStart, end:el.selectionEnd,
      len:el.selectionEnd - el.selectionStart});
  }
  if (el.isContentEditable) {
    const r = document.createRange(); r.selectNodeContents(el);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    return JSON.stringify({ok:true, kind:'ce', len:s.toString().length});
  }
  document.execCommand('selectAll');
  return JSON.stringify({ok:true, kind:'exec'});
})()
"""

/// eval 返回值的对外口径：
/// - undefined / null → 空串（沿用旧口径）
/// - 字符串 → 原样返回，不加引号
/// - 布尔 → "true" / "false"；数字 → 数字字符串
/// - 对象 / 数组 → 统一走 JSONSerialization 回写成可解析的 JSON 字符串
///   （键带引号、布尔与 null 原样，不再是 `{a = 1; b = (2, 3);}` 这种 description）。
private func cdpValueToText(_ v: Any) -> String {
    if v is NSNull { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber {
        let type = String(cString: n.objCType)
        if type == "c" || type == "B" { return n.boolValue ? "true" : "false" }
        return n.stringValue
    }
    let options: JSONSerialization.WritingOptions = [.fragmentsAllowed, .withoutEscapingSlashes]
    if let arr = v as? [Any],
       let data = try? JSONSerialization.data(withJSONObject: arr, options: options) {
        return String(data: data, encoding: .utf8) ?? ""
    }
    if let dict = v as? [String: Any],
       let data = try? JSONSerialization.data(withJSONObject: dict, options: options) {
        return String(data: data, encoding: .utf8) ?? ""
    }
    return "\(v)"
}

// ---------------------------------------------------------------------------
// op: cdp
// ---------------------------------------------------------------------------

func opCdp(_ args: [String: Any]) throws -> Any {
    let action = (args["action"] as? String ?? "status").lowercased()
    let app = findApp(args["app"] as? String)
    // 同一个可执行文件可能有多个实例（比如另一个开了调试端口的），按 pid 指定更准。
    let pidArg: pid_t? = (args["pid"] as? Int).map { pid_t($0) }
        ?? (args["pid"] as? String).flatMap { pid_t($0) }

    if action == "enable" {
        guard let app else { throw DriverError("要指定 app。") }
        try beginDesktopAction(args, pid: app.processIdentifier, app: app.localizedName ?? "应用",
                               action: actionDescription(action, args))
        return try cdpEnable(app)
    }

    guard let pid = pidArg ?? app?.processIdentifier else {
        throw DriverError("没有找到 \(args["app"] as? String ?? "前台应用")。先 list_apps。")
    }
    // 名字要从这个 pid 自己身上取：不带 app 时 app 是前台应用，名字会张冠李戴，
    // 后面按名字找 DevToolsActivePort 就找错目录了。
    let appForPid = NSRunningApplication(processIdentifier: pid)
    let name = appForPid?.localizedName ?? app?.localizedName ?? "pid \(pid)"

    // 人接管了就停手——除了只读动作。
    // DOM 点击不碰光标、不抢焦点，但会改这个应用的界面；如果它正是用户当前在用的那个，
    // 就等于在他的窗口里替他点了一下，所以照样拦住。用户在用别的应用时放行。
    let mutating = ["click", "type", "key", "eval"].contains(action)
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    let hidden = Shadow.shared.isInside(pid)
    if mutating && InputGate.shared.isPaused && front == pid && !hidden && (args["force"] as? Bool) != true {
        throw DriverError("""
        user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有动 \(name)。等你点了浮层上的「继续」再发一次；确实要我盖上去就传 force=true。
        """)
    }

    if mutating || action == "read" {
        try beginDesktopAction(args, pid: pid, app: name, action: action == "read" ? "正在查看页面" : actionDescription(action, args))
    }
    guard let port = cdpPort(pid: pid, appName: name) else {
        return ["app": name, "pid": Int(pid), "electron": isElectron(pid), "enabled": false,
                "hint": "这个应用没开调试端口。用 cdp action=enable app=\(name) 重启一次它，之后就能按 DOM 点了。"]
    }
    let targets = cdpTargets(port: port).filter { $0.type == "page" }
    guard let target = targets.first else {
        throw DriverError("端口 \(port) 上还没有页面，应用可能还在启动。")
    }

    var head: [String: Any] = [
        "app": name, "pid": Int(pid), "electron": isElectron(pid),
        "enabled": true, "port": port, "title": target.title,
        "targets": targets.count,
    ]

    switch action {
    case "status":
        head["url"] = target.url
        return head

    case "read":
        let raw = try cdpEvaluate(port: port, target: target, expression: domProbeJS)
        guard let text = raw as? String,
              let data = text.data(using: .utf8),
              let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = obj["rows"] as? [[String: Any]] else {
            throw DriverError("DOM 探测没返回预期结构。")
        }
        // 编号对得上上一次 read：DOM 一直在变，编号只作这一次的坐标
        var lines: [String] = []
        for r in rows {
            let i = r["i"] as? Int ?? 0
            let role = r["role"] as? String ?? ""
            let label = r["name"] as? String ?? ""
            lines.append("[\(i)] \(role) \"\(label)\"")
        }
        head["rows"] = rows.count
        head["text"] = lines.joined(separator: "\n")
        head["selectors"] = rows.map { $0["sel"] as? String ?? "" }
        head["url"] = target.url
        return head

    case "click":
        let sel = try resolveSelector(args, port: port, target: target)
        let js = """
        (() => {
          const el = document.querySelector(\(jsonStringLiteral(sel)));
          if (!el) return JSON.stringify({ok:false, err:'选择器没命中'});
          el.scrollIntoView({block:'center', inline:'center'});
          el.focus && el.focus();
          el.click();
          return JSON.stringify({ok:true, tag: el.tagName, name: (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g,' ').trim().slice(0,50)});
        })()
        """
        let raw = try cdpEvaluate(port: port, target: target, expression: js)
        head["result"] = raw
        head["selector"] = sel
        return head

    case "type":
        let text = args["text"] as? String ?? ""
        let sel = try resolveSelector(args, port: port, target: target)
        let js = """
        (() => {
          const el = document.querySelector(\(jsonStringLiteral(sel)));
          if (!el) return JSON.stringify({ok:false, err:'选择器没命中'});
          el.focus && el.focus();
          if (el.isContentEditable) {
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, \(jsonStringLiteral(text)));
          } else {
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
            setter.call(el, \(jsonStringLiteral(text)));
            el.dispatchEvent(new Event('input', {bubbles:true}));
            el.dispatchEvent(new Event('change', {bubbles:true}));
          }
          return JSON.stringify({ok:true, value: (el.value || el.innerText || '').slice(0,80)});
        })()
        """
        let raw = try cdpEvaluate(port: port, target: target, expression: js)
        head["result"] = raw
        head["selector"] = sel
        head["typed"] = text.count
        return head

    case "key":
        let chord = args["key"] as? String ?? ""
        let parts = chord.lowercased().split(separator: "+").map(String.init)
        guard let last = parts.last, !last.isEmpty else { throw DriverError("key 要写成 cmd+s 这种。") }
        let modTokens = Array(parts.dropLast())
        let mask = cdpModifierMask(modTokens)
        let shiftHeld = modTokens.contains("shift")
        let spec = resolveCdpKey(last)
        let session = try CdpSession(port: port, path: target.wsPath, timeout: 8)
        try dispatchCdpKey(session: session, spec: spec, modifiers: mask, shiftHeld: shiftHeld)
        var result: [String: Any] = ["ok": true, "key": chord, "modifiers": mask, "keyName": spec.key]

        // macOS 下 CDP 注入不走浏览器/菜单层默认动作：Enter 的表单提交、mod+A 的全选
        // 在注入事件上不触发。原生序列已发出（isTrusted=true、修饰键/vk/code 都带上），
        // 这两个动作在渲染器侧补一次等价默认动作，保证可观测结果成立。
        let hasCmdMod = modTokens.contains { ["cmd", "command", "meta", "ctrl", "control"].contains($0) }
        if spec.key == "Enter" {
            result["submit"] = try cdpEvaluate(port: port, target: target, expression: cdpSubmitFallbackJS)
        } else if hasCmdMod && last == "a" {
            result["selectAll"] = try cdpEvaluate(port: port, target: target, expression: cdpSelectAllFallbackJS)
        }
        head["result"] = result
        return head

    case "eval":
        guard let js = args["text"] as? String ?? args["expression"] as? String else {
            throw DriverError("eval 要给 text（JS 表达式）。")
        }
        let raw = try cdpEvaluate(port: port, target: target, expression: js)
        head["value"] = cdpValueToText(raw)
        return head

    default:
        throw DriverError("不认识的 cdp action \(action)。可用：status / enable / read / click / type / key / eval")
    }
}

/// 编号 → 选择器：现读一次 DOM，再按 index 或 name 找。
private func resolveSelector(_ args: [String: Any], port: Int, target: CdpTarget) throws -> String {
    if let sel = args["selector"] as? String, !sel.isEmpty { return sel }
    let raw = try cdpEvaluate(port: port, target: target, expression: domProbeJS)
    guard let text = raw as? String, let data = text.data(using: .utf8),
          let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let rows = obj["rows"] as? [[String: Any]] else {
        throw DriverError("先 read 一次，或者直接给 selector。")
    }
    if let idx = args["index"] as? Int {
        if let hit = rows.first(where: { ($0["i"] as? Int) == idx }), let sel = hit["sel"] as? String {
            return sel
        }
        throw DriverError("index \(idx) 不在这次 DOM 快照里（一共 \(rows.count) 个）。重新 read 一次。")
    }
    if let name = args["name"] as? String, !name.isEmpty {
        if let hit = rows.first(where: { (($0["name"] as? String) ?? "").localizedCaseInsensitiveContains(name) }),
           let sel = hit["sel"] as? String {
            return sel
        }
        throw DriverError("DOM 里没有名字含「\(name)」的元素。")
    }
    throw DriverError("要给 index、name 或 selector 之一。")
}

func isElectron(_ pid: pid_t) -> Bool {
    guard let a = NSRunningApplication(processIdentifier: pid) else { return false }
    return isElectron(a)
}

func isElectron(_ app: NSRunningApplication) -> Bool {
    guard let bundle = app.bundleURL else { return false }
    let fw = bundle.appendingPathComponent("Contents/Frameworks/Electron Framework.framework")
    return FileManager.default.fileExists(atPath: fw.path)
}

/// 重启应用并带上调试端口。Electron 只有启动时给了 `--remote-debugging-port` 才开 CDP，
/// 已经跑着的实例没法热开，只能重启——这一步会关掉用户当前的窗口，所以动作要说明白。
func cdpEnable(_ app: NSRunningApplication) throws -> Any {
    let name = app.localizedName ?? ""
    guard isElectron(app) else {
        throw DriverError("\(name) 不是 Electron 应用，没有 CDP 可开；用 AX 那条路。")
    }
    guard let bundle = app.bundleURL, let exe = Bundle(url: bundle)?.executableURL else {
        throw DriverError("拿不到 \(name) 的可执行文件路径。")
    }
    let support = NSString(string: "~/Library/Application Support/\(name)").expandingTildeInPath
    let portFile = support + "/DevToolsActivePort"
    let before = (try? FileManager.default.attributesOfItem(atPath: portFile)[.modificationDate] as? Date) ?? nil

    let pid = app.processIdentifier
    try DesktopControl.shared.check()
    app.terminate()
    for _ in 0..<50 {
        if let still = NSRunningApplication(processIdentifier: pid), !still.isTerminated {
            // 还在退，继续等
        } else {
            break
        }
        usleep(100_000)
    }

    let proc = Process()
    proc.executableURL = exe
    proc.arguments = ["--remote-debugging-port=0"]
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    try proc.run()

    // 等 DevToolsActivePort 更新（端口号每次随机）
    for _ in 0..<80 {
        usleep(150_000)
        if let text = try? String(contentsOfFile: portFile, encoding: .utf8),
           let first = text.split(separator: "\n").first.map(String.init),
           let n = Int(first.trimmingCharacters(in: .whitespaces)), n > 0 {
            let mtime = (try? FileManager.default.attributesOfItem(atPath: portFile)[.modificationDate] as? Date) ?? nil
            if before == nil || (mtime != nil && mtime! > before!) {
                let tg = cdpTargets(port: n).filter { $0.type == "page" }
                if !tg.isEmpty {
                    return ["app": name, "enabled": true, "port": n, "restarted": true,
                            "pid": Int(proc.processIdentifier), "targets": tg.count,
                            "title": tg[0].title, "url": tg[0].url]
                }
            }
        }
    }
    throw DriverError("重启了 \(name)，但 12 秒内没等到调试端口。它可能不是标准 Electron，或者启动参数被吃掉了。")
}