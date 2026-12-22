// Offline: swiftc crates/laji-tools/computer_use/pointowner.swift scripts/test-cu-point-owner.swift -o /tmp/test-cu-owner && /tmp/test-cu-owner
import CoreGraphics
import Foundation

@main
struct OwnershipTests {
    static func main() throws {
        typealias Window = [String:Any]
        func window(_ id:Int,_ pid:pid_t,_ layer:Int = 0,_ name:String = "") -> Window {
            [kCGWindowNumber as String:id, kCGWindowOwnerPID as String:pid,
             kCGWindowLayer as String:layer, kCGWindowOwnerName as String:name,
             kCGWindowBounds as String:["X":0,"Y":0,"Width":600,"Height":400] as [String:CGFloat]]
        }
        let doc = window(7,22), overlay = window(9,55,20), panel = window(8,22,2)
        let dock = window(10,77,0,"Dock")
        var tests = 0
        func check(_ stack:[Window], hit:pid_t? = nil, bound:Int? = 7,
                   owner:pid_t? = nil, error:PointOwnerError? = nil) throws {
            var calls = 0
            do {
                let result = try resolvePointOwner(stack, at:CGPoint(x:10,y:10), excluding:99,
                                                   expectedWindow:bound) { calls += 1; return hit }
                precondition(owner == result && error == nil)
            } catch let failure as PointOwnerError {
                precondition(failure == error && owner == nil)
            }
            precondition(calls <= 1)
            tests += 1
        }
        try check([doc],owner:22)
        try check([overlay,doc],hit:22,owner:22)
        try check([dock,overlay,doc],hit:22,owner:22)
        try check([overlay,doc],hit:55,error:.overlay)
        try check([overlay,doc],error:.overlay)
        try check([overlay],hit:22,error:.owner)
        try check([window(8,22),doc],error:.window)
        try check([overlay,window(8,22),doc],hit:22,error:.window)
        try check([window(11,33),doc],error:.window)
        try check([panel,doc],hit:22,error:.overlay)
        try check([panel,doc],hit:22,bound:8,owner:22)
        try check([overlay,doc],hit:55,bound:nil,owner:55)
        try check([window(99,99),doc],owner:22)
        print("\(tests) point ownership tests passed")
    }
}
