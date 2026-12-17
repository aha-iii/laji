// Compiled once by the bundled Windows host using the .NET Framework C# compiler.
// Input is JSONL only. Do not evaluate scripts, launch apps or read the clipboard.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Forms = System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string, object>;

public static class LajiDesktop {
    delegate bool Visitor(IntPtr hwnd, IntPtr state);
    [StructLayout(LayoutKind.Sequential)] struct Bounds { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size, time; }
    [StructLayout(LayoutKind.Sequential)] struct Key {
        public ushort code, scan;
        public uint flags, time;
        public UIntPtr extra;
    }
    // INPUT's union must be as large as MOUSEINPUT on both x86 and x64.
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int x, y;
        public uint data, flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Explicit)] struct Payload {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Key key;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Payload data; }
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor callback, IntPtr context);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Bounds bounds);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int length);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmdShow);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static readonly Dictionary<string, int> keys = new Dictionary<string, int> {
        {"enter",13},{"return",13},{"escape",27},{"tab",9},{"backspace",8},{"delete",46},{"space",32},
        {"pageup",33},{"pagedown",34},{"home",36},{"end",35},{"left",37},
        {"up",38},{"right",39},{"down",40},{"ctrl+l",76},{"ctrl+f",70},
        {"ctrl+a",65},{"ctrl+c",67},{"ctrl+v",86},{"ctrl+s",83},
        {"ctrl+t",84},{"ctrl+w",87},{"ctrl+z",90}
    };
    static string Str(Map req, string key) {
        object v;
        return req.TryGetValue(key, out v) ? Convert.ToString(v) : "";
    }
    static int Number(Map req, string key, int fallback) {
        return req.ContainsKey(key) ? Convert.ToInt32(req[key]) : fallback;
    }
    static void Emit(object value) {
        Console.WriteLine(json.Serialize(value));
        Console.Out.Flush();
    }
    class Window {
        public IntPtr hwnd;
        public int pid;
        public string name, title;
        public long handle { get { return hwnd.ToInt64(); } }
        public bool active { get { return hwnd == GetForegroundWindow(); } }
        public Bounds Rect() {
            Bounds b;
            if (!GetWindowRect(hwnd, out b)) throw new Exception("window unavailable");
            return b;
        }
        public object Info() {
            Bounds b = Rect();
            return new {handle, title, x=b.left, y=b.top, w=b.right-b.left, h=b.bottom-b.top};
        }
        public void Check(bool foreground) {
            int owner;
            if (GetWindowThreadProcessId(hwnd, out owner) == 0 || owner != pid || !IsWindowVisible(hwnd))
                throw new Exception("stale window, use get_app again");
            if (foreground && (!active || IsIconic(hwnd))) throw new Exception("window is not foreground");
        }
    }
    static List<Window> Windows(string app) {
        var found = new List<Window>();
        int self;
        using (var process=Process.GetCurrentProcess()) self=process.Id;
        var names = new Dictionary<int,string>();
        app = app.Trim().ToLowerInvariant();
        if (app.EndsWith(".exe")) app = app.Substring(0, app.Length-4);
        if (app == "google chrome") app = "chrome";
        if (app == "microsoft edge" || app == "edge") app = "msedge";
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            if (!IsWindowVisible(h)) return true;
            var title = new StringBuilder(512);
            if (GetWindowText(h, title, title.Capacity) == 0) return true;
            int pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid==self) return true;
            try {
                if (!names.ContainsKey(pid)) {
                    using (var p = Process.GetProcessById(pid)) names[pid] = p.ProcessName.ToLowerInvariant();
                }
                string name = names[pid];
                if (app == "" || name == app || pid.ToString() == app)
                    found.Add(new Window { hwnd=h, pid=pid, name=name, title=title.ToString() });
            } catch (ArgumentException) {} catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
            return true;
        }, IntPtr.Zero);
        return found;
    }

    // Restrict a snapshot to its originating window and run. Never reuse a row
    // by ordinal after an action or after the UIA provider invalidates it.
    class Row {
        public AutomationElement element;
        public string label, role;
    }
    static string snapshot, ownerRun;
    static IntPtr ownerWindow;
    static int snapshotRevision;
    static List<Row> rows;
    static List<Row> Walk(Window win, int budget, out bool truncated) {
        var result = new List<Row>();
        var todo = new Queue<AutomationElement>();
        todo.Enqueue(AutomationElement.FromHandle(win.hwnd));
        var walker = TreeWalker.ControlViewWalker;
        var timer = Stopwatch.StartNew();
        truncated = false;
        while (todo.Count != 0) {
            if (budget <= 0 || timer.ElapsedMilliseconds > 1600 || result.Count >= 300) {
                truncated = true;
                break;
            }
            var node = todo.Dequeue();
            try {
                var current = node.Current;
                string role = current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                string name = current.IsPassword ? "[protected]" : current.Name ?? "";
                if (name.Length > 300) name = name.Substring(0,300);
                name = name.Replace('\n',' ').Replace('\r',' ');
                result.Add(new Row { element=node, label=name, role=role });
                budget -= name.Length + role.Length + 12;
                for (var child = walker.GetFirstChild(node); child != null; child = walker.GetNextSibling(child)) {
                    if (todo.Count + result.Count >= 300 || timer.ElapsedMilliseconds > 1600) {
                        truncated = true;
                        break;
                    }
                    todo.Enqueue(child);
                }
            } catch (ElementNotAvailableException) { truncated = true; }
        }
        return result;
    }
    static object Read(Window win, Map request) {
        bool truncated;
        snapshot = null;
        int budget = Math.Min(16000, Math.Max(256, Number(request, "max_chars", 9000)));
        snapshotRevision = Volatile.Read(ref generation);
        rows = Walk(win, budget, out truncated);
        CheckRun(Str(request, "run_id"));
        if (snapshotRevision != Volatile.Read(ref generation)) throw new Exception("stale_control, inspect again");
        ownerRun = Str(request, "run_id");
        ownerWindow = win.hwnd;
        snapshot = Guid.NewGuid().ToString("N");
        var lines = rows.Select((r,i) => "[" + (i+1) + "] " + r.role + " " + r.label);
        return new { app=win.name, window_title=win.title, snapshot, rows=rows.Count,
            nodes=rows.Count, truncated, text=String.Join("\n", lines), hint="window=" + win.handle };
    }
    static AutomationElement Named(Window win, Map req, string run) {
        Row row;
        if (req.ContainsKey("index")) {
            int i = Number(req,"index",0);
            if (snapshot == null || snapshot != Str(req,"snapshot") || ownerWindow != win.hwnd ||
                snapshotRevision != Volatile.Read(ref generation) || ownerRun != run || i < 1 || i > rows.Count) throw new Exception("stale_control, read again");
            row = rows[i-1];
        } else {
            string name = Str(req,"name");
            if (String.IsNullOrWhiteSpace(name)) throw new Exception("need snapshot + index or unique name");
            bool truncated;
            var matches = Walk(win, 300000, out truncated).Where(r => r.label == name).ToList();
            if (truncated || matches.Count > 1) throw new Exception("ambiguous or incomplete tree, use read + index");
            if (matches.Count == 0) return null;
            row = matches[0];
        }
        var now = row.element.Current;
        if (!now.IsEnabled || now.IsPassword || now.Name != row.label || !Inside(win,row.element,false))
            throw new Exception("protected or stale_control");
        return row.element;
    }
    static bool Inside(Window win, AutomationElement node, bool address) {
        var root = AutomationElement.FromHandle(win.hwnd);
        bool toolbar = false;
        for (int n=0; n<64 && node!=null; n++) {
            if (Automation.Compare(root,node)) return !address || toolbar;
            var role = node.Current.ControlType;
            if (address && role == ControlType.Document) return false;
            if (role == ControlType.ToolBar) toolbar = true;
            node = TreeWalker.RawViewWalker.GetParent(node);
        }
        return false;
    }

    // The UI thread never executes input. A generation change invalidates any
    // queued tail, including a very quick pause followed by resume.
    static readonly System.Collections.Concurrent.ConcurrentDictionary<string,byte> stopped =
        new System.Collections.Concurrent.ConcurrentDictionary<string,byte>();
    static volatile string paused;
    static int generation;
    static void CheckRun(string run) {
        if (stopped.ContainsKey(run)) throw new Exception("E_USER_STOPPED");
        if (paused==run) throw new Exception("E_USER_PAUSED");
    }
    sealed class Bar : Forms.Form {
        class Activity {
            public Window window;
            public string run, label;
            public long expiry;
        }
        static volatile Activity pending;
        static bool started;
        Activity shown;
        readonly Forms.Label label = new Forms.Label();
        readonly Forms.Button pause = new Forms.Button();
        readonly Forms.Button eye = new Forms.Button();
        readonly Forms.PictureBox preview = new Forms.PictureBox();
        readonly Forms.Timer ticker = new Forms.Timer();
        bool capturing;
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override Forms.CreateParams CreateParams {
            get {
                var cp=base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x80; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
                return cp;
            }
        }
        void Button(Forms.Button b, string text, int x, Color fg, EventHandler click) {
            b.SetBounds(x,10,66,34);
            b.Text=text;
            b.BackColor=Color.FromArgb(45,47,51);
            b.ForeColor=fg;
            b.FlatStyle=Forms.FlatStyle.Flat;
            b.FlatAppearance.BorderSize=0;
            b.Click+=click;
            Controls.Add(b);
        }
        void ClearImage() {
            var old=preview.Image;
            preview.Image=null;
            if (old!=null) old.Dispose();
        }
        void Toggle(bool open) {
            preview.Visible=open;
            ClientSize=new Size(430,open ? 278 : 54);
            eye.ForeColor=open ? Color.Aquamarine : Color.White;
            if (!open) ClearImage();
        }
        void Stop() {
            stopped[shown.run]=1;
            Interlocked.Increment(ref generation);
            Toggle(false);
            Hide();
        }
        Bar() {
            FormBorderStyle=Forms.FormBorderStyle.None;
            ShowInTaskbar=false;
            StartPosition=Forms.FormStartPosition.Manual;
            TopMost=true;
            BackColor=Color.FromArgb(25,26,28);
            Font=new Font("Microsoft YaHei UI",9);
            label.ForeColor=Color.White;
            label.SetBounds(16,6,194,42);
            label.TextAlign=ContentAlignment.MiddleLeft;
            label.AutoEllipsis=true;
            Controls.Add(label);
            preview.SetBounds(10,54,410,214);
            preview.SizeMode=Forms.PictureBoxSizeMode.Zoom;
            Controls.Add(preview);
            Button(eye,"预览",210,Color.White,delegate { Toggle(!preview.Visible); });
            Button(pause,"暂停",282,Color.White,delegate {
                paused=paused==shown.run ? null : shown.run;
                if (paused!=null) Toggle(false);
                Interlocked.Increment(ref generation);
            });
            Button(new Forms.Button(),"停止",354,Color.LightCoral,delegate { Stop(); });
            Toggle(false);
            ticker.Interval=100;
            ticker.Tick+=delegate { RefreshBar(); };
            ticker.Start();
        }
        void RefreshBar() {
            Activity next=pending;
            if (next==null || stopped.ContainsKey(next.run) ||
                (paused!=next.run && DateTime.UtcNow.Ticks>next.expiry)) {
                if (Visible) { Toggle(false); Hide(); }
                return;
            }
            if (shown!=next) {
                if (shown==null || shown.run!=next.run || shown.window.hwnd!=next.window.hwnd) Toggle(false);
                shown=next;
                var screen=Forms.Screen.FromHandle(next.window.hwnd).WorkingArea;
                Location=new Point(screen.Left+(screen.Width-Width)/2,screen.Top+12);
            }
            if (GetAsyncKeyState(27)<0) { Stop(); return; }
            bool suspended=paused==next.run;
            pause.Text=suspended ? "继续" : "暂停";
            label.Text=next.window.name+"\n"+(suspended ? "已暂停 · 继续后重新观察" : next.label);
            if (!Visible) Show();
            if (suspended || !preview.Visible || capturing) return;
            capturing=true;
            ThreadPool.QueueUserWorkItem(delegate {
                Bitmap image=null;
                try { image=Frame(next.window,720); } catch (Exception) {}
                BeginInvoke((Action)delegate {
                    capturing=false;
                    if (!preview.Visible || shown!=next || paused==next.run) {
                        if (image!=null) image.Dispose();
                        return;
                    }
                    ClearImage();
                    preview.Image=image;
                    if (image==null) label.Text=next.window.name+"\n预览不可用";
                });
            });
        }
        public static void UpdateTask(Window window, string run, string action) {
            if (!Environment.UserInteractive || run=="") return;
            switch (action) {
                case "read": action="读取控件"; break;
                case "click": case "click_at": case "doubleclick": case "rightclick": action="点击界面"; break;
                case "hover": case "move": action="悬停界面"; break;
                case "scroll": action="滚动页面"; break;
                case "open": case "launch": action="启动应用"; break;
                case "key": action="按键"; break;
                case "focus": action="切换窗口"; break;
                case "type": case "set_value": action="输入文字"; break;
                case "watch": action="观察窗口变化"; break;
                case "screenshot": case "frame": action="截取窗口"; break;
                case "navigate": action="打开网址"; break;
                case "page_scan": action="向下翻页"; break;
                case "sequence": action="执行连续操作"; break;
            }
            pending=new Activity {window=window,run=run,label=action,expiry=DateTime.UtcNow.AddSeconds(10).Ticks};
            if (started) return;
            started=true;
            var ui=new Thread(new ThreadStart(delegate {
                using (var bar=new Bar()) Forms.Application.Run();
            }));
            ui.IsBackground=true;
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
        }
    }

    class Guard {
        readonly Window win;
        readonly string run;
        uint baseline;
        readonly int revision=Volatile.Read(ref generation);
        static uint Last() {
            var data = new LastInput { size=(uint)Marshal.SizeOf(typeof(LastInput)) };
            if (!GetLastInputInfo(ref data)) throw new Exception("cannot check input state");
            return data.time;
        }
        public Guard(Window target, string id) {
            win = target;
            run = id;
            baseline = Last();
            Check();
        }
        public void Check() {
            CheckRun(run);
            if (revision!=Volatile.Read(ref generation)) throw new Exception("E_USER_PAUSED, inspect again");
            if (GetAsyncKeyState(27)<0 || GetAsyncKeyState(1)<0 || GetAsyncKeyState(2)<0 ||
                GetAsyncKeyState(16)<0 || GetAsyncKeyState(17)<0 || GetAsyncKeyState(18)<0 ||
                GetAsyncKeyState(91)<0 || GetAsyncKeyState(92)<0 || Last()!=baseline || !win.active) {
                if (run.Length > 0) stopped[run]=1;
                throw new Exception("user_took_over");
            }
            win.Check(true);
        }
        public void Wait(int ms) {
            for (int i=0; i<ms; i+=15) {
                Thread.Sleep(Math.Min(15,ms-i));
                Check();
            }
        }
        static Input Event(int code, bool up, bool unicode) {
            var key = new Key {
                code=(ushort)(unicode ? 0 : code), scan=(ushort)(unicode ? code : 0),
                flags=(up ? 2u : 0u) | (unicode ? 4u : (code>=33 && code<=40 ? 1u : 0u))
            };
            return new Input {type=1, data=new Payload {key=key}};
        }
        void Send(List<Input> input) {
            Check();
            // Set the Win32 event time so a delayed delivery of our own batch
            // is not mistaken for human input by GetLastInputInfo.
            var events = input.ToArray();
            uint stamp = unchecked((uint)Environment.TickCount);
            for (int i=0; i<events.Length; i++) {
                if (events[i].type == 0) events[i].data.mouse.time = stamp;
                else events[i].data.key.time = stamp;
            }
            if (SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) != events.Length)
                throw new Exception("input rejected or partial, do not replay");
            for (int i=0; i<10 && Last()==baseline && baseline!=stamp; i++) Thread.Sleep(1);
            if (Last()!=stamp) {
                if (run.Length>0) stopped[run]=1;
                throw new Exception("user_took_over or delayed input, inspect before retrying");
            }
            baseline=stamp;
        }
        static Input MouseEvent(int absX, int absY, uint flags, uint data) {
            var m = new Mouse { x=absX, y=absY, flags=flags, data=data };
            return new Input { type=0, data=new Payload { mouse=m } };
        }
        void ClickAt(int x, int y, string kind) {
            Bounds b = win.Rect();
            if (x < b.left || x > b.right || y < b.top || y > b.bottom)
                throw new Exception("click coordinates outside target window");
            int vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
            int vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
            int vw = Math.Max(1, GetSystemMetrics(78)); // SM_CXVIRTUALSCREEN
            int vh = Math.Max(1, GetSystemMetrics(79)); // SM_CYVIRTUALSCREEN
            int ax = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
            int ay = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
            ax = Math.Max(0, Math.Min(65535, ax));
            ay = Math.Max(0, Math.Min(65535, ay));
            const uint MOVE_ABS = 0x0001 | 0x8000 | 0x4000; // MOVE | ABSOLUTE | VIRTUALDESK
            const uint LDOWN = 0x0002, LUP = 0x0004, RDOWN = 0x0008, RUP = 0x0010;
            var input = new List<Input>();
            input.Add(MouseEvent(ax, ay, MOVE_ABS, 0));
            if (kind == "rightclick") {
                input.Add(MouseEvent(ax, ay, RDOWN, 0));
                input.Add(MouseEvent(ax, ay, RUP, 0));
            } else {
                input.Add(MouseEvent(ax, ay, LDOWN, 0));
                input.Add(MouseEvent(ax, ay, LUP, 0));
                if (kind == "doubleclick") {
                    input.Add(MouseEvent(ax, ay, LDOWN, 0));
                    input.Add(MouseEvent(ax, ay, LUP, 0));
                }
            }
            Send(input);
        }
        void MoveTo(int x, int y) {
            Bounds b = win.Rect();
            if (x < b.left || x > b.right || y < b.top || y > b.bottom)
                throw new Exception("coordinates outside target window");
            int vx = GetSystemMetrics(76);
            int vy = GetSystemMetrics(77);
            int vw = Math.Max(1, GetSystemMetrics(78));
            int vh = Math.Max(1, GetSystemMetrics(79));
            int ax = Math.Max(0, Math.Min(65535, (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1))));
            int ay = Math.Max(0, Math.Min(65535, (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1))));
            const uint MOVE_ABS = 0x0001 | 0x8000 | 0x4000;
            Send(new List<Input> { MouseEvent(ax, ay, MOVE_ABS, 0) });
        }
        void Scroll(int dy, Map step) {
            if (dy == 0) return;
            if (step.ContainsKey("x") && step.ContainsKey("y")) {
                MoveTo(Number(step, "x", 0), Number(step, "y", 0));
                Thread.Sleep(20);
            }
            const uint WHEEL = 0x0800;
            var input = new List<Input> { MouseEvent(0, 0, WHEEL, unchecked((uint)dy)) };
            Send(input);
        }
        public void Press(string key) {
            int code;
            if (!keys.TryGetValue(key,out code)) throw new Exception("unsupported key");
            var input = new List<Input>();
            bool ctrl = key.StartsWith("ctrl+");
            if (ctrl) input.Add(Event(17,false,false));
            input.Add(Event(code,false,false));
            input.Add(Event(code,true,false));
            if (ctrl) input.Add(Event(17,true,false));
            Send(input);
        }
        public void Type(string text, AutomationElement target) {
            if (text.Length<1 || text.Length>4096 || text.Any(Char.IsControl))
                throw new Exception("type needs 1-4096 plain text characters");
            if (target == null || target.Current.IsPassword || !Inside(win,target,false))
                throw new Exception("protected or missing focused control");
            for (int i=0; i<text.Length;) {
                if (!Automation.Compare(target, AutomationElement.FocusedElement))
                    throw new Exception("focus changed, do not replay");
                var input = new List<Input>();
                do {
                    char c = text[i++];
                    input.Add(Event(c,false,true));
                    input.Add(Event(c,true,true));
                } while (i<text.Length && (input.Count<64 || Char.IsLowSurrogate(text[i])));
                Send(input);
            }
        }
        public void Navigate(string text) {
            Uri uri;
            if ((win.name!="chrome" && win.name!="msedge") || text.Length>4096 ||
                text.Any(Char.IsControl) || !Uri.TryCreate(text,UriKind.Absolute,out uri) ||
                (uri.Scheme!="http" && uri.Scheme!="https") || uri.UserInfo.Length!=0 ||
                !(text.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
                  text.StartsWith("http://", StringComparison.OrdinalIgnoreCase)))
                throw new Exception("navigate requires Chrome/Edge and a full HTTP(S) URL");
            Press("ctrl+l");
            for (int i=0; i<20; i++) {
                Wait(25);
                var address = AutomationElement.FocusedElement;
                object raw;
                if (address==null || address.Current.ControlType!=ControlType.Edit ||
                    !Inside(win,address,true) || !address.TryGetCurrentPattern(ValuePattern.Pattern,out raw))
                    continue;
                Press("ctrl+a");
                Type(text,address);
                for (int n=0; n<24; n++) {
                    Wait(25);
                    if (!Automation.Compare(address,AutomationElement.FocusedElement)) break;
                    if (((ValuePattern)raw).Current.Value == text && Inside(win,address,true)) {
                        Press("enter");
                        Wait(150);
                        return;
                    }
                }
                throw new Exception("address readback failed, Enter not sent");
            }
            throw new Exception("address bar not found, no typing or Enter");
        }
        public void Act(Map step) {
            Check();
            string action = Str(step,"action");
            switch(action) {
                case "type": Type(Str(step,"text"), AutomationElement.FocusedElement); break;
                case "key": Press(Str(step,"key").ToLowerInvariant()); break;
                case "navigate": Navigate(Str(step,"text")); break;
                case "click_at": case "doubleclick": case "rightclick":
                    ClickAt(Number(step,"x",0), Number(step,"y",0), action);
                    break;
                case "hover": case "move":
                    MoveTo(Number(step,"x",0), Number(step,"y",0));
                    break;
                case "scroll":
                    Scroll(Number(step,"dy",0), step);
                    break;
                case "click": case "wait_for": case "set_value":
                    var el = Named(win,step,run);
                    for (int i=0; el==null && action=="wait_for" && i<8; i++) {
                        Wait(75);
                        el = Named(win,step,run);
                    }
                    if (el==null) throw new Exception("control not found");
                    Check();
                    if (action=="wait_for") break;
                    if (action=="click") {
                        var pattern = (InvokePattern)el.GetCurrentPattern(InvokePattern.Pattern);
                        Check();
                        pattern.Invoke();
                    } else {
                        if (!step.ContainsKey("text")) throw new Exception("missing text");
                        var value = (ValuePattern)el.GetCurrentPattern(ValuePattern.Pattern);
                        Check();
                        value.SetValue(Str(step,"text"));
                        if (value.Current.Value!=Str(step,"text")) throw new Exception("value not verified, inspect again");
                    }
                    break;
                default: throw new Exception("unsupported action");
            }
        }
    }

    // Capture the selected HWND only, including when another window covers it.
    // Never fall back to a screen rectangle that can contain unrelated windows.
    static Bitmap Frame(Window win, int limit) {
        win.Check(false);
        Bounds b = win.Rect();
        int w=b.right-b.left, h=b.bottom-b.top;
        if (IsIconic(win.hwnd) || w<2 || h<2 || (long)w*h>24000000)
            throw new Exception("restore or resize window before capture");
        using (var image = new Bitmap(w,h,PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(image)) {
                var dc = g.GetHdc();
                try {
                    if (!PrintWindow(win.hwnd,dc,2)) throw new Exception("window capture failed");
                } finally { g.ReleaseHdc(dc); }
            }
            win.Check(false);
            bool visible = false;
            for (int x=0; x<w && !visible; x+=Math.Max(1,w/32))
                for (int y=0; y<h && !visible; y+=Math.Max(1,h/24))
                    visible = image.GetPixel(x,y).GetBrightness()>0.03f;
            if (!visible) throw new Exception("blank or protected window, use read");
            double scale = Math.Min(1.0,(double)limit/Math.Max(w,h));
            return new Bitmap(image,Math.Max(1,(int)(w*scale)),Math.Max(1,(int)(h*scale)));
        }
    }
    static long Save(Bitmap image, string path) {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        using (var stream = new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
            image.Save(stream,ImageFormat.Png);
            return stream.Length;
        }
    }
    static object Watch(Window win, object id, string run) {
        int frames=0;
        string previous=null;
        for (int n=0; n<8; n++) {
            if (n>0) Thread.Sleep(120);
            CheckRun(run);
            using (var image=Frame(win,800))
            using (var buffer=new MemoryStream()) {
                image.Save(buffer,ImageFormat.Jpeg);
                string jpeg=Convert.ToBase64String(buffer.ToArray());
                if (jpeg==previous) continue;
                if (jpeg.Length>700000) throw new Exception("window frame too large");
                CheckRun(run);
                Emit(new {id, @event="frame", seq=++frames, jpeg});
                previous=jpeg;
            }
        }
        return new {frames};
    }
    static void Scan(Window win, Guard guard, string path, int count) {
        if (String.IsNullOrEmpty(path) || count<1 || count>4) throw new Exception("invalid scan request");
        using (var sample=Frame(win,1080))
        using (var sheet=new Bitmap(sample.Width,sample.Height*count))
        using (var g=Graphics.FromImage(sheet)) {
            for (int i=0; i<count; i++) {
                guard.Press("pagedown");
                guard.Wait(200);
                using (var frame=Frame(win,1080))
                    g.DrawImage(frame,0,sample.Height*i,sample.Width,sample.Height);
            }
            guard.Check();
            Save(sheet,path);
        }
    }

    static byte[] lastFrameSample;
    static IntPtr lastFrameHwnd;

    static byte[] SampleBitmap(Bitmap image) {
        const int cols = 32, rows = 24;
        var sample = new byte[cols * rows];
        int w = Math.Max(1, image.Width), h = Math.Max(1, image.Height);
        for (int y = 0; y < rows; y++) {
            int py = Math.Min(h - 1, y * h / rows);
            for (int x = 0; x < cols; x++) {
                int px = Math.Min(w - 1, x * w / cols);
                var c = image.GetPixel(px, py);
                sample[y * cols + x] = (byte)((c.R * 30 + c.G * 59 + c.B * 11) / 100);
            }
        }
        return sample;
    }

    static bool SampleChanged(byte[] a, byte[] b) {
        if (a == null || b == null || a.Length != b.Length) return true;
        int diff = 0;
        for (int i = 0; i < a.Length; i++) {
            if (Math.Abs(a[i] - b[i]) > 12) diff++;
        }
        return diff > a.Length / 40;
    }

    static byte[] EncodeJpeg(Bitmap image, long quality) {
        var codec = ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.FormatID == ImageFormat.Jpeg.Guid);
        using (var ms = new MemoryStream()) {
            if (codec != null) {
                using (var ep = new EncoderParameters(1)) {
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                    image.Save(ms, codec, ep);
                }
            } else {
                image.Save(ms, ImageFormat.Jpeg);
            }
            return ms.ToArray();
        }
    }

    static string CompactGroundedUI(Window win, Bounds b) {
        double lw = Math.Max(1.0, b.right - b.left), lh = Math.Max(1.0, b.bottom - b.top);
        var lines = new List<string>();
        var todo = new Queue<AutomationElement>();
        todo.Enqueue(AutomationElement.FromHandle(win.hwnd));
        var walker = TreeWalker.ControlViewWalker;
        var sw = Stopwatch.StartNew();
        int chars = 0, visited = 0;
        while (todo.Count > 0 && lines.Count < 55 && chars < 2200 && visited < 400 && sw.ElapsedMilliseconds < 180) {
            var node = todo.Dequeue();
            visited++;
            try {
                var cur = node.Current;
                string name = cur.IsPassword ? "" : (cur.Name ?? "").Trim();
                if (name.Length > 0) {
                    var rect = cur.BoundingRectangle;
                    if (!rect.IsEmpty && rect.Width > 1 && rect.Height > 1) {
                        int nx = (int)Math.Round(((rect.Left + rect.Width / 2.0) - b.left) / lw * 1000.0);
                        int ny = (int)Math.Round(((rect.Top + rect.Height / 2.0) - b.top) / lh * 1000.0);
                        if (nx >= 0 && nx <= 1000 && ny >= 0 && ny <= 1000) {
                            string role = cur.ControlType.ProgrammaticName.Replace("ControlType.", "");
                            string clean = name.Replace('\n', ' ').Replace('\r', ' ');
                            if (clean.Length > 48) clean = clean.Substring(0, 48);
                            string row = role + " \"" + clean + "\" @ " + nx + "," + ny;
                            lines.Add(row);
                            chars += row.Length + 1;
                        }
                    }
                }
                for (var c = walker.GetFirstChild(node); c != null && todo.Count < 500; c = walker.GetNextSibling(c)) {
                    todo.Enqueue(c);
                }
            } catch (ElementNotAvailableException) {}
        }
        return String.Join("\n", lines);
    }

    static object CaptureFrame(Window win, Map req, string run) {
        int maxEdge = Math.Max(320, Math.Min(1920, Number(req, "max_edge", 1024)));
        bool waitChange = Str(req, "wait_change").Equals("True", StringComparison.OrdinalIgnoreCase);
        int timeoutMs = Math.Max(50, Math.Min(3000, Number(req, "timeout_ms", 400)));
        int settleMs = Math.Max(0, Math.Min(250, Number(req, "settle_ms", 40)));
        var sw = Stopwatch.StartNew();
        byte[] baseline = (lastFrameHwnd == win.hwnd) ? lastFrameSample : null;
        Bitmap latest = null;
        byte[] latestSample = null;
        bool changed = false;

        try {
            if (waitChange && baseline != null) {
                while (sw.ElapsedMilliseconds < timeoutMs) {
                    CheckRun(run);
                    var cand = Frame(win, maxEdge);
                    var s = SampleBitmap(cand);
                    if (latest != null) latest.Dispose();
                    latest = cand;
                    latestSample = s;
                    if (SampleChanged(baseline, s)) {
                        changed = true;
                        break;
                    }
                    Thread.Sleep(25);
                }
                if (changed && settleMs > 0) {
                    while (sw.ElapsedMilliseconds < timeoutMs) {
                        Thread.Sleep(settleMs);
                        CheckRun(run);
                        var cand = Frame(win, maxEdge);
                        var s = SampleBitmap(cand);
                        bool stillMoving = SampleChanged(latestSample, s);
                        if (latest != null) latest.Dispose();
                        latest = cand;
                        latestSample = s;
                        if (!stillMoving) break;
                    }
                }
            }
            if (latest == null) {
                latest = Frame(win, maxEdge);
                latestSample = SampleBitmap(latest);
            }
            lastFrameHwnd = win.hwnd;
            lastFrameSample = latestSample;
            byte[] jpegBytes = EncodeJpeg(latest, 72L);
            Bounds b = win.Rect();
            string uiSummary = Str(req, "include_ui").Equals("True", StringComparison.OrdinalIgnoreCase)
                ? CompactGroundedUI(win, b)
                : "";
            return new {
                jpeg = Convert.ToBase64String(jpegBytes),
                bytes = jpegBytes.Length,
                width = latest.Width,
                height = latest.Height,
                origin_x = b.left,
                origin_y = b.top,
                logical_w = b.right - b.left,
                logical_h = b.bottom - b.top,
                window = win.handle,
                window_title = win.title,
                pid = win.pid,
                app = win.name,
                frontmost = win.active,
                capture = waitChange ? (changed ? "win_change" : "win_timeout") : "win_direct",
                changed,
                waited_ms = (int)sw.ElapsedMilliseconds,
                ui_summary = uiSummary
            };
        } finally {
            if (latest != null) latest.Dispose();
        }
    }

    static object OpenApp(Map req, string run) {
        CheckRun(run);
        string raw = Str(req, "app");
        if (String.IsNullOrWhiteSpace(raw)) raw = Str(req, "text");
        raw = raw.Trim();
        if (String.IsNullOrWhiteSpace(raw)) throw new Exception("open requires an app name or URL");
        if (raw.Equals("google chrome", StringComparison.OrdinalIgnoreCase)) raw = "chrome";
        if (raw.Equals("microsoft edge", StringComparison.OrdinalIgnoreCase) ||
            raw.Equals("edge", StringComparison.OrdinalIgnoreCase)) raw = "msedge";
        var psi = new ProcessStartInfo(raw) { UseShellExecute = true };
        Process.Start(psi);
        IntPtr before = GetForegroundWindow();
        for (int i = 0; i < 20; i++) {
            Thread.Sleep(40);
            if (GetForegroundWindow() != before) break;
        }
        return new { opened = raw };
    }

    static object CapturePrimaryScreen(Map req, string run) {
        CheckRun(run);
        int maxEdge = Math.Max(320, Math.Min(1920, Number(req, "max_edge", 1024)));
        var bounds = Forms.Screen.PrimaryScreen.Bounds;
        using (var full = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(full)) {
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size);
            }
            double scale = Math.Min(1.0, (double)maxEdge / Math.Max(bounds.Width, bounds.Height));
            using (var scaled = new Bitmap(full, Math.Max(1, (int)(bounds.Width * scale)), Math.Max(1, (int)(bounds.Height * scale)))) {
                byte[] jpegBytes = EncodeJpeg(scaled, 72L);
                return new {
                    jpeg = Convert.ToBase64String(jpegBytes),
                    bytes = jpegBytes.Length,
                    width = scaled.Width,
                    height = scaled.Height,
                    origin_x = bounds.Left,
                    origin_y = bounds.Top,
                    logical_w = bounds.Width,
                    logical_h = bounds.Height,
                    window = 0L,
                    window_title = "Desktop",
                    pid = 0,
                    app = "Desktop",
                    frontmost = true,
                    capture = "win_screen",
                    changed = true,
                    waited_ms = 0
                };
            }
        }
    }

    static object Dispatch(Map req) {
        string op=Str(req,"op"), run=Str(req,"run_id"), app=Str(req,"app");
        if (op=="status") return new {platform="windows", stopped=stopped.ContainsKey(run), suspended=paused==run};
        if (op=="open" || op=="launch") return OpenApp(req, run);
        if (op=="list_apps") {
            var apps=Windows("").GroupBy(w => w.pid).Select(group => new {
                name=group.First().name, bundle=group.First().name+".exe",
                pid=group.Key, active=group.Any(w => w.active)
            }).ToArray();
            return new {apps};
        }
        List<Window> found;
        if (String.IsNullOrWhiteSpace(app)) {
            if (op == "frame" || op == "write") {
                IntPtr fg = GetForegroundWindow();
                found = Windows("").Where(w => w.hwnd == fg).ToList();
                if (found.Count == 0 && op == "frame") return CapturePrimaryScreen(req, run);
                if (found.Count == 0) throw new Exception("no foreground window");
            } else {
                throw new Exception("missing app");
            }
        } else {
            found = Windows(app);
        }
        if (req.ContainsKey("window")) found.RemoveAll(w => w.handle!=Convert.ToInt64(req["window"]));
        if (found.Count==0) {
            if (op == "frame") return CapturePrimaryScreen(req, run);
            throw new Exception("no matching visible window");
        }
        Window win;
        if (op=="get_app") {
            win = found[0];
            if (found.Any(w => w.pid!=win.pid)) throw new Exception("multiple processes, specify PID from list_apps");
            return new {win.name, win.pid, frontmost=found.Any(w=>w.active),
                window_count=found.Count, windows=found.Select(w=>w.Info()).ToArray()};
        }
        if (found.Count != 1) {
            if (op == "frame" || op == "write") {
                // 流式执行时优先取前台窗口，其次按面积最大主窗口消歧。
                win = found.FirstOrDefault(w => w.active) ?? found.OrderByDescending(w => {
                    try { var r = w.Rect(); return (long)(r.right - r.left) * (r.bottom - r.top); }
                    catch { return 0L; }
                }).First();
            } else {
                throw new Exception("multiple windows, specify window handle from get_app");
            }
        } else {
            win = found[0];
        }
        win.Check(false);
        CheckRun(run);
        string label = op=="write" ? Str(req,"action") : op;
        Bar.UpdateTask(win,run,label);

        if (op=="frame") return CaptureFrame(win, req, run);
        if (op=="read") return Read(win,req);
        string path=Str(req,"output_path");
        CheckRun(run);
        if (op=="watch") return Watch(win,req["id"],run);
        if (op=="screenshot") {
            if (path=="") throw new Exception("screenshot requires a vision model");
            using (var image=Frame(win,1920)) {
                CheckRun(run);
                return new {path, bytes=Save(image,path)};
            }
        }
        if (op!="write" && op!="sequence") throw new Exception("unsupported operation");
        string action=op=="sequence" ? op : Str(req,"action");
        int completed=0;
        try {
            if (action=="focus") {
                CheckRun(run);
                if (IsIconic(win.hwnd)) ShowWindow(win.hwnd, 9); // SW_RESTORE
                if (!win.active && !SetForegroundWindow(win.hwnd))
                    throw new Exception("Windows denied focus, ask user to foreground the window");
                for (int i=0; i<15 && !win.active; i++) Thread.Sleep(20);
                win.Check(true);
            } else {
                if (action=="navigate" && !win.active) {
                    if (IsIconic(win.hwnd)) ShowWindow(win.hwnd, 9);
                    SetForegroundWindow(win.hwnd);
                    for (int i=0; i<20 && !win.active; i++) Thread.Sleep(20);
                }
                win.Check(true);
                var guard=new Guard(win,run);
                if (op=="sequence") {
                    var steps=(object[])req["steps"];
                    foreach (Map step in steps) {
                        Bar.UpdateTask(win,run,"执行步骤 " + (completed+1) + "/" + steps.Length);
                        guard.Act(step);
                        Emit(new {id=req["id"], @event="step", done=++completed, total=steps.Length});
                        if (completed<steps.Length) guard.Wait(35);
                    }
                } else if (action=="page_scan") {
                    Scan(win,guard,path,Number(req,"pages",1));
                } else {
                    guard.Act(req);
                }
            }
        } catch (Exception e) {
            throw new Exception(e.Message+" (completed steps: "+completed+", inspect before retrying)");
        } finally {
            snapshot=null;
            rows=null;
        }
        var result=new Map { {"action",action}, {"target",win.name}, {"via","Windows UI Automation / Win32"} };
        if (action=="navigate") result["note"]="Address verified, Enter sent. Check page readiness.";
        if (action=="sequence") result["note"]="Completed steps: "+completed;
        if (Str(req,"observe")=="True") {
            try {
                win.Check(true);
                result["observation"]=Read(win,req);
            } catch (Exception e) { result["observation_error"]=e.Message; }
        }
        return result;
    }
    public static void Run() {
        SetProcessDPIAware();
        string line;
        while ((line=Console.ReadLine())!=null) {
            object id=null;
            try {
                var req=(Map)json.DeserializeObject(line);
                id=req["id"];
                var data=Dispatch(req);
                Emit(new {id,ok=true,data});
            } catch (Exception e) {
                Emit(new {id,ok=false,error=e.Message});
            }
        }
    }
}
