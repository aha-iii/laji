// No live windows. swiftc crates/laji-tools/computer_use/targetscope.swift scripts/test-cu-target-scope.swift -o /tmp/cu-scope && /tmp/cu-scope
import Foundation

@main
struct ScopeTests {
    static func main() {
        var count = 0
        func check(_ condition: Bool) {
            precondition(condition)
            count += 1
        }
        let apps: [(pid_t,String,String)] = [(51,"Google Chrome","com.google.Chrome"),
            (52,"Google Chrome","com.google.Chrome"), (53,"Chrome Helper","com.google.Chrome.helper")]
        for name in ["Chrome","Google Chrome","com.google.Chrome"] {
            for order in [apps,Array(apps.reversed())] {
                check(matchingInstances(name,canonical:"com.google.Chrome",apps:order) == Set([51,52]))
            }
        }
        check(matchingInstances("Google Chrome",canonical:"com.google.Chrome",apps:[apps[0]]) == [51])
        for input in ["","51","51:0:page","0:23:page","51:23: ","51::page","-1:23:page"] {
            check(TestWindowScope(input) == nil)
        }
        let scope = TestWindowScope("52:23:page:one")!
        let focus: [String:Any] = ["app":"Google Chrome","action":"focus","launch":false]
        check(scope.permits("write",focus))
        check(scope.permits("frame",["pid":52]))
        check(!scope.permits("frame",["pid":51]))
        check(!scope.permits("frame",["app":"Safari"]))
        check(!scope.permits("frame",["window":1]))
        let click: [String:Any] = ["action":"click_at","frame_pid":52,"frame_window":23,
            "frame_revision":0,"expected_button":"检查","expected_window_title":"page:one","via":"cursor"]
        check(scope.permits("write", click))
        let overrides: [String:Any] = ["frame_pid":51,"frame_window":77,"app":"51","pid":51,
            "force":true,"expected_window_title":"other","expected_button":"","via":"ax"]
        for (k,v) in overrides {
            var bad = click
            bad[k] = v
            check(!scope.permits("write",bad))
        }
        for action in ["key","type","navigate","open","click","set_value","doubleclick","switch_tab"] {
            var bad = click
            bad["action"] = action
            check(!scope.permits("write",bad))
        }
        for op in ["open","cdp","sequence","watch","inject","screenshot","shadow","list_apps"] {
            check(!scope.permits(op,click))
        }
        // Same decision path as the native driver. No WindowServer, no AX and no input.
        typealias Observation = TestWindowScope.Observation
        func observed(_ pid:pid_t = 52, _ window:Int = 23, _ title:String = "page:one",
                      bundle:String = "com.google.Chrome", front:Bool = true) -> Observation {
            Observation(pid:pid,bundle:bundle,window:window,title:title,frontmost:front)
        }
        let good = observed()
        for (op, request) in [("ping",[:]), ("frame",[:]), ("read",[:]), ("get_app",[:]),
                              ("write",focus), ("write",click)] {
            var calls = 0
            let bound = scope.boundRequest(op,request) { pid in
                precondition(pid == 52)
                calls += 1
                return good
            }
            check(calls == 1 && bound?["pid"] as? Int == 52)
            for wrong in [nil, observed(51), observed(52,99), observed(52,23,"other"),
                          observed(bundle:"other")] as [Observation?] {
                check(scope.boundRequest(op,request) { _ in wrong } == nil)
            }
        }
        check(scope.receipt["restricted"] as? Bool == true)
        check(scope.receipt["pid"] as? Int == 52 && scope.receipt["window"] as? Int == 23)
        check(scope.boundRequest("write",click) { _ in observed(front:false) } == nil)
        check(scope.boundRequest("write",focus) { _ in observed(front:false) } != nil)
        let never: (pid_t) -> Observation? = { _ in fatalError("invalid request reached OS query") }
        for bad in [["expected_window_title":"other"],["expected_page":"other"],["pid":51],
                    ["frame_window":true],["window":false],["app":"other"]] as [[String:Any]] {
            check(scope.boundRequest("ping",bad,observe:never) == nil)
            check(scope.boundRequest("frame",bad,observe:never) == nil)
        }
        for action in ["type","status","benchclick","unfold"] {
            check(scope.boundRequest("monitor",["action":action],observe:never) == nil)
        }
        for revision in [true, -1] as [Any] {
            var bad = click
            bad["frame_revision"] = revision
            check(scope.boundRequest("write",bad,observe:never) == nil)
        }
        print("\(count) target isolation checks passed")
    }
}
