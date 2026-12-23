// Compiled once by the bundled Windows host using the .NET Framework C# compiler.
// Input is JSONL only. Do not evaluate scripts, launch apps or read the clipboard.
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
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

public static partial class LajiDesktop {
    delegate bool Visitor(IntPtr hwnd, IntPtr state);
    [StructLayout(LayoutKind.Sequential)] struct Bounds { public int left, top, right, bottom; }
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
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmdShow);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern uint GetQueueStatus(uint flags);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    static readonly Dictionary<string, int> keys = new Dictionary<string, int> {
        {"ctrl+n",78},{"enter",13},{"return",13},{"escape",27},{"tab",9},{"backspace",8},{"delete",46},{"space",32},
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
        public string selectedTitle;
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
            // WeCom profile cards and owner-drawn dialogs can have no caption.
            if (GetWindowText(h, title, title.Capacity) == 0 && h!=GetForegroundWindow()) return true;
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
        public bool inDocument;
    }
    static string snapshot, ownerRun;
    static IntPtr ownerWindow;
    static int snapshotRevision;
    static List<Row> rows;
    static List<Row> Walk(Window win, int budget, out bool truncated) {
        var result = new List<Row>();
        var web = new Queue<bool>();
        web.Enqueue(false);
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
            bool inDocument=web.Dequeue();
            try {
                var current = node.Current;
                string role = current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                string name = current.IsPassword ? "[protected]" : current.Name ?? "";
                if (name.Length > 300) name = name.Substring(0,300);
                name = name.Replace('\n',' ').Replace('\r',' ');
                inDocument |= current.ControlType==ControlType.Document;
                result.Add(new Row { element=node, label=name, role=role, inDocument=inDocument });
                budget -= name.Length + role.Length + 12;
                for (var child = walker.GetFirstChild(node); child != null; child = walker.GetNextSibling(child)) {
                    if (todo.Count + result.Count >= 300 || timer.ElapsedMilliseconds > 1600) {
                        truncated = true;
                        break;
                    }
                    todo.Enqueue(child);
                    web.Enqueue(inDocument);
                }
            } catch (ElementNotAvailableException) { truncated = true; }
        }
        return result;
    }
    static object Read(Window win, Map request) {
        bool truncated;
        snapshot = null;
        int budget = Math.Min(16000, Math.Max(256, Number(request, "max_chars", 9000)));
        snapshotRevision = Volatile.Read(ref ControlFor(Str(request,"run_id")).generation);
        rows = Walk(win, budget, out truncated);
        bool browser=win.name=="chrome" || win.name=="msedge";
        int retries=0;
        if (browser && !truncated && !rows.Any(r=>r.inDocument)) {
            // Chromium can expose only its toolbar while UIA initializes.
            CheckRun(Str(request,"run_id"));
            Thread.Sleep(120);
            win.Check(false);
            rows=Walk(win,budget,out truncated);
            retries++;
        }
        int fields=rows.Count(r=>r.inDocument && (r.role=="Edit" || r.role=="ComboBox"));
        CheckRun(Str(request, "run_id"));
        if (snapshotRevision != Volatile.Read(ref ControlFor(Str(request,"run_id")).generation)) throw new Exception("stale_control, inspect again");
        ownerRun = Str(request, "run_id");
        ownerWindow = win.hwnd;
        snapshot = Guid.NewGuid().ToString("N");
        var lines = rows.Select((r,i) => "[" + (i+1) + "] " + r.role + " " + r.label);
        return new { app=win.name, window_title=win.title, snapshot, rows=rows.Count,
            web_ax_retries=retries, web_ax_fields=fields, web_ax_nodes=rows.Count(r=>r.inDocument),
            web_ax_hint=browser && !rows.Any(r=>r.inDocument) ? "未读取到网页内容，勿将地址栏当作网页输入框。" : "",
            nodes=rows.Count, truncated, text=String.Join("\n", lines), hint="window=" + win.handle };
    }
    // One-use capability for a window image. Never guess whether an untagged
    // point was relative, especially on desktops with negative origins.
    sealed class Shot {
        public string token=Guid.NewGuid().ToString("N"), run;
        public Window target;
        public Bounds bounds;
        public int width,height,revision;
        public Stopwatch age=Stopwatch.StartNew();
        public bool Matches(Window win, string id) {
            var b=win.Rect();
            return run==id && target.hwnd==win.hwnd && target.pid==win.pid &&
                revision==Volatile.Read(ref ControlFor(id).generation) && age.ElapsedMilliseconds<60000 &&
                b.left==bounds.left && b.top==bounds.top && b.right==bounds.right && b.bottom==bounds.bottom;
        }
        public Point MapPoint(int x,int y) {
            if (x<0 || y<0 || x>=width || y>=height) throw new Exception("E_REOBSERVE 截图坐标越界");
            return new Point(bounds.left+(int)((x+0.5)*(bounds.right-bounds.left)/width),
                bounds.top+(int)((y+0.5)*(bounds.bottom-bounds.top)/height));
        }
    }
    static Shot lastShot;

    static AutomationElement Named(Window win, Map req, string run) {
        Row row;
        if (req.ContainsKey("index")) {
            int i = Number(req,"index",0);
            if (snapshot == null || snapshot != Str(req,"snapshot") || ownerWindow != win.hwnd ||
                snapshotRevision != Volatile.Read(ref ControlFor(run).generation) || ownerRun != run || i < 1 || i > rows.Count) throw new Exception("stale_control, read again");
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
        if ((win.name=="chrome" || win.name=="msedge") && !row.inDocument &&
            (row.role=="Edit" || row.role=="ComboBox") &&
            (String.IsNullOrWhiteSpace(Str(req,"name")) || Str(req,"name")!=row.label))
            throw new Exception("E_REOBSERVE 浏览器工具栏输入框需要明确名称");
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
    // Retain only an in-memory content fingerprint and the original UIA field.
    // A tab switch, closed window or inaccessible source invalidates the run.
    sealed class EditorSource {
        public string token=Guid.NewGuid().ToString("N");
        public Window owner;
        public AutomationElement field;
        public byte[] stamp;

        static byte[] Stamp(string value) {
            using (var hash=System.Security.Cryptography.SHA256.Create())
                return hash.ComputeHash(Encoding.Unicode.GetBytes(value));
        }
        static string Text(Window window, AutomationElement node) {
            if (node==null || node.Current.IsPassword || node.Current.IsOffscreen ||
                !Inside(window,node,false)) return null;
            object raw;
            if (node.TryGetCurrentPattern(ValuePattern.Pattern,out raw))
                return ((ValuePattern)raw).Current.Value;
            if (node.TryGetCurrentPattern(TextPattern.Pattern,out raw))
                return ((TextPattern)raw).DocumentRange.GetText(1048577);
            return null;
        }
        public void Validate(string expected) {
            try {
                owner.Check(false);
                var title = new StringBuilder(512);
                GetWindowText(owner.hwnd,title,title.Capacity);
                string value=Text(owner,field);
                if (token==expected && title.ToString()==owner.title && value!=null &&
                    stamp.SequenceEqual(Stamp(value))) return;
            } catch (Exception) { }
            throw new Exception("E_SOURCE_CHANGED 来源文稿已更改或不可读取");
        }
        public static object Inspect(Window window, string run, bool bind) {
            if (window.name!="notepad" || !window.active) return null;
            try {
                var field=AutomationElement.FocusedElement;
                if (field==null || (field.Current.ControlType!=ControlType.Document &&
                    (field.Current.ControlType!=ControlType.Edit || field.Current.ClassName!="Edit")) ||
                    Inside(window,field,true)) return null;
                string text=Text(window,field);
                if (text==null || text.Length>1048576) return null;
                if (bind && run!="" && text.Length>0 && ControlFor(run).source==null)
                    ControlFor(run).source=new EditorSource { owner=window,field=field,stamp=Stamp(text) };
                return new { characters=text.Length, nonempty_lines=text.Split('\n').Count(l=>!String.IsNullOrWhiteSpace(l)) };
            } catch (Exception) { return null; }
        }
    }

    sealed class RunControl {
        public EditorSource source;
        public Window pendingBrowser;
        public volatile bool paused;
        public volatile bool needsFrame;
        public volatile int transitionPid;
        public volatile bool streaming;
        public volatile bool temporary;
        int lastMove;
        public volatile string reason;
        public int generation;
        public void Pause(bool value, string message=null) {
            lock (this) {
                temporary=false;
                reason=message;
                needsFrame=true;
                Interlocked.Increment(ref generation);
                paused=value;
            }
        }
        public void HumanInput(bool movement,int now) {
            lock (this) {
                if (!streaming || (paused && !temporary)) return;
                if (movement) {
                    lastMove=now;
                    if (temporary) return;
                }
                Pause(true,movement ? "临时让出鼠标" : "你已接管");
                temporary=movement;
            }
        }
        public void ResumeIfIdle(int now) {
            lock (this) {
                if (temporary && unchecked((uint)(now-lastMove))>=1500) Pause(false);
            }
        }
        public void Observed(int revision) {
            lock (this) {
                if (paused || generation!=revision) throw new Exception("E_USER_PAUSED 观察期间输入已变化");
                transitionPid=0;
                needsFrame=false;
            }
        }
    }
    static readonly ConcurrentDictionary<string,RunControl> controls = new ConcurrentDictionary<string,RunControl>();
    static RunControl ControlFor(string run) {
        return controls.GetOrAdd(run, id => new RunControl());
    }
    static void CheckRun(string run) {
        if (stopped.ContainsKey(run)) throw new Exception("E_USER_STOPPED");
        var state=ControlFor(run);
        state.ResumeIfIdle(Environment.TickCount);
        if (state.paused) throw new Exception("E_USER_PAUSED "+(state.reason ?? "用户已暂停，请等待继续，勿重试"));
    }
    // Closing a modal or opening a profile card may replace the HWND without
    // any human input. Never transfer a click or keystroke to the new HWND.
    static void CheckForeground(string run, int pid, IntPtr expected) {
        CheckRun(run);
        IntPtr fg=GetForegroundWindow();
        if (fg==expected && fg!=IntPtr.Zero) return;
        // Windows can briefly report no foreground window while destroying a modal.
        for (int i=0; fg==IntPtr.Zero && i<6; i++) {
            Thread.Sleep(15);
            CheckRun(run);
            fg=GetForegroundWindow();
        }
        int owner;
        if (fg!=IntPtr.Zero && pid>0 && GetWindowThreadProcessId(fg,out owner)!=0 && owner==pid) {
            CheckRun(run);
            if (fg==expected) return;
            ControlFor(run).transitionPid=pid;
            ControlFor(run).needsFrame=true;
            throw new Exception("E_REOBSERVE 同一应用已切换窗口，旧操作可能已生效。请查看新窗口，勿重复点击");
        }
        TakeOver(run,"前台已切到其他应用或不可用");
    }

    static void TakeOver(string run, string reason) {
        var state=ControlFor(run);
        if (state.streaming && run.Length>0 && Environment.UserInteractive) {
            state.Pause(true,reason);
            throw new Exception("E_USER_PAUSED "+reason);
        }
        if (run.Length>0) stopped[run]=1;
        throw new Exception("user_took_over "+reason);
    }

    // A short-lived, click-through ring. It never receives focus or input.
    sealed class ClickRing : Forms.Form {
        readonly Forms.Timer timer = new Forms.Timer { Interval=240 };
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override Forms.CreateParams CreateParams {
            get {
                var cp=base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x80 | 0x20;
                return cp;
            }
        }
        public ClickRing() {
            FormBorderStyle=Forms.FormBorderStyle.None;
            ShowInTaskbar=false;
            TopMost=true;
            StartPosition=Forms.FormStartPosition.Manual;
            TransparencyKey=BackColor=Color.Magenta;
            timer.Tick+=delegate { timer.Stop(); Hide(); };
        }
        protected override void OnPaint(Forms.PaintEventArgs e) {
            using (var border=new Pen(Color.FromArgb(26,64,57),5))
            using (var mint=new Pen(Color.Aquamarine,3)) {
                e.Graphics.DrawEllipse(border,3,3,Width-7,Height-7);
                e.Graphics.DrawEllipse(mint,3,3,Width-7,Height-7);
            }
        }
        public void Flash(int x,int y,int radius) {
            timer.Stop();
            SetBounds(x-radius,y-radius,2*radius,2*radius);
            Show();
            timer.Start();
        }
    }

    sealed class Bar : Forms.Form {
        readonly ClickRing ring=new ClickRing();
        readonly WindowGlow glow;
        readonly ActionRipple ripple;
        public static void CaptureDesktop(Action copy) {
            var bar=instance;
            if (bar==null) { copy(); return; }
            // Keep the animation timer off the UI queue until the copy completes.
            bar.Invoke((Action)delegate {
                bar.glow.HideNow();
                WindowGlow.DwmFlush();
                copy();
            });
        }
        public static void Highlight(string run,int x,int y) {
            var bar=instance;
            if (bar==null || run=="") return;
            bar.BeginInvoke((Action)delegate {
                if (!stopped.ContainsKey(run) && activities.ContainsKey(run))
                    bar.ring.Flash(x,y,bar.D(17));
            });
        }
        class Activity {
            public Window window;
            public string run, label;
            public long expiry;
            public bool ending;
            public int palette;
        }
        static readonly ConcurrentDictionary<string,Activity> activities = new ConcurrentDictionary<string,Activity>();
        static readonly Color mint=Color.FromArgb(110,242,201);
        static readonly Color coral=Color.FromArgb(255,120,120);
        readonly Forms.ToolTip tips=new Forms.ToolTip();
        readonly Forms.Button tasks = new Forms.Button();
        readonly Forms.ContextMenuStrip menu = new Forms.ContextMenuStrip();
        string selected;
        static bool started;
        static volatile Bar instance;
        static volatile string visibleRun;
        static volatile RectangleBox dockArea,menuArea;
        sealed class RectangleBox {
            public readonly Rectangle bounds;
            public RectangleBox(Rectangle rect) { bounds=rect; }
        }
        void PublishBounds() {
            dockArea=Visible ? new RectangleBox(Bounds) : null;
            visibleRun=Visible && shown!=null ? shown.run : null;
        }
        public static bool IsDock(Point point) {
            var dock=dockArea;
            var popup=menuArea;
            return (dock!=null && dock.bounds.Contains(point)) || (popup!=null && popup.bounds.Contains(point));
        }
        public static string CurrentRun { get { return visibleRun; } }
        public static void Pulse(int x, int y, bool rightClick) {
            var bar = instance;
            if (bar == null || bar.IsDisposed) return;
            try {
                bar.BeginInvoke((Action)delegate {
                    if (!bar.IsDisposed) bar.ripple.Pulse(x, y, rightClick);
                });
            } catch (Exception) { }
        }
        public static void Avoid(Point point) {
            var bar=instance;
            if (bar==null) return;
            bar.Invoke((Action)delegate {
                if (!bar.Visible || !bar.Bounds.Contains(point)) return;
                var area=Forms.Screen.FromPoint(point).WorkingArea;
                bar.Toggle(false);
                bar.Top=point.Y<area.Top+area.Height/2 ? area.Bottom-bar.Height-bar.D(12) : area.Top+bar.D(12);
            });
        }
        Activity shown;
        readonly Forms.Label title = new Forms.Label();
        readonly Forms.Label label = new Forms.Label();
        readonly Forms.Button stop = new Forms.Button();
        readonly Forms.Button pause = new Forms.Button();
        readonly Forms.Button eye = new Forms.Button();
        readonly Forms.PictureBox preview = new Forms.PictureBox();
        readonly Forms.Timer ticker = new Forms.Timer();
        bool capturing;
        int previewAt;
        bool dragging;
        Point dragOrigin;
        Color accent = mint;
        readonly float scale;
        int D(int value) { return (int)Math.Round(value*scale); }
        static void Round(Forms.Control control, int radius) {
            using (var path=new System.Drawing.Drawing2D.GraphicsPath()) {
                int d=radius*2, x=control.Width-d, y=control.Height-d;
                path.AddArc(0,0,d,d,180,90);
                path.AddArc(x,0,d,d,270,90);
                path.AddArc(x,y,d,d,0,90);
                path.AddArc(0,y,d,d,90,90);
                path.CloseFigure();
                control.Region=new Region(path);
            }
        }
        protected override void OnPaint(Forms.PaintEventArgs e) {
            base.OnPaint(e);
            var g=e.Graphics;
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.ScaleTransform(scale,scale);
            using (var path=new System.Drawing.Drawing2D.GraphicsPath())
            using (var brush=new SolidBrush(Color.FromArgb(36,accent))) {
                path.AddArc(12,11,26,26,180,90);
                path.AddArc(22,11,26,26,270,90);
                path.AddArc(22,21,26,26,0,90);
                path.AddArc(12,21,26,26,90,90);
                path.CloseFigure();
                g.FillPath(brush,path);
            }
            using (var brush=new SolidBrush(accent)) {
                if (shown!=null && stopped.ContainsKey(shown.run)) g.FillRectangle(brush,24,23,12,12);
                else if (shown!=null && ControlFor(shown.run).paused) {
                    g.FillRectangle(brush,24,22,4,14);
                    g.FillRectangle(brush,32,22,4,14);
                } else {
                    g.FillPolygon(brush,new Point[] {
                        new Point(25,24), new Point(40,30), new Point(34,32),
                        new Point(39,37), new Point(37,39), new Point(32,34), new Point(30,39)
                    });
                    using (var pen=new Pen(accent,1.5f)) {
                        g.DrawLine(pen,20,20,23,23);
                        g.DrawLine(pen,26,18,26,21);
                        g.DrawLine(pen,19,26,22,26);
                    }
                }
            }
            if (pause.Visible) using (var divider=new Pen(Color.FromArgb(38,Color.White)))
                g.DrawLine(divider,254,18,254,40);
        }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override Forms.CreateParams CreateParams {
            get {
                var cp=base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x80; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
                return cp;
            }
        }
        // Draw the symbols in logical pixels, independent of installed symbol fonts.
        Bitmap Symbol(Forms.Button button, bool active) {
            var icon=new Bitmap(D(button==eye ? 18 : 22),D(18));
            using (var g=Graphics.FromImage(icon))
            using (var brush=new SolidBrush(button.ForeColor))
            using (var pen=new Pen(button.ForeColor,1.45f)) {
                g.ScaleTransform(scale,scale);
                g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                pen.LineJoin=System.Drawing.Drawing2D.LineJoin.Round;
                pen.StartCap=pen.EndCap=System.Drawing.Drawing2D.LineCap.Round;
                if (button==eye) {
                    using (var path=new System.Drawing.Drawing2D.GraphicsPath()) {
                        path.AddBezier(1,9,5,2,13,2,17,9);
                        path.AddBezier(17,9,13,16,5,16,1,9);
                        path.CloseFigure();
                        if (active) {
                            g.FillPath(brush,path);
                            g.FillEllipse(Brushes.Black,5.5f,5.5f,7,7);
                            g.FillEllipse(brush,7,7,4,4);
                        } else {
                            g.DrawPath(pen,path);
                            g.FillEllipse(brush,6.5f,6.5f,5,5);
                        }
                    }
                } else if (button==tasks) {
                    g.DrawPolygon(pen,new Point[] {new Point(1,6),new Point(9,2),new Point(17,6),new Point(9,10)});
                    for (int y=9;y<=12;y+=3)
                        g.DrawLines(pen,new Point[] {new Point(1,y),new Point(9,y+4),new Point(17,y)});
                } else if (button==stop) {
                    g.FillRectangle(brush,4,4,10,10);
                } else if (active) {
                    g.FillPolygon(brush,new Point[] {new Point(5,3),new Point(15,9),new Point(5,15)});
                } else {
                    g.FillRectangle(brush,4,3,3.5f,12);
                    g.FillRectangle(brush,10.5f,3,3.5f,12);
                }
            }
            return icon;
        }
        void SetSymbol(Forms.Button button,bool active,Color tint) {
            if (button.Image!=null && button.ForeColor==tint && active.Equals(button.Tag)) return;
            button.Tag=active;
            var previous=button.Image;
            button.ForeColor=tint;
            button.Image=Symbol(button,active);
            if (previous!=null) previous.Dispose();
        }
        void Button(Forms.Button b, string text, int x, int width, Color fg, EventHandler click) {
            b.SetBounds(D(x),D(11),D(width),D(36));
            b.Text=text;
            b.BackColor=b==stop ? Color.FromArgb(55,37,41) : b==pause ? Color.FromArgb(43,45,48) : BackColor;
            b.FlatAppearance.MouseOverBackColor=Color.FromArgb(b.BackColor.R+22,b.BackColor.G+22,b.BackColor.B+22);
            b.TextImageRelation=Forms.TextImageRelation.ImageBeforeText;
            SetSymbol(b,false,fg);
            b.FlatStyle=Forms.FlatStyle.Flat;
            b.FlatAppearance.BorderSize=0;
            b.TabStop=false;
            b.Cursor=Forms.Cursors.Hand;
            b.MouseDown+=delegate(object sender, Forms.MouseEventArgs e) {
                if (e.Button==Forms.MouseButtons.Left) click(sender,e);
            };
            Round(b,D(11));
            Controls.Add(b);
        }
        void ClearImage() {
            var old=preview.Image;
            preview.Image=null;
            if (old!=null) old.Dispose();
        }
        void Toggle(bool open) {
            preview.Visible=open;
            ClientSize=new Size(D(422),D(open ? 294 : 58));
            Round(this,D(21));
            SetSymbol(eye,open,open ? mint : Color.White);
            eye.AccessibleName=open ? "收起窗口预览" : "查看窗口预览";
            tips.SetToolTip(eye,eye.AccessibleName);
            if (!open) ClearImage();
        }
        void Stop() {
            ring.Hide();
            stopped[shown.run]=1;
            ControlFor(shown.run).paused=false;
            Toggle(false);
            RefreshBar();
        }
        Bar() {
            AutoScaleMode=Forms.AutoScaleMode.None;
            DoubleBuffered=true;
            FormBorderStyle=Forms.FormBorderStyle.None;
            ShowInTaskbar=false;
            StartPosition=Forms.FormStartPosition.Manual;
            TopMost=true;
            using (var g=CreateGraphics()) scale=g.DpiX/96f;
            glow=new WindowGlow(scale);
            ripple=new ActionRipple(scale);
            menu.Font=new Font("Microsoft YaHei UI",9);
            menu.ShowImageMargin=false;
            menu.Opened+=delegate { menuArea=new RectangleBox(menu.Bounds); };
            menu.Closed+=delegate { menuArea=null; };
            LocationChanged+=delegate { PublishBounds(); };
            SizeChanged+=delegate { PublishBounds(); };
            VisibleChanged+=delegate { PublishBounds(); };
            BackColor=Color.FromArgb(22,24,28);
            Font=new Font("Microsoft YaHei UI",9);
            title.Font=new Font("Microsoft YaHei UI",9.75f,FontStyle.Bold);
            label.Font=new Font("Microsoft YaHei UI",8.625f);
            title.ForeColor=Color.White;
            title.SetBounds(D(54),D(10),D(152),D(19));
            label.ForeColor=Color.FromArgb(188,194,204);
            label.SetBounds(D(54),D(30),D(152),D(17));
            foreach (var line in new [] {title,label}) {
                line.TextAlign=ContentAlignment.MiddleLeft;
                line.AutoEllipsis=true;
                line.UseMnemonic=false;
                Controls.Add(line);
            }
            foreach (Forms.Control grip in new Forms.Control[] {this,title,label}) {
                grip.MouseDown+=delegate(object sender, Forms.MouseEventArgs e) {
                    dragging=e.Button==Forms.MouseButtons.Left;
                    dragOrigin=PointToClient(Forms.Cursor.Position);
                };
                grip.MouseMove+=delegate(object sender, Forms.MouseEventArgs e) {
                    if (!dragging || e.Button!=Forms.MouseButtons.Left) return;
                    var p=Forms.Cursor.Position;
                    var area=Forms.Screen.FromPoint(p).WorkingArea;
                    Location=new Point(Math.Max(area.Left,Math.Min(p.X-dragOrigin.X,area.Right-Width)),
                        Math.Max(area.Top,Math.Min(p.Y-dragOrigin.Y,area.Bottom-Height)));
                };
                grip.MouseUp+=delegate { dragging=false; };
            }
            preview.SetBounds(D(10),D(58),D(402),D(226));
            preview.SizeMode=Forms.PictureBoxSizeMode.Zoom;
            preview.Paint+=delegate(object sender, Forms.PaintEventArgs e) {
                if (preview.Image!=null) return;
                Forms.TextRenderer.DrawText(e.Graphics, "等待有效窗口画面", Font, preview.ClientRectangle,
                    Color.LightGray, Forms.TextFormatFlags.HorizontalCenter | Forms.TextFormatFlags.VerticalCenter);
            };
            Controls.Add(preview);
            Button(tasks,"",155,56,Color.White,delegate {
                menu.Items.Clear();
                foreach (var item in activities.Values.OrderByDescending(a => a.expiry)) {
                    if (stopped.ContainsKey(item.run)) continue;
                    string state=ControlFor(item.run).paused ? "已暂停" : item.label;
                    var entry=new Forms.ToolStripMenuItem(item.window.name+" · "+state+"   "+item.window.title.Replace("&","&&"));
                    entry.Checked=item.run==shown.run;
                    entry.Click+=delegate { selected=item.run; RefreshBar(); };
                    menu.Items.Add(entry);
                }
                menu.Show(tasks,new Point(0,tasks.Height));
            });
            tips.SetToolTip(tasks,"切换桌面任务");
            Button(eye,"",213,36,Color.White,delegate { Toggle(!preview.Visible); });
            Button(pause,"暂停",262,72,Color.White,delegate {
                var control=ControlFor(shown.run);
                control.Pause(!control.paused || control.temporary);
                shown.expiry=DateTime.UtcNow.AddSeconds(15).Ticks;
                RefreshBar();
            });
            Button(stop,"停止",340,72,coral,delegate { Stop(); });
            tips.SetToolTip(stop,"停止本轮桌面操作（连按两次 Esc）");
            Toggle(false);
            ticker.Interval=100;
            ticker.Tick+=delegate { RefreshBar(); };
            ticker.Start();
        }
        void RefreshBar() {
            var now=DateTime.UtcNow.Ticks;
            foreach (var item in activities.Values) {
                if (now<=item.expiry) continue;
                var state=ControlFor(item.run);
                if ((state.paused || state.streaming) && now-item.expiry<TimeSpan.FromMinutes(2).Ticks) continue;
                if (((ICollection<KeyValuePair<string,Activity>>)activities).Remove(new KeyValuePair<string,Activity>(item.run,item)))
                    InputWatch.Detach(item.run);
            }
            Activity next;
            if (selected==null || !activities.TryGetValue(selected,out next)) {
                selected=null;
                next=activities.Values.OrderByDescending(a => a.expiry).FirstOrDefault();
            }
            if (next==null) {
                glow.Track(null,0);
                if (Visible) { Toggle(false); Hide(); }
                return;
            }
            if (shown!=next) {
                if (shown==null || shown.run!=next.run || shown.window.hwnd!=next.window.hwnd) {
                    Toggle(false);
                    var screen=Forms.Screen.FromHandle(next.window.hwnd).WorkingArea;
                    Location=new Point(screen.Left+(screen.Width-Width)/2,screen.Top+D(12));
                }
                shown=next;
                PublishBounds();
            }
            bool ended=stopped.ContainsKey(next.run);
            if (ended && !next.ending) {
                ControlFor(next.run).streaming=false;
                next.ending=true;
                Toggle(false);
                next.expiry=DateTime.UtcNow.AddSeconds(2).Ticks;
            }
            stop.Visible=pause.Visible=eye.Visible=!ended;
            var current=ControlFor(next.run);
            current.ResumeIfIdle(Environment.TickCount);
            bool suspended=current.paused;
            bool canResume=suspended && !current.temporary;
            glow.Track(ended || suspended || !next.window.active ? null : next.window,next.palette);
            int count=activities.Count;
            tasks.Visible=!ended && count>1;
            tasks.Text=count.ToString();
            tasks.AccessibleName="切换桌面任务";
            Color tint=ended ? coral : suspended ? Color.Orange : mint;
            if (accent!=tint) { accent=tint; Invalidate(); }
            pause.Text=canResume ? "继续" : "暂停";
            SetSymbol(pause,canResume,canResume ? mint : Color.White);
            title.Text=next.window.name=="chrome" ? "Chrome" :
                next.window.name=="msedge" ? "Edge" : next.window.name;
            title.Width=label.Width=D(ended ? 342 : count>1 ? 98 : 152);
            label.Text=ended ? "桌面操作已停止" : suspended ? (ControlFor(next.run).reason ?? "已暂停") : next.label;
            if (!Visible) Show();
            if (ended || suspended) {
                if (preview.Image!=null) ClearImage();
                return;
            }
            if (!preview.Visible || capturing) return;
            capturing=true;
            int previewRevision=current.generation;
            ThreadPool.QueueUserWorkItem(delegate {
                Bitmap image=null;
                try {
                    image=latestWindow.Read(next.window,next.run,720,false);
                    if (image==null) {
                        if (current.streaming && next.window.active) latestWindow.Schedule(next.window,next.run,1024);
                        else image=Frame(next.window,720);
                    }
                } catch (Exception) {}
                BeginInvoke((Action)delegate {
                    capturing=false;
                    if (!preview.Visible || shown==null || shown.run!=next.run ||
                        shown.window.hwnd!=next.window.hwnd || shown.window.pid!=next.window.pid ||
                        stopped.ContainsKey(next.run) || current.paused || current.generation!=previewRevision) {
                        if (image!=null) image.Dispose();
                        return;
                    }
                    if (image==null) {
                        if (preview.Image!=null && unchecked((uint)(Environment.TickCount-previewAt))>500) ClearImage();
                        if (preview.Image==null) label.Text="预览不可用";
                        return;
                    }
                    ClearImage();
                    preview.Image=image;
                    previewAt=Environment.TickCount;
                    if (current.streaming) latestWindow.Schedule(next.window,next.run,1024);
                });
            });
        }
        public static void Finish(string run,bool confirm) {
            Activity activity;
            // Keep the pause latch and the user's resume button after returning
            // control to the planner. A new observation must precede any write.
            var state=ControlFor(run);
            state.streaming=false;
            state.source=null;
            state.pendingBrowser=null;
            latestWindow.Reset();
            if (state.paused || state.needsFrame) {
                InputWatch.Detach(run);
                return;
            }
            if (confirm && activities.TryGetValue(run,out activity) && !stopped.ContainsKey(run)) {
                activities[run]=new Activity {window=activity.window,run=run,label="等待确认",palette=2,
                    expiry=DateTime.UtcNow.AddSeconds(4).Ticks};
            } else if (!stopped.ContainsKey(run)) activities.TryRemove(run,out activity);
            InputWatch.Detach(run);
            RunControl control;
            controls.TryRemove(run,out control);
        }
        public static void UpdateTask(Window window, string run, string action) {
            if (!Environment.UserInteractive || run=="") return;
            bool reading=action=="read" || action=="frame" || action=="watch" || action=="screenshot";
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
                case "screenshot": action="截取窗口"; break;
                case "frame": action="观察界面"; break;
                case "navigate": action="打开网址"; break;
                case "page_scan": action="向下翻页"; break;
                case "sequence": action="执行连续操作"; break;
            }
            InputWatch.Attach(run,ControlFor(run));
            activities[run]=new Activity {window=window,run=run,label=action,palette=reading ? 1 : 0,expiry=DateTime.UtcNow.AddSeconds(30).Ticks};
            if (started) return;
            started=true;
            var ui=new Thread(new ThreadStart(delegate {
                using (var bar=new Bar()) {
                    bar.CreateControl();
                    instance=bar;
                    Forms.Application.Run();
                }
            }));
            ui.IsBackground=true;
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
        }
    }

    // Keep one listener through capture, model latency and pauses. Never record
    // key values or suppress events. Identify our batches by injection flag and tag.
    sealed class InputWatch : IDisposable {
        delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        static extern IntPtr SetWindowsHookEx(int kind, Hook callback, IntPtr module, uint thread);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
        readonly ManualResetEventSlim ready = new ManualResetEventSlim();
        readonly Thread thread;
        Forms.Control pump;
        readonly uint tag = (uint)Guid.NewGuid().GetHashCode() & 0x7ffffffe;
        static readonly object lifetime=new object();
        static InputWatch shared;
        static int writers;
        readonly ConcurrentDictionary<string,RunControl> sessions=new ConcurrentDictionary<string,RunControl>();
        public static void Attach(string run,RunControl control) {
            lock (lifetime) {
                if (shared==null) shared=new InputWatch();
                shared.sessions[run]=control;
            }
        }
        public static InputWatch Acquire() {
            lock (lifetime) {
                if (shared==null) shared=new InputWatch();
                writers++;
                return shared;
            }
        }
        public static void Detach(string run) {
            lock (lifetime) {
                if (shared==null) return;
                if (run==null) writers--;
                else {
                    RunControl removed;
                    shared.sessions.TryRemove(run,out removed);
                }
                if (writers==0 && shared.sessions.IsEmpty) {
                    shared.Dispose();
                    shared=null;
                }
            }
        }
        public volatile int inputRevision;
        Point anchor;
        bool escapeDown,draggingDock;
        string escapeTarget;
        int lastEscape;
        void Escape(bool down,int now) {
            if (!down) { escapeDown=false; return; }
            if (escapeDown) return;
            escapeDown=true;
            string run=Bar.CurrentRun;
            if (run!=null && run==escapeTarget && unchecked((uint)(now-lastEscape))<=800) {
                stopped[run]=1;
                escapeTarget=null;
                return;
            }
            escapeTarget=run;
            lastEscape=now;
        }
        void Notify(bool movement) {
            inputRevision++;
            int now=Environment.TickCount;
            foreach (var session in sessions) session.Value.HumanInput(movement,now);
        }
        void MouseInput(int message,Point point) {
            bool move=message==0x200;
            bool down=message==0x201 || message==0x204 || message==0x207 || message==0x20B;
            bool up=message==0x202 || message==0x205 || message==0x208 || message==0x20C;
            if (up) { draggingDock=false; anchor=point; return; }
            if (Bar.IsDock(point) || (draggingDock && move)) {
                if (down) draggingDock=true;
                anchor=point;
                return;
            }
            if (move && Math.Abs(point.X-anchor.X)+Math.Abs(point.Y-anchor.Y)<2) return;
            anchor=point;
            Notify(move);
        }
        volatile bool delivered;
        public InputWatch() {
            thread = new Thread(Listen) { IsBackground=true };
            thread.Start();
            ready.Wait();
            if (pump==null) {
                Dispose();
                throw new Exception("E_INTERRUPTED 无法监测用户接管，未发送输入");
            }
        }
        void Listen() {
            // MSLLHOOKSTRUCT has an extra DWORD before flags and pointer
            // alignment after time. Read only the injection flag and origin tag.
            Hook keyboard = (code,msg,data) => Observe(code,msg,data,8,16,0x10);
            Hook mouse = (code,msg,data) => Observe(code,msg,data,12,IntPtr.Size==8 ? 24 : 20,1);
            anchor=Forms.Cursor.Position;
            IntPtr module = GetModuleHandle(null);
            IntPtr keys = SetWindowsHookEx(13,keyboard,module,0);
            IntPtr pointer = SetWindowsHookEx(14,mouse,module,0);
            try {
                if (keys==IntPtr.Zero || pointer==IntPtr.Zero) return;
                using (var control = new Forms.Control()) {
                    control.CreateControl();
                    pump=control;
                    ready.Set();
                    Forms.Application.Run();
                }
            } finally {
                if (keys!=IntPtr.Zero) UnhookWindowsHookEx(keys);
                if (pointer!=IntPtr.Zero) UnhookWindowsHookEx(pointer);
                GC.KeepAlive(keyboard);
                GC.KeepAlive(mouse);
                ready.Set();
            }
        }
        IntPtr Observe(int code, IntPtr message, IntPtr data, int offset, int extraOffset, int injected) {
            if (code==0) {
                long origin = Marshal.ReadIntPtr(data,extraOffset).ToInt64();
                bool own=(Marshal.ReadInt32(data,offset) & injected)!=0 && (origin & ~1L)==tag;
                int kind=message.ToInt32();
                if (own) {
                    if (kind==0x200) anchor=new Point(Marshal.ReadInt32(data),Marshal.ReadInt32(data,4));
                    if (origin==tag+1) delivered=true;
                } else if (kind>=0x200) {
                    MouseInput(kind,new Point(Marshal.ReadInt32(data),Marshal.ReadInt32(data,4)));
                } else {
                    bool down=kind==0x100 || kind==0x104;
                    if (Marshal.ReadInt32(data)==27) Escape(down,Environment.TickCount);
                    else if (down) Notify(false);
                }
            }
            return CallNextHookEx(IntPtr.Zero,code,message,data);
        }
        public bool Send(Input[] events,int expected) {
            delivered=false;
            for (int i=0; i<events.Length; i++) {
                var marker = new UIntPtr(i==events.Length-1 ? tag+1 : tag);
                if (events[i].type==0) events[i].data.mouse.extra=marker;
                else events[i].data.key.extra=marker;
            }
            if (inputRevision!=expected) return false;
            if (SendInput((uint)events.Length,events,Marshal.SizeOf(typeof(Input)))!=events.Length)
                throw new Exception("E_INTERRUPTED 输入被拒绝或仅部分发送，请检查窗口，勿重放");
            if (!SpinWait.SpinUntil(() => delivered || inputRevision!=expected, 300))
                throw new Exception("E_INTERRUPTED 输入确认超时，请检查窗口，勿重放");
            return inputRevision==expected;
        }
        public void Dispose() {
            if (pump!=null) pump.BeginInvoke((Action)Forms.Application.ExitThread);
            thread.Join();
            ready.Dispose();
        }
    }

    class Guard : IDisposable {
        readonly Window win;
        readonly string run;
        readonly InputWatch watch;
        readonly bool background;
        readonly int revision;
        readonly int inputRevision;
        public Guard(Window target, string id, bool background) {
            this.background=background;
            win = target;
            run = id;
            revision=Volatile.Read(ref ControlFor(run).generation);
            if (background) return;
            watch=InputWatch.Acquire();
            inputRevision=watch.inputRevision;
        }
        public void Dispose() {
            if (watch!=null) InputWatch.Detach(null);
        }
        public void Check() {
            CheckRun(run);
            if (ControlFor(run).needsFrame || revision!=Volatile.Read(ref ControlFor(run).generation)) throw new Exception("E_USER_PAUSED, inspect again");
            if (background) {
                win.Check(false);
                return;
            }
            if (watch.inputRevision!=inputRevision) {
                CheckRun(run);
                if (ControlFor(run).streaming) throw new Exception("E_USER_PAUSED, inspect again");
                TakeOver(run,"你已接管");
            }
            if ((!Bar.IsDock(Forms.Cursor.Position) && (GetAsyncKeyState(1)<0 || GetAsyncKeyState(2)<0)) ||
                GetAsyncKeyState(16)<0 || GetAsyncKeyState(17)<0 || GetAsyncKeyState(18)<0 ||
                GetAsyncKeyState(91)<0 || GetAsyncKeyState(92)<0) {
                TakeOver(run,"你已接管");
            }
            CheckForeground(run,win.pid,win.hwnd);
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
            if (background) throw new Exception("background actions require UI Automation");
            if (!watch.Send(input.ToArray(),inputRevision)) Check();
        }
        static Input MouseEvent(int absX, int absY, uint flags, uint data) {
            var m = new Mouse { x=absX, y=absY, flags=flags, data=data };
            return new Input { type=0, data=new Payload { mouse=m } };
        }
        void CheckPoint(int x,int y) {
            var point=new Point(x,y);
            Bar.Avoid(point);
            Check();
            IntPtr hit = WindowFromPoint(point);
            if (hit == IntPtr.Zero)
                throw new Exception("E_REOBSERVE 目标位置不在可见窗口内，请重新观察");
            if (GetAncestor(hit,2) != win.hwnd) {
                int hitPid;
                if (GetWindowThreadProcessId(hit, out hitPid) == 0 || hitPid != win.pid)
                    throw new Exception("E_REOBSERVE 目标位置被其他窗口遮挡，请重新观察");
            }
        }
        void VerifyButton(Point point, Map step) {
            if (!step.ContainsKey("window") || Convert.ToInt64(step["window"]) != win.handle ||
                Number(step,"frame_pid",-1) != win.pid || !step.ContainsKey("frame_bounds"))
                throw new Exception("E_REOBSERVE CU_FRAME_BOUNDS 缺少按钮窗口绑定");
            if (GetAncestor(WindowFromPoint(point),2) != win.hwnd)
                throw new Exception("E_REOBSERVE CU_POINT_OWNER 落点窗口已变化");
            string expected = Str(step,"expected_button");
            var node = AutomationElement.FromPoint(new System.Windows.Point(point.X,point.Y));
            if (node != null && node.Current.ControlType == ControlType.Text)
                node = TreeWalker.ControlViewWalker.GetParent(node);
            if (node == null || !node.Current.IsEnabled || node.Current.ControlType != ControlType.Button ||
                String.IsNullOrWhiteSpace(expected) || node.Current.Name.Trim() != expected ||
                !Inside(win,node,false))
                throw new Exception("E_REOBSERVE CU_BUTTON_IDENTITY 按钮身份无法复核，未点击");
            VerifyTitle(win,step);
            CheckPoint(point.X,point.Y);
        }
        void ClickAt(int x, int y, string kind, Map step = null) {
            Bounds b = win.Rect();
            if (x < b.left || x >= b.right || y < b.top || y >= b.bottom)
                throw new Exception("E_REOBSERVE 屏幕坐标越界。用 screenshot 返回的 snapshot 和图内像素坐标重试");
            CheckPoint(x,y);
            if (step != null && step.ContainsKey("expected_button")) VerifyButton(new Point(x,y),step);
            Bar.Pulse(x, y, kind == "rightclick");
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
            Bar.Highlight(run,x,y);
        }
        // Validate every sample before sending a single down/move/up batch.
        // A pause or a failed ownership check cannot leave the button held.
        void Drag(Map step) {
            if (!step.ContainsKey("frame_bounds") || !step.ContainsKey("frame_revision") ||
                !step.ContainsKey("window") || Str(step,"via")!="cursor" ||
                !new[]{"x","y","to_x","to_y"}.All(step.ContainsKey))
                throw new Exception("E_REOBSERVE drag requires a bound foreground window");
            int x=Number(step,"x",0), y=Number(step,"y",0);
            int tx=Number(step,"to_x",0), ty=Number(step,"to_y",0);
            var b=win.Rect();
            if (x==tx && y==ty) throw new Exception("empty drag");
            int vx=GetSystemMetrics(76), vy=GetSystemMetrics(77);
            int width=Math.Max(1,GetSystemMetrics(78)-1), height=Math.Max(1,GetSystemMetrics(79)-1);
            var input=new List<Input>();
            for (int i=0;i<=24;i++) {
                var p=new Point((int)Math.Round(x+(tx-(double)x)*i/24), (int)Math.Round(y+(ty-(double)y)*i/24));
                if (p.X<b.left || p.X>=b.right || p.Y<b.top || p.Y>=b.bottom ||
                    p.X<vx || p.X>vx+width || p.Y<vy || p.Y>vy+height ||
                    GetAncestor(WindowFromPoint(p),2)!=win.hwnd)
                    throw new Exception("E_REOBSERVE CU_POINT_WINDOW 拖动路径离开目标窗口");
                int ax=(int)Math.Round((p.X-vx)*65535.0/width);
                int ay=(int)Math.Round((p.Y-vy)*65535.0/height);
                input.Add(MouseEvent(ax,ay,0x8000|0x4000|0x0001|0x2000,0));
                if (i==0) input.Add(MouseEvent(0,0,2,0));
            }
            input.Add(MouseEvent(0,0,4,0));
            if (!b.Equals(win.Rect())) throw new Exception("E_REOBSERVE 拖动窗口已移动");
            Send(input);
        }
        void MoveTo(int x, int y) {
            Bounds b = win.Rect();
            if (x < b.left || x >= b.right || y < b.top || y >= b.bottom)
                throw new Exception("coordinates outside target window");
            CheckPoint(x,y);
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
            var point=Forms.Cursor.Position;
            CheckPoint(point.X,point.Y);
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
                    throw new Exception("E_WRITE_UNCERTAIN focus changed, do not replay");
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
        // The legacy UIA WindowsButton proxy calls SetFocus and synthesizes
        // global keystrokes. Address its native button directly in unattended mode.
        bool InvokeNativeButton(AutomationElement element) {
            if (element.Current.ControlType!=ControlType.Button) return false;
            var handle=new IntPtr(element.Current.NativeWindowHandle);
            if (handle==IntPtr.Zero) return false;
            var name=new StringBuilder(256);
            GetClassName(handle,name,name.Capacity);
            var cls=name.ToString();
            if (!cls.Equals("Button",StringComparison.OrdinalIgnoreCase) &&
                !cls.StartsWith("WindowsForms10.BUTTON.",StringComparison.OrdinalIgnoreCase)) return false;
            Check();
            int pid;
            if (!IsChild(win.hwnd,handle) || GetWindowThreadProcessId(handle,out pid)==0 ||
                pid!=win.pid || !element.Current.IsEnabled) throw new Exception("stale_control");
            UIntPtr result;
            if (SendMessageTimeout(handle,0x00F5,IntPtr.Zero,IntPtr.Zero,2,1000,out result)==IntPtr.Zero)
                throw new Exception("E_INTERRUPTED 后台按钮未确认，请检查结果，勿重放");
            return true;
        }
        public static bool BringToForeground(IntPtr hwnd) {
            if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE
            if (GetForegroundWindow() == hwnd) return true;
            if (SetForegroundWindow(hwnd)) {
                for (int i = 0; i < 15; i++) {
                    if (GetForegroundWindow() == hwnd) return true;
                    Thread.Sleep(20);
                }
            }
            // Windows Foreground Lock 兜底：AttachThreadInput + BringWindowToTop + SetForegroundWindow。
            // The JSON reader is an MTA worker. AttachThreadInput requires a
            // message queue on both threads, even before the first UI capture.
            GetQueueStatus(0x04ff);
            IntPtr fg = GetForegroundWindow();
            int dummy;
            uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
            uint targetTid = GetWindowThreadProcessId(hwnd, out dummy);
            uint curTid = GetCurrentThreadId();
            bool attachedFg = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
            bool attachedTarget = targetTid != 0 && targetTid != curTid && AttachThreadInput(curTid, targetTid, true);
            try {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            } finally {
                if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
                if (attachedFg) AttachThreadInput(curTid, fgTid, false);
            }
            for (int i = 0; i < 20; i++) {
                if (GetForegroundWindow() == hwnd) return true;
                Thread.Sleep(20);
            }
            return GetForegroundWindow() == hwnd;
        }

        Point ResolvePoint(int x, int y, Map step) {
            if (step.ContainsKey("snapshot")) {
                var shot = lastShot;
                if (shot == null || shot.token != Str(step, "snapshot") || !shot.Matches(win, run))
                    throw new Exception("E_REOBSERVE 截图已过期，请重新 screenshot");
                return shot.MapPoint(x, y);
            }
            Bounds b = win.Rect();
            int w = b.right - b.left, h = b.bottom - b.top;
            // 若坐标已在窗口屏幕绝对范围内，直接使用。
            if (x >= b.left && x < b.right && y >= b.top && y < b.bottom) {
                return new Point(x, y);
            }
            // 若模型按窗口截图相对坐标传参（落在 [0..w, 0..h] 或最近一次截图像素范围内），自动换算为屏幕绝对坐标。
            var curShot = lastShot;
            if (curShot != null && curShot.Matches(win, run)
                && x >= 0 && x < curShot.width && y >= 0 && y < curShot.height) {
                return curShot.MapPoint(x, y);
            }
            if (x >= 0 && x < w && y >= 0 && y < h) {
                return new Point(b.left + x, b.top + y);
            }
            return new Point(x, y);
        }

        void SwitchTab(string query) {
            string q = (query ?? "").Trim();
            if (q.Length == 0) throw new Exception("switch_tab requires text or name");
            var root = AutomationElement.FromHandle(win.hwnd);
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
            var tabs = root.FindAll(TreeScope.Descendants, cond);
            AutomationElement matched = null;
            for (int i = 0; i < tabs.Count; i++) {
                try {
                    string name = tabs[i].Current.Name ?? "";
                    if (name.IndexOf(q, StringComparison.OrdinalIgnoreCase) >= 0) {
                        matched = tabs[i];
                        break;
                    }
                } catch (ElementNotAvailableException) {}
            }
            if (matched == null) throw new Exception("tab not found: " + q);
            Check();
            object selObj;
            if (matched.TryGetCurrentPattern(SelectionItemPattern.Pattern, out selObj)) {
                ((SelectionItemPattern)selObj).Select();
                Wait(80);
                return;
            }
            object invObj;
            if (matched.TryGetCurrentPattern(InvokePattern.Pattern, out invObj)) {
                ((InvokePattern)invObj).Invoke();
                Wait(80);
                return;
            }
            var rect = matched.Current.BoundingRectangle;
            if (!rect.IsEmpty) {
                ClickAt((int)(rect.Left + rect.Width / 2.0), (int)(rect.Top + rect.Height / 2.0), "click_at");
                Wait(80);
                return;
            }
            throw new Exception("tab cannot be activated: " + q);
        }

        public void Act(Map step) {
            Check();
            string action = Str(step,"action");
            if (background && action!="click" && action!="set_value")
                throw new Exception("background actions require a named control");
            switch(action) {
                case "type": {
                    var focused = AutomationElement.FocusedElement;
                    string content = Str(step,"text");
                    if (Str(step,"require_empty") != "True") {
                        Type(content, focused);
                        break;
                    }
                    object patternObject;
                    if (focused == null || focused.Current.IsPassword || !Inside(win,focused,false)
                        || !focused.TryGetCurrentPattern(ValuePattern.Pattern, out patternObject))
                        throw new Exception("E_FIELD_NOT_EMPTY");
                    var fieldValue = (ValuePattern)patternObject;
                    if (fieldValue.Current.IsReadOnly || fieldValue.Current.Value != "")
                        throw new Exception("E_FIELD_NOT_EMPTY");
                    Type(content, focused);
                    try {
                        if (fieldValue.Current.Value != content) throw new Exception();
                    } catch { throw new Exception("E_WRITE_UNCERTAIN"); }
                    break;
                }
                case "key": Press(Str(step,"key").ToLowerInvariant()); break;
                case "navigate": Navigate(Str(step,"text")); break;
                case "switch_tab":
                    string tabQ = Str(step,"text");
                    if (String.IsNullOrWhiteSpace(tabQ)) tabQ = Str(step,"name");
                    SwitchTab(tabQ);
                    break;
                case "click_at": case "doubleclick": case "rightclick":
                    if (!step.ContainsKey("x") || !step.ContainsKey("y")) throw new Exception("missing x/y");
                    var point = ResolvePoint(Number(step,"x",0), Number(step,"y",0), step);
                    ClickAt(point.X,point.Y,action,step);
                    break;
                case "drag": Drag(step); break;
                case "hover": case "move":
                    var hp = ResolvePoint(Number(step,"x",0), Number(step,"y",0), step);
                    MoveTo(hp.X, hp.Y);
                    break;
                case "scroll":
                    Scroll(Number(step,"dy",0), step);
                    break;
                case "fill_empty": {
                    if (!step.ContainsKey("frame_bounds") || String.IsNullOrEmpty(Str(step,"text")))
                        throw new Exception("missing field binding");
                    var field = Named(win,step,run);
                    if (field == null || field.Current.ControlType != ControlType.Edit || field.Current.IsOffscreen)
                        throw new Exception("E_REOBSERVE no visible edit");
                    var bounds = field.Current.BoundingRectangle;
                    if (!bounds.Contains(Number(step,"x",-1),Number(step,"y",-1)))
                        throw new Exception("E_REOBSERVE field moved");
                    var editPattern = (ValuePattern)field.GetCurrentPattern(ValuePattern.Pattern);
                    string desired = Str(step,"text");
                    Check();
                    if (editPattern.Current.Value == desired) break;
                    if (editPattern.Current.Value != "" || editPattern.Current.IsReadOnly)
                        throw new Exception("E_REOBSERVE nonempty or read-only field");
                    try {
                        editPattern.SetValue(desired);
                        if (editPattern.Current.Value != desired) throw new Exception();
                    } catch { throw new Exception("E_WRITE_UNCERTAIN"); }
                    break;
                }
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
                        if (background && InvokeNativeButton(el)) break;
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
    static bool HasVisibleContent(Bitmap image) {
        int w = image.Width, h = image.Height;
        if (w < 2 || h < 2) return false;
        var rect = new Rectangle(0, 0, w, h);
        var data = image.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try {
            int stride = Math.Abs(data.Stride);
            var buf = new byte[stride * h];
            Marshal.Copy(data.Scan0, buf, 0, buf.Length);
            int stepX = Math.Max(1, w / 32), stepY = Math.Max(1, h / 24);
            for (int y = 0; y < h; y += stepY) {
                int row = y * stride;
                for (int x = 0; x < w; x += stepX) {
                    int idx = row + x * 3;
                    if (idx + 2 < buf.Length) {
                        int lum = (buf[idx + 2] * 30 + buf[idx + 1] * 59 + buf[idx] * 11) / 100;
                        if (lum > 8) return true;
                    }
                }
            }
            return false;
        } finally {
            image.UnlockBits(data);
        }
    }

    static bool IsUnobstructedForeground(Window win, Bounds b) {
        if (!win.active) return false;
        int w = b.right - b.left, h = b.bottom - b.top;
        if (w < 40 || h < 40) return false;
        var probes = new Point[] {
            new Point(b.left + w / 2, b.top + h / 2),
            new Point(b.left + 16, b.top + 16),
            new Point(b.right - 16, b.top + 16),
            new Point(b.left + 16, b.bottom - 16),
            new Point(b.right - 16, b.bottom - 16)
        };
        foreach (var pt in probes) {
            IntPtr hit = WindowFromPoint(pt);
            if (hit == IntPtr.Zero) return false;
            if (GetAncestor(hit, 2) != win.hwnd) {
                int hitPid;
                if (GetWindowThreadProcessId(hit, out hitPid) == 0 || hitPid != win.pid) return false;
            }
        }
        return true;
    }

    static Bitmap ResizeFast(Bitmap src, int nw, int nh) {
        var dst = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(dst)) {
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
            g.CompositingQuality = System.Drawing.Drawing2D.CompositingQuality.HighSpeed;
            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.Half;
            g.DrawImage(src, 0, 0, nw, nh);
        }
        return dst;
    }

    // Fast path: unobstructed foreground windows use DWM desktop surface copy (~10-20ms, GPU-safe).
    // Background or partially covered windows use PrintWindow(PW_RENDERFULLCONTENT) to never leak unrelated windows.
    static Bitmap Frame(Window win, int limit) {
        win.Check(false);
        Bounds b = win.Rect();
        int w=b.right-b.left, h=b.bottom-b.top;
        if (IsIconic(win.hwnd) || w<2 || h<2 || (long)w*h>24000000)
            throw new Exception("restore or resize window before capture");
        using (var image = new Bitmap(w,h,PixelFormat.Format24bppRgb)) {
            bool captured = false;
            if (IsUnobstructedForeground(win, b)) {
                try {
                    using (var g = Graphics.FromImage(image)) {
                        g.CopyFromScreen(b.left, b.top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                    }
                    captured = HasVisibleContent(image);
                } catch (Exception) {
                    captured = false;
                }
            }
            if (!captured) {
                using (var g = Graphics.FromImage(image)) {
                    var dc = g.GetHdc();
                    try {
                        if (!PrintWindow(win.hwnd,dc,2)) throw new Exception("window capture failed");
                    } finally { g.ReleaseHdc(dc); }
                }
                win.Check(false);
                if (!HasVisibleContent(image)) {
                    throw new Exception("blank or protected window, use read");
                }
            } else {
                win.Check(false);
            }
            double scale = Math.Min(1.0,(double)limit/Math.Max(w,h));
            int nw = Math.Max(1,(int)(w*scale)), nh = Math.Max(1,(int)(h*scale));
            if (nw == w && nh == h) return (Bitmap)image.Clone();
            return ResizeFast(image, nw, nh);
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

    // One latest-only surface shared by the active preview and the driver.
    // Never reuse pixels across a write, pause, owner, geometry or run change.
    sealed class RecentFrame {
        readonly object sync = new object();
        Bitmap pixels;
        string owner;
        int process, revision, epoch, captured, edge;
        IntPtr handle;
        Bounds bounds;
        bool busy;
        public void Reset() {
            lock (sync) {
                epoch++;
                if (pixels!=null) pixels.Dispose();
                pixels=null;
            }
        }
        public Bitmap Read(Window win, string run, int size, bool consume) {
            lock(sync) {
                if (pixels==null || owner!=run || process!=win.pid || handle!=win.hwnd ||
                    (consume ? edge!=size : edge<size) || !win.active || unchecked((uint)(Environment.TickCount-captured))>160)
                    return null;
                RunControl state;
                if (!controls.TryGetValue(run,out state) || state.paused || state.needsFrame ||
                    state.generation!=revision || !bounds.Equals(win.Rect())) return null;
                win.Check(true);
                var image=(Bitmap)pixels.Clone();
                if (consume) Reset();
                return image;
            }
        }
        public void Schedule(Window win, string run, int size) {
            RunControl state;
            if (!controls.TryGetValue(run,out state) || !state.streaming || state.paused ||
                state.needsFrame || !win.active || stopped.ContainsKey(run)) return;
            int token, generation=state.generation;
            lock(sync) {
                if (busy) return;
                busy=true;
                token=epoch;
            }
            ThreadPool.QueueUserWorkItem(delegate {
                Bitmap next=null;
                try {
                    var rect=win.Rect();
                    int start=Environment.TickCount;
                    next=Frame(win,size);
                    win.Check(true);
                    if (!rect.Equals(win.Rect())) return;
                    lock(sync) {
                        if (token!=epoch || !state.streaming || state.paused || state.needsFrame ||
                            generation!=state.generation || stopped.ContainsKey(run)) return;
                        if (pixels!=null) pixels.Dispose();
                        pixels=next; next=null;
                        handle=win.hwnd; process=win.pid; bounds=rect;
                        captured=start; edge=size; revision=generation; owner=run;
                    }
                } catch (Exception) {
                    // Opportunistic only. The request path reports capture errors.
                } finally {
                    if (next!=null) next.Dispose();
                    lock(sync) busy=false;
                }
            });
        }
    }
    static readonly RecentFrame latestWindow = new RecentFrame();

    static byte[] lastFrameSample;
    static string lastFrameRun;
    static int lastFramePid, lastFrameRevision;
    static Bounds lastFrameBounds;
    static IntPtr lastFrameHwnd;

    static byte[] SampleBitmap(Bitmap image) {
        const int cols = 32, rows = 24;
        var sample = new byte[cols * rows];
        int w = Math.Max(1, image.Width), h = Math.Max(1, image.Height);
        var rect = new Rectangle(0, 0, w, h);
        var data = image.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try {
            int stride = Math.Abs(data.Stride);
            var buf = new byte[stride * h];
            Marshal.Copy(data.Scan0, buf, 0, buf.Length);
            for (int y = 0; y < rows; y++) {
                int py = Math.Min(h - 1, y * h / rows);
                int rowOffset = py * stride;
                for (int x = 0; x < cols; x++) {
                    int px = Math.Min(w - 1, x * w / cols);
                    int idx = rowOffset + px * 3;
                    if (idx + 2 < buf.Length) {
                        sample[y * cols + x] = (byte)((buf[idx + 2] * 30 + buf[idx + 1] * 59 + buf[idx] * 11) / 100);
                    }
                }
            }
        } finally {
            image.UnlockBits(data);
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

    // UIA crosses a process boundary. A hung provider must not stall the
    // image path or create an unbounded queue of workers. Only the starting
    // frame can consume this task's result, even when it completes late.
    static int summaryInFlight;
    static System.Threading.Tasks.Task<string> StartSummary(Window win, Bounds b, Stopwatch budget, int limit) {
        if (Interlocked.CompareExchange(ref summaryInFlight,1,0)!=0) return null;
        return System.Threading.Tasks.Task.Run<string>(() => {
            try {
                if (budget.ElapsedMilliseconds>=limit) return "";
                win.Check(false);
                return CompactGroundedUI(win,b,budget,limit);
            } catch (Exception) {
                return "";
            } finally {
                Interlocked.Exchange(ref summaryInFlight,0);
            }
        });
    }

    static string CompactGroundedUI(Window win, Bounds b, Stopwatch sw, int limit) {
        double lw = Math.Max(1.0, b.right - b.left), lh = Math.Max(1.0, b.bottom - b.top);
        var lines = new List<string>();
        var todo = new Queue<AutomationElement>();
        todo.Enqueue(AutomationElement.FromHandle(win.hwnd));
        var walker = TreeWalker.ControlViewWalker;
        int chars = 0, visited = 0;
        while (todo.Count > 0 && lines.Count < 55 && chars < 2200 && visited < 400 && sw.ElapsedMilliseconds < limit) {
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
                for (var c = walker.GetFirstChild(node); c != null && todo.Count < 500 && sw.ElapsedMilliseconds < limit; c = walker.GetNextSibling(c)) {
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
        var initialBounds=win.Rect();
        int initialRevision=Volatile.Read(ref ControlFor(run).generation);
        byte[] baseline = (lastFrameHwnd==win.hwnd && lastFrameRun==run && lastFramePid==win.pid &&
            lastFrameRevision==initialRevision && initialBounds.Equals(lastFrameBounds)) ? lastFrameSample : null;
        Bitmap latest = null;
        byte[] latestSample = null;
        bool changed = false;

        try {
            if (waitChange && baseline != null) {
                while (sw.ElapsedMilliseconds < timeoutMs) {
                    CheckRun(run);
                    var cand = latestWindow.Read(win,run,maxEdge,true) ?? Frame(win,maxEdge);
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
                latest = latestWindow.Read(win,run,maxEdge,true) ?? Frame(win,maxEdge);
                latestSample = SampleBitmap(latest);
            }
            if (Str(req, "probe").Equals("True", StringComparison.OrdinalIgnoreCase)) {
                win.Check(true);
                CheckRun(run);
                return new { scene_changed = !win.Rect().Equals(initialBounds) ||
                    initialRevision != Volatile.Read(ref ControlFor(run).generation) ||
                    SampleChanged(baseline, latestSample) };
            }
            Bounds b = initialBounds;
            var document=EditorSource.Inspect(win,run,Str(req,"bind_read_source")=="True");
            var budget=Stopwatch.StartNew();
            int limit=Str(req,"navigation")=="True" && (win.name=="chrome" || win.name=="msedge") ? 350 : 100;
            var summary = Str(req, "include_ui").Equals("True", StringComparison.OrdinalIgnoreCase)
                ? StartSummary(win,b,budget,limit) : null;
            byte[] jpegBytes = EncodeJpeg(latest, 72L);
            int remaining=(int)Math.Max(0L,limit-budget.ElapsedMilliseconds);
            string uiSummary = summary!=null && summary.Wait(remaining) ? summary.Result : "";
            win.Check(false);
            if (!win.Rect().Equals(b)) throw new Exception("E_REOBSERVE 窗口尺寸或位置已变化");
            lastFrameHwnd=win.hwnd; lastFrameRun=run; lastFramePid=win.pid;
            lastFrameBounds=b; lastFrameSample=latestSample; lastFrameRevision=initialRevision;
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
                document_structure = document,
                source_binding = ControlFor(run).source==null ? "" : ControlFor(run).source.token,
                source_file_bound = false,
                supports_probe = true,
                frame_revision = Volatile.Read(ref ControlFor(run).generation),
                capture = waitChange ? (changed ? "win_change" : "win_timeout") : "win_direct",
                changed,
                waited_ms = (int)sw.ElapsedMilliseconds,
                ui_summary = uiSummary
            };
        } finally {
            if (latest != null) latest.Dispose();
        }
    }

    [DllImport("shlwapi.dll", CharSet=CharSet.Unicode)]
    static extern int AssocQueryString(uint flags, uint kind, string association,
        string verb, StringBuilder value, ref uint length);

    static string UrlHandler(string scheme) {
        // ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE. Resolve the user's choice,
        // including non-Chromium handlers, without guessing from the active app.
        uint length = 32768;
        var path = new StringBuilder((int)length);
        if (AssocQueryString(0x1000, 2, scheme, "open", path, ref length) != 0) return "";
        return Path.GetFileNameWithoutExtension(path.ToString()).ToLowerInvariant();
    }

    static Window HandlerWindow(List<Window> candidates, HashSet<IntPtr> previous) {
        var front = candidates.FirstOrDefault(w => w.active);
        if (front != null) return front;
        var created = candidates.Where(w => !previous.Contains(w.hwnd)).ToList();
        if (created.Count == 1) return created[0];
        return candidates.Count == 1 ? candidates[0] : null;
    }

    static object OpenUrl(string raw, string run) {
        Uri uri;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out uri) || raw.Any(Char.IsControl)
            || uri.UserInfo.Length != 0 || uri.Host.Length == 0)
            throw new Exception("invalid HTTP(S) URL");
        string handler = UrlHandler(uri.Scheme);
        if (String.IsNullOrEmpty(handler) || handler=="openwith") throw new Exception("E_OPEN_UNCONFIRMED 未识别系统默认浏览器，未打开网址。");
        var previous = new HashSet<IntPtr>(Windows(handler).Select(w => w.hwnd));
        CheckRun(run);
        var watch=InputWatch.Acquire();
        int revision=watch.inputRevision;
        try {
            using (Process launched = Process.Start(new ProcessStartInfo(raw) { UseShellExecute = true })) { }
            var elapsed = Stopwatch.StartNew();
            bool attempted = false;
            IntPtr candidate=IntPtr.Zero;
            long since=0;
            while (elapsed.ElapsedMilliseconds < 5000) {
                CheckRun(run);
                if (revision!=watch.inputRevision) TakeOver(run,"打开网址时用户已接管");
                var target = HandlerWindow(Windows(handler), previous);
                if (target==null || !target.active || IsIconic(target.hwnd)) candidate=IntPtr.Zero;
                if (target != null) {
                    if (!target.active && !attempted && elapsed.ElapsedMilliseconds >= 500) {
                        target.Check(false);
                        CheckRun(run);
                        if (revision!=watch.inputRevision) TakeOver(run,"切换浏览器时用户已接管");
                        attempted = true;
                        Guard.BringToForeground(target.hwnd);
                    }
                    if (target.active && !IsIconic(target.hwnd)) {
                        if (candidate!=target.hwnd) {
                            candidate=target.hwnd;
                            since=elapsed.ElapsedMilliseconds;
                        }
                        if (elapsed.ElapsedMilliseconds-since < 300) {
                            Thread.Sleep(50);
                            continue;
                        }
                        CheckRun(run);
                        target.Check(true);
                        ControlFor(run).pendingBrowser=target;
                        return new { opened=raw, target_frontmost=true, front_app=target.name,
                            front_pid=target.pid, front_window=target.handle };
                    }
                }
                Thread.Sleep(50);
            }
        } finally { InputWatch.Detach(null); }
        CheckRun(run);
        throw new Exception("E_OPEN_UNCONFIRMED 已请求打开网址，未确认默认浏览器置前。已停止重复打开。");
    }

    static object OpenApp(Map req, string run) {
        CheckRun(run);
        string raw = Str(req, "app");
        if (String.IsNullOrWhiteSpace(raw)) raw = Str(req, "text");
        raw = raw.Trim();
        if (String.IsNullOrWhiteSpace(raw)) throw new Exception("open requires an app name or URL");
        if (raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) return OpenUrl(raw,run);
        if (raw.Equals("google chrome", StringComparison.OrdinalIgnoreCase)) raw = "chrome";
        if (raw.Equals("microsoft edge", StringComparison.OrdinalIgnoreCase) ||
            raw.Equals("edge", StringComparison.OrdinalIgnoreCase)) raw = "msedge";
        var psi = new ProcessStartInfo(raw) { UseShellExecute = true };
        IntPtr before = GetForegroundWindow();
        Process.Start(psi);
        for (int i = 0; i < 20; i++) {
            CheckRun(run);
            if (GetForegroundWindow() != before) break;
            Thread.Sleep(40);
        }
        return new { opened = raw };
    }

    static object CapturePrimaryScreen(Map req, string run) {
        CheckRun(run);
        int maxEdge = Math.Max(320, Math.Min(1920, Number(req, "max_edge", 1024)));
        var bounds = Forms.Screen.PrimaryScreen.Bounds;
        using (var full = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(full)) {
                Bar.CaptureDesktop(delegate { g.CopyFromScreen(bounds.Left,bounds.Top,0,0,bounds.Size); });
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

    // Resolve an explicitly named existing browser tab across windows. Never
    // use page-provided tab widgets, substring matches or the largest HWND.
    // Only browser chrome is eligible. Page-owned ARIA tabs are not browser tabs.
    static IEnumerable<KeyValuePair<Window,AutomationElement>> BrowserTabs(List<Window> windows, string run) {
        var clock=System.Diagnostics.Stopwatch.StartNew();
        var cond=new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.TabItem);
        foreach (var w in windows) {
            CheckRun(run);
            if (w.name!="chrome" && w.name!="msedge") throw new Exception("E_TARGET_MISMATCH");
            var root=AutomationElement.FromHandle(w.hwnd);
            var items=root.FindAll(TreeScope.Descendants,cond);
            if (clock.ElapsedMilliseconds>3500) throw new Exception("E_TAB_SCAN 标签页查询超时");
            foreach (AutomationElement item in items) {
                CheckRun(run);
                var node=item;
                for (int depth=0; depth<64 && node!=null; depth++) {
                    if (clock.ElapsedMilliseconds>3500) throw new Exception("E_TAB_SCAN 标签页查询超时");
                    if (node.Current.ControlType==ControlType.Document) break;
                    if (Automation.Compare(node,root)) {
                        yield return new KeyValuePair<Window,AutomationElement>(w,item);
                        break;
                    }
                    node=TreeWalker.RawViewWalker.GetParent(node);
                }
            }
        }
    }

    static Window FindBrowserTab(List<Window> windows, string title, string run, out AutomationElement tab) {
        tab=null;
        Window owner=null;
        if (String.IsNullOrWhiteSpace(title)) throw new Exception("E_TARGET_MISMATCH");
        foreach (var pair in BrowserTabs(windows,run)) {
            if (!String.Equals(pair.Value.Current.Name,title,StringComparison.OrdinalIgnoreCase)) continue;
            if (owner!=null) throw new Exception("E_AMBIGUOUS_WINDOW 多个同名标签页");
            owner=pair.Key;
            tab=pair.Value;
        }
        if (owner==null) throw new Exception("E_TAB_NOT_FOUND 指定的浏览器标签页不存在或不可读取");
        return owner;
    }

    static void VerifyTitle(Window win, Map req) {
        if (!req.ContainsKey("expected_page") && !req.ContainsKey("expected_window_title")) return;
        var text = new StringBuilder(1024);
        int size = GetWindowText(win.hwnd,text,text.Capacity);
        string title = text.ToString(), page = Str(req,"expected_page");
        string display = win.name=="chrome" ? "Google Chrome" : win.name=="msedge" ? "Microsoft Edge" : win.name;
        if (size <= 0 || size == text.Capacity-1 ||
            (req.ContainsKey("expected_window_title") && title != Str(req,"expected_window_title")) ||
            (req.ContainsKey("expected_page") && (String.IsNullOrWhiteSpace(page) ||
                (title != page && title != page+" - "+display))))
            throw new Exception("E_TARGET_MISMATCH 页面标题已变化");
    }

    // Process-local acceptance scope. Requests cannot enable, widen or clear it.
    static readonly string testWindow=Environment.GetEnvironmentVariable("LAJI_CU_TEST_WINDOW");
    static void BindTestWindow(string op, Map req) {
        if (testWindow==null) return;
        var parts=testWindow.Split(new char[]{':'},3);
        int pid;
        long handle;
        const string mismatch="E_TARGET_MISMATCH 隔离验收窗口不匹配";
        if (parts.Length!=3 || !Int32.TryParse(parts[0],out pid) || pid<=0 ||
            !Int64.TryParse(parts[1],out handle) || handle<=0 || String.IsNullOrWhiteSpace(parts[2]))
            throw new Exception(mismatch);
        string app=Str(req,"app").ToLowerInvariant();
        if ((req.ContainsKey("app") && app!="chrome" && app!="google chrome" && app!=pid.ToString()) ||
            new[]{"pid","frame_pid"}.Any(k=>req.ContainsKey(k) && Str(req,k)!=pid.ToString()) ||
            new[]{"window","frame_window"}.Any(k=>req.ContainsKey(k) && Str(req,k)!=handle.ToString()) ||
            (req.ContainsKey("expected_window_title") && Str(req,"expected_window_title")!=parts[2]) ||
            req.ContainsKey("source_binding") || req.ContainsKey("restore_window") ||
            Str(req,"launch")=="True" || Str(req,"force")=="True") throw new Exception(mismatch);
        bool click=op=="write" && Str(req,"action")=="click_at" && Str(req,"via")=="cursor"
            && req.ContainsKey("window") && req.ContainsKey("frame_pid") && req.ContainsKey("frame_bounds")
            && req.ContainsKey("frame_revision") && req["frame_revision"] is int && Number(req,"frame_revision",-1)>=0
            && !String.IsNullOrWhiteSpace(Str(req,"expected_button")) && Str(req,"expected_window_title")==parts[2];
        if (!click && !(op=="write" && Str(req,"action")=="focus") &&
            op!="frame" && op!="read" && op!="get_app") throw new Exception(mismatch);
        var live=Windows("chrome").SingleOrDefault(w=>w.pid==pid && w.handle==handle);
        if (live==null || live.title!=parts[2] || (click && !live.active)) throw new Exception(mismatch);
        req["window"]=handle;
        req["app"]=pid.ToString();
        req["expected_window_title"]=parts[2];
    }

    static object Dispatch(Map req) {
        string op=Str(req,"op"), run=Str(req,"run_id"), app=Str(req,"app");
        if (op=="status") {
            var state=ControlFor(run);
            state.ResumeIfIdle(Environment.TickCount);
            return new {platform="windows", restricted=testWindow!=null, stopped=stopped.ContainsKey(run), suspended=state.paused, temporary=state.temporary};
        }
        if (op=="finish") {
            Bar.Finish(run,Str(req,"confirm")=="True");
            return new {finished=true};
        }
        CheckRun(run);
        BindTestWindow(op,req);
        app=Str(req,"app");
        var source=ControlFor(run).source;
        if (source!=null) source.Validate(Str(req,"source_binding"));
        else if (req.ContainsKey("source_binding")) throw new Exception("E_SOURCE_CHANGED 来源绑定已失效");
        if (req.ContainsKey("frame_revision") &&
            Number(req,"frame_revision",-1)!=Volatile.Read(ref ControlFor(run).generation))
            throw new Exception("E_REOBSERVE 控制状态已改变");
        if (ControlFor(run).needsFrame && (op=="open" || op=="write" || op=="sequence"))
            throw new Exception("E_REOBSERVE 请先重新观察目标窗口");
        if (op=="open" || op=="launch" || op=="write" || op=="sequence") {
            latestWindow.Reset();
            ControlFor(run).pendingBrowser=null;
        }
        if (op=="open" || op=="launch") return OpenApp(req, run);
        if (op=="list_apps") {
            var apps=Windows("").GroupBy(w => w.pid).Select(group => new {
                name=group.First().name, bundle=group.First().name+".exe",
                pid=group.Key, active=group.Any(w => w.active)
            }).ToArray();
            return new {apps};
        }
        List<Window> found;
        int transitionPid=ControlFor(run).transitionPid;
        var pending=ControlFor(run).pendingBrowser;
        if (pending!=null && op=="frame") {
            // Never replace the browser we just activated with the largest
            // background window or a full-desktop fallback on the first frame.
            found=Windows(app).Where(w=>w.pid==pending.pid && w.hwnd==pending.hwnd && w.active).ToList();
            if (found.Count!=1) throw new Exception("E_REOBSERVE 目标浏览器窗口已离开前台");
            if (pending.selectedTitle!=null) req["expected_window_title"]=pending.selectedTitle;
        } else if (transitionPid>0 && (op=="frame" || op=="read" || op=="screenshot")) {
            // Never substitute another instance of the same executable or
            // silently fall back to a full desktop image during recovery.
            found=Windows(String.IsNullOrWhiteSpace(app) ? transitionPid.ToString() : app);
            found.RemoveAll(w => w.pid!=transitionPid || !w.active);
            if (found.Count==0) throw new Exception("E_REOBSERVE 目标进程的前台窗口尚未就绪");
        } else if (String.IsNullOrWhiteSpace(app)) {
            if ((op == "frame" || op == "write") && Str(req,"via")!="uia") {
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
            if (req.ContainsKey("frame_bounds"))
                CheckForeground(run,Number(req,"frame_pid",-1),IntPtr.Zero);
            throw new Exception("no matching visible window");
        }
        Window win;
        if (op=="discover_tabs") {
            if (testWindow!=null || String.IsNullOrWhiteSpace(app)) throw new Exception("E_TARGET_MISMATCH");
            var titles=BrowserTabs(found,run).Select(pair=>pair.Value.Current.Name)
                .Where(t=>!String.IsNullOrWhiteSpace(t) && t.Length<=512).Take(129).ToArray();
            CheckRun(run);
            if (titles.Length>128) throw new Exception("E_TAB_SCAN 标签数量超过限制");
            return new {titles};
        }
        if (op=="get_app") {
            win = found[0];
            if (found.Any(w => w.pid!=win.pid)) throw new Exception("multiple processes, specify PID from list_apps");
            return new {win.name, win.pid, frontmost=found.Any(w=>w.active),
                window_count=found.Count, windows=found.Select(w=>w.Info()).ToArray()};
        }
        AutomationElement existingTab=null;
        if (op=="write" && Str(req,"action")=="focus" && req.ContainsKey("existing_tab")) {
            if (testWindow!=null) throw new Exception("E_TARGET_MISMATCH 隔离验收禁止切换标签页");
            win=FindBrowserTab(found,Str(req,"existing_tab"),run,out existingTab);
        } else if (found.Count != 1) {
            if (op=="write" && lastShot!=null && lastShot.token==Str(req,"snapshot") && lastShot.run==run) {
                win=found.SingleOrDefault(w=>w.hwnd==lastShot.target.hwnd && w.pid==lastShot.target.pid);
                if (win==null) throw new Exception("E_REOBSERVE 截图窗口已关闭");
            } else if (Str(req,"via")!="uia" && (op == "frame" || (op=="write" && Str(req,"action")=="focus"))) {
                // 流式执行时优先取前台窗口，其次按面积最大主窗口消歧。
                win = found.FirstOrDefault(w => w.active) ?? found.OrderByDescending(w => {
                    try { var r = w.Rect(); return (long)(r.right - r.left) * (r.bottom - r.top); }
                    catch { return 0L; }
                }).First();
            } else if (op=="screenshot" && found.Any(w=>w.active)) {
                win=found.First(w=>w.active);
            } else {
                throw new Exception("multiple windows, specify window handle from get_app");
            }
        } else {
            win = found[0];
        }
        win.Check(false);
        CheckRun(run);
        VerifyTitle(win,req);
        if (req.ContainsKey("frame_bounds")) {
            var expected=(object[])req["frame_bounds"];
            var rect=win.Rect();
            if (win.pid!=Number(req,"frame_pid",-1) || rect.left!=Convert.ToInt32(expected[0]) ||
                rect.top!=Convert.ToInt32(expected[1]) || rect.right-rect.left!=Convert.ToInt32(expected[2]) ||
                rect.bottom-rect.top!=Convert.ToInt32(expected[3]))
                throw new Exception("E_REOBSERVE 窗口位置或大小已变化，请重新观察");
            CheckForeground(run,win.pid,win.hwnd);
        }
        string label = op=="write" ? Str(req,"action") : op;
        bool background=Str(req,"via")=="uia";
        if (background && (op!="write" || (label!="click" && label!="set_value")))
            throw new Exception("via=uia supports click and set_value only");
        Bar.UpdateTask(win,run,background ? (label=="click" ? "后台点击" : "后台填写") : label);

        if (op=="frame") ControlFor(run).streaming=true;
        if (op=="frame" || op=="read") {
            int revision=Volatile.Read(ref ControlFor(run).generation);
            bool tracking=op=="frame" && win.active;
            object observation;
            try {
                observation=op=="frame" ? CaptureFrame(win,req,run) : Read(win,req);
                VerifyTitle(win,req);
            } finally {
                if (tracking) CheckForeground(run,win.pid,win.hwnd);
            }
            CheckRun(run);
            ControlFor(run).Observed(revision);
            if (op=="frame") ControlFor(run).pendingBrowser=null;
            return observation;
        }
        string path=Str(req,"output_path");
        CheckRun(run);
        if (op=="watch") return Watch(win,req["id"],run);
        if (op=="screenshot") {
            if (path=="") throw new Exception("screenshot requires a vision model");
            lastShot=null;
            var shot=new Shot {run=run,target=win,bounds=win.Rect(),revision=Volatile.Read(ref ControlFor(run).generation)};
            using (var image=Frame(win,1920)) {
                CheckRun(run);
                if (!shot.Matches(win,run)) throw new Exception("E_REOBSERVE 窗口已变化");
                shot.width=image.Width;
                shot.height=image.Height;
                long bytes=Save(image,path);
                lastShot=shot;
                ControlFor(run).Observed(shot.revision);
                return new {path,bytes,hint="window="+win.handle+" snapshot="+shot.token+" image="+shot.width+"x"+shot.height+
                    " 点击请原样传 window、snapshot 和图内像素 x/y（左上角 0,0），无需加窗口偏移。"};
            }
        }
        if (op!="write" && op!="sequence") throw new Exception("unsupported operation");
        string action=op=="sequence" ? op : Str(req,"action");
        int completed=0;
        try {
            // Check the source frame above before switching away from it.
            bool switchBrowser=action=="switch_tab" && (win.name=="chrome" || win.name=="msedge");
            if (switchBrowser) {
                if (testWindow!=null) throw new Exception("E_TARGET_MISMATCH");
                var origin=win;
                win=FindBrowserTab(Windows(String.IsNullOrWhiteSpace(app) ? origin.name : app),
                    Str(req,"text").Length==0 ? Str(req,"name") : Str(req,"text"),run,out existingTab);
                origin.Check(true);
                if (req.ContainsKey("frame_revision") &&
                    Number(req,"frame_revision",-1)!=Volatile.Read(ref ControlFor(run).generation))
                    throw new Exception("E_REOBSERVE 控制状态已改变");
                win.Check(false);
            }
            if (action=="focus" || switchBrowser) {
                CheckRun(run);
                if (!Guard.BringToForeground(win.hwnd))
                    throw new Exception("E_INTERRUPTED Windows 未允许切换前台，请先激活目标窗口");
                win.Check(true);
                if (existingTab!=null) {
                    string title=Str(req,switchBrowser ? "text" : "existing_tab");
                    if (switchBrowser && title.Length==0) title=Str(req,"name");
                    object pattern;
                    CheckRun(run);
                    if (!Inside(win,existingTab,false) || !String.Equals(existingTab.Current.Name,title,StringComparison.OrdinalIgnoreCase) ||
                        !existingTab.TryGetCurrentPattern(SelectionItemPattern.Pattern,out pattern))
                        throw new Exception("E_TARGET_MISMATCH 标签页身份已变化");
                    var selection=(SelectionItemPattern)pattern;
                    if (!selection.Current.IsSelected) selection.Select();
                    for (int i=0; i<24; i++) {
                        CheckRun(run);
                        win.Check(true);
                        var live=new StringBuilder(1024);
                        GetWindowText(win.hwnd,live,live.Capacity);
                        if (selection.Current.IsSelected && live.ToString().StartsWith(title+" - ",StringComparison.OrdinalIgnoreCase)) {
                            win.title=live.ToString();
                            win.selectedTitle=win.title;
                            break;
                        }
                        if (i==23) throw new Exception("E_TARGET_MISMATCH 标签页切换未确认");
                        Thread.Sleep(50);
                    }
                    ControlFor(run).pendingBrowser=win;
                }
                VerifyTitle(win,req);
            } else {
                if (!background && !win.active) {
                    if (req.ContainsKey("frame_bounds")) CheckForeground(run,win.pid,win.hwnd);
                    else if (!Guard.BringToForeground(win.hwnd))
                        throw new Exception("E_INTERRUPTED 目标窗口未在前台且无法激活，已禁止输入");
                }
                win.Check(!background);
                using (var guard=new Guard(win,run,background)) {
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
                        // Give a dialog close/open event a chance to reach the
                        // window manager before accepting another streamed line.
                        if (req.ContainsKey("frame_bounds") &&
                            (action=="click_at" || action=="doubleclick" || action=="rightclick" ||
                             (action=="key" && Str(req,"key")=="escape"))) guard.Wait(35);
                    }
                }
            }
        } catch (Exception e) {
            throw new Exception(e.Message+" (completed steps: "+completed+", inspect before retrying)");
        } finally {
            latestWindow.Reset();
            lastShot=null;
            snapshot=null;
            rows=null;
        }
        if (req.ContainsKey("frame_bounds")) latestWindow.Schedule(win,run,1024);
        var result=new Map { {"action",action}, {"target",win.name}, {"via",background ? "Windows UI Automation (background)" : "Windows UI Automation / Win32"} };
        if (action=="fill_empty" || (action=="type" && Str(req,"require_empty")=="True")) result["verified"]=true;
        if (action=="navigate") result["note"]="Address verified, Enter sent. Check page readiness.";
        if (action=="sequence") result["note"]="Completed steps: "+completed;
        if (Str(req,"observe")=="True") {
            try {
                win.Check(!background);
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
