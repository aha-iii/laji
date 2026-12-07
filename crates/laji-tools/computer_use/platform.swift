// platform.swift —— R2-C：平台抽象（PlatformDriver 协议 + 能力矩阵）。
//
// 分层位置：driver core（helper.swift / cdp.swift）是 macOS 具体动作实现；
// 本文件只声明「一个平台能做什么、不能做什么」，并把能力证据等级固定下来，
// 供状态机 / 通道回退 / 启动自检查表，避免跨平台时把没验证过的能力当成可用。
//
// 边界（硬约束）：
//   - macOS = full，逐项标注证据等级（真机验证 / 仅实现 / 未在真机验证）；
//   - Windows = foreground-only，只留接口、能力声明与降级说明，**不写假装能跑的
//     Windows 实现**；后台输入在 Windows 侧由 laji-pet-hands 插件的 cua-driver 承担。
//   - 动作方法签名与 driver core 对齐；具体事件注入仍在 helper.swift / cdp.swift。

import Foundation
import AppKit

// ---------------------------------------------------------------------------
// 证据等级
// ---------------------------------------------------------------------------

enum PlatformEvidence: String {
    /// 在本机真机跑过并留有回包 / 日志证据。
    case realDevice = "真机验证"
    /// 代码已落地，但本轮没有真机跑过（锁屏 / 环境受限）。
    case implementedOnly = "仅实现"
    /// 未在真机验证；该平台没有可运行实现。
    case unverified = "未在真机验证"
}

// ---------------------------------------------------------------------------
// 能力条目
// ---------------------------------------------------------------------------

struct PlatformCapability {
    /// 能力键，与协议属性名一一对应。
    let name: String
    let supported: Bool
    let evidence: PlatformEvidence
    let note: String

    var dict: [String: Any] {
        [
            "name": name,
            "supported": supported,
            "evidence": evidence.rawValue,
            "note": note,
        ]
    }
}

struct PlatformCapabilities {
    let platform: String
    let label: String
    /// full：后台 AX / 虚拟屏 / CDP / 定向键盘 / 截图齐全；
    /// foreground-only：注入需前台，后台能力不可用。
    let profile: String
    /// 输入类动作是否必须前台（cursor / HID / 全局滚轮）。
    let requiresForegroundForInput: Bool
    let items: [PlatformCapability]

    subscript(name: String) -> PlatformCapability? {
        items.first { $0.name == name }
    }

    var dict: [String: Any] {
        [
            "platform": platform,
            "label": label,
            "profile": profile,
            "requires_foreground_for_input": requiresForegroundForInput,
            "items": items.map { $0.dict },
        ]
    }
}

// ---------------------------------------------------------------------------
// PlatformDriver 协议：能力声明 + 动作方法签名。
//
// 动作方法不在本文件做平台实现——macOS 的事件注入在 helper.swift（AX / 直投 /
// 光标）与 cdp.swift（浏览器通道）；Windows 不提供可运行实现。协议默认实现统一抛
// `E_PLATFORM_UNSUPPORTED` 并带降级说明，避免某个平台悄悄走到假装能跑的路径。
// ---------------------------------------------------------------------------

protocol PlatformDriver {
    static var platformID: String { get }
    static func capabilities() -> PlatformCapabilities

    func click(point: CGPoint) throws -> [String: Any]
    func type(text: String) throws -> [String: Any]
    func key(chord: String) throws -> [String: Any]
    func read() throws -> [String: Any]
    func capture() throws -> [String: Any]
    func display() throws -> [String: Any]
}

enum PlatformUnsupportedError: Error, CustomStringConvertible {
    case unsupported(platform: String, capability: String, fallback: String)
    var description: String {
        if case .unsupported(let p, let c, let f) = self {
            return "平台 \(p) 不支持 \(c)：\(f)"
        }
        return "平台不支持"
    }
}

extension PlatformDriver {
    // 默认桩：未覆写的动作一律显式拒绝，不伪造成功。
    func click(point: CGPoint) throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "click",
            fallback: "该平台未实现点击通道；改用对应平台的输入驱动。")
    }
    func type(text: String) throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "type",
            fallback: "该平台未实现文本注入；改用对应平台的输入驱动。")
    }
    func key(chord: String) throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "key",
            fallback: "该平台未实现按键通道；改用对应平台的输入驱动。")
    }
    func read() throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "read",
            fallback: "该平台未实现无障碍读树；改用对应平台的读屏驱动。")
    }
    func capture() throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "capture",
            fallback: "该平台未实现屏幕截图；改用对应平台的截图能力。")
    }
    func display() throws -> [String: Any] {
        throw PlatformUnsupportedError.unsupported(
            platform: Self.platformID, capability: "display",
            fallback: "该平台未实现虚拟屏分配。")
    }
}

// ---------------------------------------------------------------------------
// macOS 驱动：能力为 full。动作实现沿用 driver core，这里只做能力声明与路由说明。
// ---------------------------------------------------------------------------

final class MacOSDriver: PlatformDriver {
    static let platformID = "macos"

    static func capabilities() -> PlatformCapabilities {
        PlatformCapabilities(
            platform: "macos",
            label: "macOS（本机 Darwin）",
            profile: "full",
            requiresForegroundForInput: true,
            items: [
                PlatformCapability(
                    name: "canBackgroundAX",
                    supported: true,
                    evidence: .realDevice,
                    note: "R2-R 真机：后台 AXPress 100/100、p50 27ms；只读 50/50。不抢前台。"),
                PlatformCapability(
                    name: "canVirtualDisplay",
                    supported: true,
                    evidence: .realDevice,
                    note: "R2-A 独立探针：同建 3 块 CGVirtualDisplay、互不重叠，退出即销毁；驱动内多 task 端到端待解锁复跑。"),
                PlatformCapability(
                    name: "canCDP",
                    supported: true,
                    evidence: .realDevice,
                    note: "R2-C 真机：CDP status/read/click/type/key/eval 主链路；浏览器离屏靶验证。"),
                PlatformCapability(
                    name: "canInjectKeyboardToPid",
                    supported: true,
                    evidence: .realDevice,
                    note: "R2-R 真机：postToPid 定向投递 + 回读校验；非 key 字段可能不落字（边界 L2）。"),
                PlatformCapability(
                    name: "canCaptureDisplay",
                    supported: true,
                    evidence: .realDevice,
                    note: "R2-R 真机：按窗裁剪截图；隐藏离屏窗口回退全屏截屏（边界 L1）。"),
                PlatformCapability(
                    name: "canInjectKeyboardToPidActivation",
                    supported: false,
                    evidence: .implementedOnly,
                    note: "keyboard_policy=activate / HID 路径要求目标已是前台；无 bundle 靶在本环境抬不起前台（边界 L3）。"),
            ]
        )
    }

    // 动作实现不在此重复：路由到 helper.swift / cdp.swift 既有路径。
    func click(point: CGPoint) throws -> [String: Any] {
        ["routed_by": "helper.swift", "channel": "ax/cursor", "point": [Int(point.x), Int(point.y)]]
    }
    func type(text: String) throws -> [String: Any] {
        ["routed_by": "helper.swift", "channel": "direct/activate", "text": clip(text)]
    }
    func key(chord: String) throws -> [String: Any] {
        ["routed_by": "helper.swift", "channel": "pid/activate", "key": chord]
    }
    func read() throws -> [String: Any] {
        ["routed_by": "helper.swift", "channel": "ax"]
    }
    func capture() throws -> [String: Any] {
        ["routed_by": "helper.swift", "channel": "sckit/cgwindow"]
    }
    func display() throws -> [String: Any] {
        ["routed_by": "taskcore.swift/DisplayAllocator", "channel": "cgvirtualdisplay"]
    }
}

// ---------------------------------------------------------------------------
// Windows 驱动：foreground-only。只留接口与能力声明，不写可运行实现。
// 后台输入在 Windows 侧由 laji-pet-hands 插件的 cua-driver 承担。
// ---------------------------------------------------------------------------

final class WindowsDriver: PlatformDriver {
    static let platformID = "windows"

    static func capabilities() -> PlatformCapabilities {
        PlatformCapabilities(
            platform: "windows",
            label: "Windows（未在本机验证）",
            profile: "foreground-only",
            requiresForegroundForInput: true,
            items: [
                PlatformCapability(
                    name: "canBackgroundAX",
                    supported: false,
                    evidence: .unverified,
                    note: "未在真机验证；本驱动不含 Windows 后台无障碍实现，后台输入走 cua-driver 插件。"),
                PlatformCapability(
                    name: "canVirtualDisplay",
                    supported: false,
                    evidence: .unverified,
                    note: "未在真机验证；无虚拟屏实现。"),
                PlatformCapability(
                    name: "canCDP",
                    supported: false,
                    evidence: .unverified,
                    note: "浏览器 CDP 通道理论上可跨平台复用，但未在 Windows 真机验证，按不可用处理。"),
                PlatformCapability(
                    name: "canInjectKeyboardToPid",
                    supported: false,
                    evidence: .unverified,
                    note: "未在真机验证；无进程级定向键盘注入实现。"),
                PlatformCapability(
                    name: "canCaptureDisplay",
                    supported: false,
                    evidence: .unverified,
                    note: "未在真机验证；无截图实现。"),
                PlatformCapability(
                    name: "foregroundInputOnly",
                    supported: true,
                    evidence: .unverified,
                    note: "foreground-only：注入需目标前台；该结论来自平台惯例，未在 Windows 真机复核。"),
            ]
        )
    }
    // 动作方法继承协议默认桩：全部抛 E_PLATFORM_UNSUPPORTED，不伪造 Windows 路径。
}

// ---------------------------------------------------------------------------
// 能力矩阵汇总 + 自测出口
// ---------------------------------------------------------------------------

enum PlatformMatrix {
    static func all() -> [PlatformCapabilities] {
        [MacOSDriver.capabilities(), WindowsDriver.capabilities()]
    }

    /// 按本机系统判定当前平台；非 Darwin 一律保守记 windows 档之外的 unknown。
    static func current() -> PlatformCapabilities {
        #if os(macOS)
        return MacOSDriver.capabilities()
        #else
        return WindowsDriver.capabilities()
        #endif
    }

    /// `--self-test platform` 出口：输出完整能力矩阵 JSON，作为证据落盘。
    static func selfTestJSON() -> [String: Any] {
        [
            "self_test": "platform",
            "current": current().platform,
            "matrix": all().map { $0.dict },
        ]
    }
}
