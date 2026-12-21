import AppKit
import ApplicationServices

// The JSONL driver serializes actions. A write with an unknown outcome must not
// authorize a follow-up click, even from a client outside the Rust planner.
private struct PendingWrite {
    let field: AXUIElement?
    let expected: String?
}
private var unresolvedInputs = [String:[pid_t:PendingWrite]]()

func rememberInput(_ pid:pid_t, run:String, field: AXUIElement? = nil, expected: String? = nil) {
    if unresolvedInputs[run]?[pid] != nil { return }
    unresolvedInputs[run,default:[:]][pid] = PendingWrite(field:field,expected:expected)
}
func clearInputGuard(run:String) { unresolvedInputs.removeValue(forKey:run) }

// Only a later, exact read of the same focused field can resolve an ambiguous
// write automatically. No command is replayed and no field content is logged.
func reconcileInput(_ pid:pid_t, run:String) -> String? {
    guard let pending = unresolvedInputs[run]?[pid] else { return nil }
    guard let field = pending.field, let expected = pending.expected, isFrontmost(pid),
          focusedInput(pid).map({CFEqual(field,$0)}) == true,
          documentMatches(readElementValue(field), expected) else { return "uncertain" }
    unresolvedInputs[run]?.removeValue(forKey:pid)
    if unresolvedInputs[run]?.isEmpty == true { clearInputGuard(run:run) }
    return "verified"
}

func guardUncertainInput(_ pid:pid_t, run:String, action:String, chord:String?) throws {
    guard unresolvedInputs[run]?[pid] != nil else { return }
    if ["key","hotkey"].contains(action) {
        let key = chord?.lowercased().replacingOccurrences(of:" ",with:"") ?? ""
        if ["esc","escape"].contains(key) { return }
        if ["cmd+a","cmd+c","command+a","command+c"].contains(key), isFrontmost(pid),
           let field = focusedInput(pid), ["AXTextArea","AXTextField"].contains(axString(field,"AXRole") ?? ""),
           axString(field,"AXSubrole") != "AXSecureTextField" { return }
    }
    throw DriverError("上次输入未核实，请用 read full=true 核对。禁止重发或提交。",code:"E_WRITE_UNCERTAIN")
}

func replacementButton(_ name: String) -> Bool {
    ["全部","全部替换","替换全部","替换","替换并查找","replace","replace all","all","replace & find","replace and find"]
        .contains(name.trimmingCharacters(in:.whitespacesAndNewlines).lowercased())
}

// Only guard TextEdit's replace buttons. The Replace checkbox expands the panel.
func guardReplacement(_ element: AXUIElement, pid: pid_t) throws {
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.TextEdit" else { return }
    var node = element
    for _ in 0..<5 {
        let item = label(node)
        if item.role == "AXButton" && replacementButton(item.name) {
            throw DriverError("替换会改写文稿。请先核对查找串、替换串与影响范围，手动确认替换。", code:"E_CONFIRM_REPLACE")
        }
        if ["AXWindow","AXCheckBox","AXTextField","AXTextArea"].contains(item.role) { break }
        guard let parent = axCopy(node,"AXParent") else { break }
        node = parent as! AXUIElement
    }
}

func guardReplacementPoint(_ point: CGPoint, pid: pid_t) throws {
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.TextEdit" else { return }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(axApp(pid), Float(point.x), Float(point.y), &hit) == .success,
          let element = hit else {
        throw DriverError("无法辨认文稿内的点击目标，未点击。", code:"E_REOBSERVE")
    }
    try guardReplacement(element, pid:pid)
}

func inSheet(_ field: AXUIElement) -> Bool {
    var node = field
    for _ in 0..<16 {
        let role = axString(node,"AXRole")
        if role == "AXSheet" { return true }
        if role == "AXWindow" { break }
        guard let parent = axCopy(node,"AXParent") else { break }
        node = parent as! AXUIElement
    }
    return false
}

// Only use AX insertion for a selected range in a native panel field.
// Never clear a prefilled name or path as a side effect of TYPE.
func insertInSheet(_ input: AXUIElement, text: String, pid: pid_t) throws -> Bool {
    guard axString(input,"AXRole") == "AXTextField", inSheet(input),
          axString(input,"AXSubrole") != "AXSecureTextField" else { return false }
    func writable(_ attr: CFString) -> Bool {
        var result = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(input, attr, &result) == .success && result.boolValue
    }
    let attr: CFString
    let payload: String
    let original = readElementValue(input)
    if writable(kAXSelectedTextAttribute as CFString) {
        attr = kAXSelectedTextAttribute as CFString
        payload = text
    } else if let original, writable(kAXValueAttribute as CFString),
              let rangeValue = axCopy(input, "AXSelectedTextRange"),
              CFGetTypeID(rangeValue) == AXValueGetTypeID() {
        // AX uses UTF-16 offsets. Preserve the unselected filename extension.
        var range = CFRange()
        guard AXValueGetValue(rangeValue as! AXValue, .cfRange, &range),
              range.location >= 0, range.length >= 0,
              range.location <= original.utf16.count, range.length <= original.utf16.count - range.location,
              let selection = TextInsertion(original,location:range.location,length:range.length)
        else { throw DriverError("无法校验面板选区，未输入。",code:"E_REOBSERVE") }
        attr = kAXValueAttribute as CFString
        payload = selection.expected(text)
    } else {
        return false
    }
    try DesktopControl.shared.check()
    guard isFrontmost(pid), focusedInput(pid).map({CFEqual(input,$0)}) == true,
          readElementValue(input) == original else {
        throw DriverError("面板输入焦点或内容变化，未输入。", code:"E_REOBSERVE")
    }
    let status = AXUIElementSetAttributeValue(input, attr, payload as CFString)
    guard status == .success else {
        throw DriverError("面板插入结果不确定，请重新读取，不要重发。", code:"E_WRITE_UNCERTAIN")
    }
    return true
}

func dragPoints(from a: CGPoint, to b: CGPoint, milliseconds: Int) throws -> [CGPoint] {
    guard (80...1500).contains(milliseconds), a != b,
          [a.x,a.y,b.x,b.y].allSatisfy({ $0.isFinite && abs($0) < 1_000_000 }) else {
        throw DriverError("拖动需要不同的有效端点，时长范围 80–1500ms。")
    }
    let count = max(5, milliseconds / 16)
    return (0...count).map { i in
        let t = CGFloat(i) / CGFloat(count)
        let k = t * t * (3 - 2 * t)
        return CGPoint(x:a.x + (b.x-a.x)*k, y:a.y + (b.y-a.y)*k)
    }
}

// Pin the gesture to one foreground window. Always pair mouse-down with mouse-up,
// including a pause/stop in the middle of the gesture.
func dragInsideWindow(_ args: [String:Any], pid: pid_t) throws -> [String:Any] {
    guard FocusPolicy.shared.canMoveCursor else {
        throw DriverError("策略不允许操作光标。",code:"E_FOCUS_REQUIRED")
    }
    guard isFrontmost(pid) else { throw DriverError("拖动目标不在前台。",code:"E_NOT_FRONTMOST") }
    guard let x = asDouble(args["x"]), let y = asDouble(args["y"]),
          let tx = asDouble(args["to_x"]), let ty = asDouble(args["to_y"]) else {
        throw DriverError("需要 x/y/to_x/to_y 屏幕逻辑坐标。",code:"E_INVALID_POINT")
    }
    let app = axApp(pid)
    guard let raw = axCopy(app,"AXFocusedWindow"), let rect = axFrame(raw as! AXUIElement) else {
        throw DriverError("无法绑定拖动窗口。",code:"E_REOBSERVE")
    }
    let ms = args["duration_ms"] as? Int ?? 320
    let points = try dragPoints(from:CGPoint(x:x,y:y), to:CGPoint(x:tx,y:ty), milliseconds:ms)
    let human = InputGate.shared.lastInput
    func check(_ point: CGPoint) throws {
        try DesktopControl.shared.check()
        guard isFrontmost(pid) else { throw DriverError("前台目标变化。",code:"E_NOT_FRONTMOST") }
        guard !InputGate.shared.isPaused, human == InputGate.shared.lastInput else {
            throw DriverError("检测到用户输入，已中止拖动。",code:"E_INTERRUPTED")
        }
        guard let active = axCopy(app,"AXFocusedWindow"), CFEqual(raw,active),
              let current = axFrame(active as! AXUIElement),
              abs(current.minX-rect.minX) < 0.5, abs(current.minY-rect.minY) < 0.5,
              abs(current.width-rect.width) < 0.5, abs(current.height-rect.height) < 0.5 else {
            throw DriverError("绑定窗口或边界已变化。",code:"E_REOBSERVE")
        }
        guard current.contains(point) else {
            throw DriverError("点 \(point) 超出窗口 \(current)。",code:"E_OUT_OF_WINDOW")
        }
        // WindowServer lists transparent overlays by bounding rectangle too.
        // Use the system-wide hit test, never the app-only background hit test.
        var hit: AXUIElement?
        var owner: pid_t = 0
        let hitOK = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),
            Float(point.x), Float(point.y), &hit) == .success
        if hitOK, let hit, AXUIElementGetPid(hit,&owner) == .success, owner == pid {
            if let win = axCopy(hit,"AXWindow"), !CFEqual(win,active) {
                throw DriverError("落点属于另一窗口。",code:"E_OCCLUDED")
            }
        } else {
            let top = topmostOwnerPid(at:point)
            guard top == pid, owner == 0 || owner == pid else {
                throw DriverError("落点 \(point) 被遮挡或不可核实，窗口 owner=\(top ?? -1)，AX owner=\(owner)。",code:"E_OCCLUDED")
            }
        }
    }
    let source = CGEventSource(stateID:.hidSystemState)
    func event(_ type: CGEventType, at p: CGPoint) throws -> CGEvent {
        guard let e = CGEvent(mouseEventSource:source,mouseType:type,mouseCursorPosition:p,mouseButton:.left)
            else { throw DriverError("无法构造鼠标事件。") }
        e.setIntegerValueField(.eventSourceUserData,value:LAJI_MAGIC)
        return e
    }
    try check(points[0])
    try check(points[points.count-1])
    try guardReplacementPoint(points[0],pid:pid)
    let release = try event(.leftMouseUp,at:points[0])
    try check(points[0])
    try event(.mouseMoved,at:points[0]).post(tap:.cghidEventTap)
    try DesktopControl.shared.check()
    try event(.leftMouseDown,at:points[0]).post(tap:.cghidEventTap)
    var released = false
    // Ensure exactly one up on cancellation, without replaying the drag.
    defer {
        if !released {
            release.timestamp = DispatchTime.now().uptimeNanoseconds
            release.post(tap:.cghidEventTap)
        }
    }
    let start = ProcessInfo.processInfo.systemUptime
    for i in 1..<points.count {
        let due = start + Double(ms * i) / Double(points.count-1) / 1000
        let delay = due - ProcessInfo.processInfo.systemUptime
        if delay > 0 { usleep(useconds_t(min(delay,0.02)*1_000_000)) }
        let p = points[i]
        try check(p)
        let move = try event(.leftMouseDragged,at:p)
        release.location = p
        move.post(tap:.cghidEventTap)
    }
    let end = points[points.count-1]
    try check(end)
    // Build the normal release at the endpoint after the last move. Reusing
    // the emergency event here used to give mouseUp a timestamp before down.
    let up = try event(.leftMouseUp,at:end)
    up.post(tap:.cghidEventTap)
    released = true
    return ["action":"drag","pid":Int(pid),"steps":points.count-1,"verified":false,
            "release_dispatched":true,"note":"已派发释放事件，请核实目标是否接受拖放，勿自动重拖。"]
}

// Native text views expose UTF-16 selection offsets. Never replace the entire
// document with AXValue: that would also remove unrelated rich-text formatting.
struct TextInsertion {
    let prefix: String
    let suffix: String

    init?(_ original: String, location: Int, length: Int) {
        let units = original.utf16
        func boundary(_ offset: Int) -> Bool {
            if offset == units.count { return true }
            let index = units.index(units.startIndex,offsetBy:offset)
            return !UTF16.isTrailSurrogate(units[index])
        }
        guard location >= 0, length >= 0, location <= units.count,
              length <= units.count - location, boundary(location), boundary(location + length),
              let range = Range(NSRange(location:location,length:length), in:original),
              NSRange(range,in:original) == NSRange(location:location,length:length) else { return nil }
        prefix = String(original[..<range.lowerBound])
        suffix = String(original[range.upperBound...])
    }

    func expected(_ text: String) -> String { prefix + text + suffix }
}

func selectedInsertion(_ input: AXUIElement, original: String) -> TextInsertion? {
    guard let raw = axCopy(input,"AXSelectedTextRange"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    var range = CFRange()
    guard AXValueGetValue(raw as! AXValue,.cfRange,&range) else { return nil }
    return TextInsertion(original,location:range.location,length:range.length)
}

func documentMatches(_ actual: String?, _ expected: String) -> Bool {
    guard let actual else { return false }
    if actual == expected { return true }
    func lines(_ s: String) -> String {
        s.replacingOccurrences(of:"\r\n",with:"\n").replacingOccurrences(of:"\r",with:"\n")
            .replacingOccurrences(of:"\u{2029}",with:"\n")
    }
    return lines(actual) == lines(expected)
}

func writeDocument(_ text: String, input: AXUIElement, pid: pid_t, original: String, run: String) throws -> String {
    guard let insertion = selectedInsertion(input,original:original) else {
        throw DriverError("无法读取文稿选区，未输入。",code:"E_REOBSERVE")
    }
    let human = InputGate.shared.lastInput
    func check() throws {
        try DesktopControl.shared.check()
        guard isFrontmost(pid), InputGate.shared.lastInput == human,
              focusedInput(pid).map({ CFEqual($0,input) }) == true else {
            throw DriverError("文稿焦点或用户输入变化，请只读核对。",code:"E_INTERRUPTED")
        }
    }
    func verify(_ expected: String, confirmed: Int) throws {
        let deadline = ProcessInfo.processInfo.systemUptime + 0.45
        repeat {
            try check()
            if documentMatches(readElementValue(input),expected) { return }
            usleep(16_000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        let finalValue = insertion.expected(text)
        rememberInput(pid,run:run,field:input,expected:finalValue.utf16.count <= 65536 ? finalValue : nil)
        throw DriverError("AX_PENDING 文稿与预期不符，已确认前 \(confirmed) 个字符。当前段可能部分写入，禁止重发。",code:"E_WRITE_UNCERTAIN")
    }
    var writable = DarwinBoolean(false)
    let attr = kAXSelectedTextAttribute as CFString
    let canInsert = AXUIElementIsAttributeSettable(input,attr,&writable) == .success && writable.boolValue
    try check()
    guard readElementValue(input) == original,
          let selected = selectedInsertion(input,original:original),
          selected.prefix == insertion.prefix, selected.suffix == insertion.suffix else {
        throw DriverError("写入前文稿或选区变化，未输入。",code:"E_REOBSERVE")
    }
    if canInsert {
        // Even an AX timeout may have committed. Verify once and never fall back after dispatch.
        _ = AXUIElementSetAttributeValue(input,attr,text as CFString)
        try verify(insertion.expected(text),confirmed:0)
        return "ax_selected_text"
    }
    var sent = ""
    var rest = text[...]
    while !rest.isEmpty {
        let chunk = String(rest.prefix(64))
        let confirmed = sent.count
        try check()
        try typeText(chunk,guardFocus:check)
        sent += chunk
        try verify(insertion.expected(sent),confirmed:confirmed)
        rest = rest.dropFirst(chunk.count)
    }
    return "hid_checked"
}

// The inverse menu item is evidence of the current format. Never blindly
// toggle Cmd-Shift-T or discard the formatting of a populated document.
private func formatCommand(_ pid: pid_t) -> (plain: Bool, item: AXUIElement)? {
    guard let root = axCopy(axApp(pid),"AXMenuBar") else { return nil }
    for menu in axChildren(root as! AXUIElement)
        where ["Format","格式"].contains(axString(menu,"AXTitle") ?? "") {
        for item in axChildren(menu).flatMap({ axChildren($0) }) {
            let name = axString(item,"AXTitle") ?? ""
            if ["Make Rich Text","制作多信息文本","制作多信息文本文稿","转换为多信息文本","轉換為RTF格式"].contains(name) {
                return (true,item)
            }
            if ["Make Plain Text","制作纯文本","转换为纯文本","轉換為純文字"].contains(name) {
                return (false,item)
            }
        }
    }
    return nil
}

func makeBlankDocumentPlain(_ pid: pid_t) throws -> [String:Any] {
    guard NSRunningApplication(processIdentifier:pid)?.bundleIdentifier == "com.apple.TextEdit",
          isFrontmost(pid), let field = focusedInput(pid), axString(field,"AXRole") == "AXTextArea",
          readElementValue(field) == "", let window = axCopy(axApp(pid),"AXFocusedWindow"),
          (axString(window as! AXUIElement,"AXDocument") ?? "").isEmpty,
          let command = formatCommand(pid) else {
        throw DriverError("仅可在未保存的空白文本编辑文稿中切换格式，未执行。",code:"E_FORMAT_UNCONFIRMED")
    }
    let human = InputGate.shared.lastInput
    if !command.plain {
        try DesktopControl.shared.check()
        guard isFrontmost(pid), focusedInput(pid).map({CFEqual(field,$0)}) == true,
              readElementValue(field) == "", axString(command.item,"AXEnabled") == "true",
              AXUIElementPerformAction(command.item,kAXPressAction as CFString) == .success else {
            throw DriverError("未能确认纯文本命令，请核对格式。",code:"E_FORMAT_UNCONFIRMED")
        }
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 0.4
    repeat {
        try DesktopControl.shared.check()
        guard isFrontmost(pid), InputGate.shared.lastInput == human,
              axCopy(axApp(pid),"AXFocusedWindow").map({CFEqual($0,window)}) == true else {
            throw DriverError("格式切换时窗口或输入已变化。",code:"E_INTERRUPTED")
        }
        if formatCommand(pid)?.plain == true {
            return ["action":"plain_text","pid":Int(pid),"verified":true]
        }
        usleep(20_000)
    } while ProcessInfo.processInfo.systemUptime < deadline
    throw DriverError("纯文本格式尚未确认，未输入或保存。",code:"E_FORMAT_UNCONFIRMED")
}

// Poll only after dispatch. Never reissue a write on an AX timeout.
func awaitField(_ field: AXUIElement, expected: String, pid: pid_t, run: String,
                focused: Bool = false) throws {
    let deadline = ProcessInfo.processInfo.systemUptime + 0.8
    var delay: useconds_t = 12000
    repeat {
        try DesktopControl.shared.check()
        let value = readElementValue(field)
        if focused && (!isFrontmost(pid) || focusedInput(pid).map({ CFEqual($0,field) }) != true) { break }
        if documentMatches(value,expected) { return }
        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        if remaining <= 0 { break }
        usleep(min(delay, useconds_t(remaining * 1_000_000)))
        delay = min(80000, delay * 2)
    } while true
    if expected.utf16.count <= 65536 { rememberInput(pid,run:run,field:field,expected:expected) }
    throw DriverError("AX_PENDING 写入未核实，只读核对，禁止重发。",code:"E_WRITE_UNCERTAIN")
}

// A zero-length editor has exactly one possible insertion point. Missing
// selection on nonempty or unreadable content must never authorize replacement.
func editorInsertion(_ value: String?, characters: Int?, selection: TextInsertion?) -> TextInsertion? {
    if value == "" || (value == nil && characters == 0) {
        guard characters == nil || characters == 0 else { return nil }
        return TextInsertion("",location:0,length:0)
    }
    guard value != nil else { return nil }
    return selection
}

func editorTarget(_ field: AXUIElement) -> (String, TextInsertion)? {
    guard axString(field,"AXRole") == "AXTextArea",
          axString(field,"AXSubrole") != "AXSecureTextField" else { return nil }
    let value = readElementValue(field)
    let count = (axCopy(field,"AXNumberOfCharacters") as? NSNumber)?.intValue
    let selection = value.flatMap { selectedInsertion(field,original:$0) }
    guard let insertion = editorInsertion(value,characters:count,selection:selection) else { return nil }
    return (value ?? "",insertion)
}

// Notes ignores Unicode HID events on some macOS builds. Stage only plain text,
// never fall back to a second input method after Cmd-V.
func pasteNote(_ text: String, field: AXUIElement, original: String, expected: String,
               pid: pid_t, run: String) throws {
    let board = NSPasteboard.general
    let revision = board.changeCount
    let unsafe = DriverError("剪贴板已变化或无法安全还原，未粘贴。",code:"E_CLIPBOARD_BUSY")
    guard let items = board.pasteboardItems else { throw unsafe }
    var backup = [NSPasteboardItem]()
    var budget = 4 * 1024 * 1024
    for item in items {
        let copy = NSPasteboardItem()
        guard !item.types.isEmpty else { throw unsafe }
        for type in item.types {
            guard !type.rawValue.lowercased().contains("concealed"),
                  !type.rawValue.lowercased().contains("promise"),
                  let data = item.data(forType:type), data.count <= budget,
                  copy.setData(data,forType:type) else { throw unsafe }
            budget -= data.count
        }
        backup.append(copy)
    }
    let marker = NSPasteboard.PasteboardType("com.laji.temporary-paste")
    let nonce = UUID().uuidString
    let payload = NSPasteboardItem()
    guard payload.setString(nonce,forType:marker), payload.setString(text,forType:.string),
          payload.setData(Data(),forType:.init("org.nspasteboard.TransientType")) else { throw unsafe }
    func checkTarget() throws {
        try DesktopControl.shared.check()
        guard !InputGate.shared.isPaused, isFrontmost(pid),
              focusedInput(pid).map({ CFEqual($0,field) }) == true,
              let (current, selection) = editorTarget(field), current == original,
              selection.expected(text) == expected else {
            throw DriverError("输入目标或选区已变化，未粘贴。",code:"E_REOBSERVE")
        }
    }
    try checkTarget()
    guard board.changeCount == revision else { throw unsafe }
    var owned = board.clearContents()
    defer {
        if board.changeCount == owned {
            board.clearContents()
            if !backup.isEmpty { _ = board.writeObjects(backup) }
        }
    }
    guard board.writeObjects([payload]) else { throw unsafe }
    let written = board.changeCount
    guard board.string(forType:marker) == nonce else { throw unsafe }
    owned = written
    try checkTarget()
    try pressChord("cmd+v") {
        try checkTarget()
        guard board.changeCount == owned else { throw unsafe }
    }
    try awaitField(field,expected:expected,pid:pid,run:run,focused:true)
}

// An explicit append must never replace a selection. The AX offset is UTF-16.
func appendOffset(_ value:String, count:Int?, selection:TextInsertion?) -> Int? {
    let n = value.utf16.count
    guard n <= 65536, count == n, let selection, selection.expected("") == value else { return nil }
    return n
}

func prepareAppend(_ field:AXUIElement, pid:pid_t) throws -> String {
    let failure = DriverError("未能确认唯一正文、末尾插入点或窗口焦点。请先聚焦正文，未写入。",code:"E_REOBSERVE")
    let human = InputGate.shared.lastInput
    guard let window = axCopy(axApp(pid),"AXFocusedWindow"),
          axCopy(field,"AXWindow").map({CFEqual($0,window)}) == true,
          let (original,selection) = editorTarget(field),
          let end = appendOffset(original,count:(axCopy(field,"AXNumberOfCharacters") as? NSNumber)?.intValue,selection:selection)
    else { throw failure }
    func check() throws {
        try DesktopControl.shared.check()
        guard !InputGate.shared.isPaused, human == InputGate.shared.lastInput, isFrontmost(pid),
              focusedInput(pid).map({CFEqual($0,field)}) == true,
              axCopy(axApp(pid),"AXFocusedWindow").map({CFEqual($0,window)}) == true,
              readElementValue(field) == original else { throw failure }
    }
    try check()
    var range = CFRange(location:end,length:0)
    guard let value = AXValueCreate(.cfRange,&range),
          AXUIElementSetAttributeValue(field,"AXSelectedTextRange" as CFString,value) == .success else { throw failure }
    try check()
    guard let actual = selectedInsertion(field,original:original),
          actual.prefix == original && actual.suffix.isEmpty else { throw failure }
    return original
}

// Only recover focus from a list/container on explicit append. Never redirect
// an ordinary TYPE from a search box into a document.
func uniqueDocumentBody(_ pid:pid_t) throws -> AXUIElement {
    let failure = DriverError("请先打开目标文稿并聚焦唯一正文，未输入。",code:"E_REOBSERVE")
    guard isFrontmost(pid), let raw = axCopy(axApp(pid),"AXFocusedWindow"),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else { throw failure }
    let window = raw as! AXUIElement
    guard let bounds = axFrame(window), axChildren(window).allSatisfy({axString($0,"AXRole") != "AXSheet"}) else { throw failure }
    var queue = [window]
    var match: AXUIElement?
    let deadline = ProcessInfo.processInfo.systemUptime + 0.35
    var scanned = 0
    while let node = queue.popLast() {
        try DesktopControl.shared.check()
        scanned += 1
        guard scanned <= 512, ProcessInfo.processInfo.systemUptime < deadline else { throw failure }
        let role = axString(node,"AXRole") ?? ""
        if ["AXTable","AXOutline","AXList","AXToolbar","AXMenuBar"].contains(role) { continue }
        if role == "AXTextArea" {
            guard let rect = axFrame(node), !rect.isEmpty, rect.intersects(bounds) else { continue }
            guard match == nil, axString(node,"AXSubrole") != "AXSecureTextField",
                  axCopy(node,"AXWindow").map({CFEqual($0,raw)}) == true else { throw failure }
            match = node
        } else { queue.append(contentsOf:axChildren(node)) }
    }
    guard let match, isFrontmost(pid), axCopy(axApp(pid),"AXFocusedWindow").map({CFEqual($0,raw)}) == true else { throw failure }
    return match
}
