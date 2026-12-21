// Compiled with windows.cs. Only the thin edge strips are allocated and redrawn.
public static partial class LajiDesktop {
    sealed class WindowGlow {
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out Bounds rect, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmFlush();
        [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint mode);
        [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dst, ref Point pos,
            ref Size size, IntPtr src, ref Point origin, uint key, ref Blend blend, uint flags);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr item);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr item);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, int[] header, uint usage,
            out IntPtr pixels, IntPtr section, uint offset);
        [StructLayout(LayoutKind.Sequential)]
        struct Blend { public byte op, flags, opacity, alpha; }

        // Equal spacing along the perimeter keeps the light moving at a constant
        // speed even on very wide windows. Store premultiplied BGRA for Win32.
        static readonly int[][] palettes = {
            new [] {0x72FAD0,0x35C9FF,0x628AFF,0x44EADA,0xA4FFE0,0x36BAFF},
            new [] {0xA89AFF,0x799EFF,0xD399FF,0x9284FF,0x79C6FF,0xC791FF},
            new [] {0xFFC260,0xFF9851,0xFFE0A3,0xFFB65A,0xFF925E,0xFFE399}
        };
        const int steps=1024;
        static int[] Colors(int[] stops) {
            var colors=new int[steps*33];
            for (int i=0;i<steps;i++) {
                double t=(double)i*stops.Length/steps;
                int j=(int)t;
                double weight=(1-Math.Cos((t-j)*Math.PI))/2;
                int a=stops[j], b=stops[(j+1)%stops.Length];
                for (int level=1;level<=32;level++) {
                    int alpha=(level*255+16)/32;
                    int pixel=alpha<<24;
                    for (int shift=0;shift<=16;shift+=8) {
                        double value=((a>>shift)&255)*(1-weight)+((b>>shift)&255)*weight;
                        pixel|=(int)Math.Round(value*alpha/255)<<shift;
                    }
                    colors[level*steps+i]=pixel;
                }
            }
            return colors;
        }
        static readonly int[][] tables=palettes.Select(Colors).ToArray();

        sealed class Edge : Forms.Form {
            IntPtr dc, bitmap, original, pixels;
            int[] map, buffer;
            public Point offset;
            Size extent;
            protected override bool ShowWithoutActivation { get { return true; } }
            protected override Forms.CreateParams CreateParams {
                get {
                    var cp=base.CreateParams;
                    // LAYERED | TRANSPARENT | NOACTIVATE | TOOLWINDOW
                    cp.ExStyle|=0x80000 | 0x20 | 0x08000000 | 0x80;
                    return cp;
                }
            }
            public Edge() {
                FormBorderStyle=Forms.FormBorderStyle.None;
                ShowInTaskbar=false;
                TopMost=true;
                StartPosition=Forms.FormStartPosition.Manual;
                AutoScaleMode=Forms.AutoScaleMode.None;
            }
            protected override void OnHandleCreated(EventArgs e) {
                base.OnHandleCreated(e);
                SetWindowDisplayAffinity(Handle,0x11); // WDA_EXCLUDEFROMCAPTURE
            }
            void Release() {
                if (dc!=IntPtr.Zero) {
                    if (original!=IntPtr.Zero) SelectObject(dc,original);
                    if (bitmap!=IntPtr.Zero) DeleteObject(bitmap);
                    DeleteDC(dc);
                }
                dc=bitmap=original=pixels=IntPtr.Zero;
            }
            protected override void Dispose(bool disposing) {
                Release();
                base.Dispose(disposing);
            }
            public void LayoutEdge(Rectangle strip, Size window, double scale, double radius) {
                Release();
                offset=strip.Location;
                extent=strip.Size;
                int w=window.Width,h=window.Height;
                int[] header={40,extent.Width,-extent.Height,0x200001,0,0,0,0,0,0};
                dc=CreateCompatibleDC(IntPtr.Zero);
                if (dc==IntPtr.Zero) return;
                bitmap=CreateDIBSection(dc,header,0,out pixels,IntPtr.Zero,0);
                if (bitmap==IntPtr.Zero) return;
                original=SelectObject(dc,bitmap);
                map=new int[strip.Width*strip.Height];
                buffer=new int[map.Length];
                int i=0;
                for (int y=strip.Top;y<strip.Bottom;y++) {
                    for (int x=strip.Left;x<strip.Right;x++) {
                        double dx=Math.Min(x,w-1-x)+0.5, dy=Math.Min(y,h-1-y)+0.5;
                        double distance=Math.Min(dx,dy);
                        if (dx<radius && dy<radius)
                            distance=radius-Math.Sqrt((radius-dx)*(radius-dx)+(radius-dy)*(radius-dy));
                        double depth=distance/scale;
                        double opacity=depth<2 ? 1 : 0.47*Math.Exp(-(depth-2)/4.5);
                        opacity*=Math.Max(0,Math.Min(1,distance+0.5));
                        int length=dy<=dx ? (y<h/2 ? x : 2*w+h-x) : (x<w/2 ? 2*(w+h)-y : w+y);
                        int phase=length*steps/(2*(w+h))%steps;
                        map[i++]=(int)Math.Round(opacity*32)*steps+phase;
                    }
                }
            }
            public void Present(Point location,int[] colors,int phase,byte opacity) {
                if (pixels==IntPtr.Zero) { Hide(); return; }
                for (int i=0;i<buffer.Length;i++) {
                    int sample=map[i];
                    buffer[i]=colors[(sample & ~(steps-1)) | ((sample-phase)&(steps-1))];
                }
                Marshal.Copy(buffer,0,pixels,buffer.Length);
                var pos=new Point(location.X+offset.X,location.Y+offset.Y);
                var origin=Point.Empty;
                var blend=new Blend { opacity=opacity,alpha=1 };
                if (!UpdateLayeredWindow(Handle,IntPtr.Zero,ref pos,ref extent,dc,ref origin,0,ref blend,2)) {
                    Hide();
                    return;
                }
                if (!Visible) Show();
            }
        }

        readonly Edge[] edges={new Edge(),new Edge(),new Edge(),new Edge()};
        readonly Forms.Timer ticker=new Forms.Timer { Interval=40 };
        readonly Stopwatch clock=Stopwatch.StartNew();
        readonly double scale;
        Size size;
        bool square;
        Window target;
        int palette;
        double alpha;
        bool fading;
        public WindowGlow(double dpiScale) {
            scale=dpiScale;
            ticker.Tick+=delegate { Tick(); };
        }
        public void Track(Window window,int mode) {
            if (window==null) { fading=true; return; }
            if (target==null || target.hwnd!=window.hwnd) alpha=0;
            target=window;
            palette=mode;
            fading=false;
            ticker.Start();
        }
        public void HideNow() {
            foreach (var edge in edges) edge.Hide();
            ticker.Stop();
            target=null;
            alpha=0;
        }
        void Tick() {
            if (target==null) return;
            int pid;
            if (!target.active || IsIconic(target.hwnd) || !IsWindowVisible(target.hwnd) ||
                GetWindowThreadProcessId(target.hwnd,out pid)==0 || pid!=target.pid) {
                HideNow();
                return;
            }
            alpha=Math.Max(0,Math.Min(1,alpha+(fading ? -0.18 : 0.24)));
            if (alpha==0) { HideNow(); return; }
            Bounds b;
            if (DwmGetWindowAttribute(target.hwnd,9,out b,Marshal.SizeOf(typeof(Bounds)))!=0 &&
                !GetWindowRect(target.hwnd,out b)) { HideNow(); return; }
            var rect=Rectangle.FromLTRB(b.left,b.top,b.right,b.bottom);
            bool maximized=IsZoomed(target.hwnd);
            int depth=(int)Math.Ceiling(18*scale);
            if (rect.Width<=depth*2 || rect.Height<=depth*2) { HideNow(); return; }
            if (rect.Size!=size || square!=maximized) {
                size=rect.Size;
                square=maximized;
                int w=size.Width,h=size.Height;
                double radius=square ? 0 : 8*scale;
                edges[0].LayoutEdge(new Rectangle(0,0,w,depth),size,scale,radius);
                edges[1].LayoutEdge(new Rectangle(0,h-depth,w,depth),size,scale,radius);
                edges[2].LayoutEdge(new Rectangle(0,depth,depth,h-2*depth),size,scale,radius);
                edges[3].LayoutEdge(new Rectangle(w-depth,depth,depth,h-2*depth),size,scale,radius);
            }
            double seconds=clock.Elapsed.TotalSeconds;
            int phase=(int)(seconds*steps/9)%steps;
            double pulse=palette==0 ? 1 : 0.82+0.15*Math.Sin(seconds*2);
            foreach (var edge in edges) edge.Present(rect.Location,tables[palette],phase,(byte)(255*alpha*pulse));
        }
    }

    // Non-activating, click-through, capture-excluded click ripple overlay for Windows.
    sealed class ActionRipple : Forms.Form {
        [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint mode);
        [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dst, ref Point pos,
            ref Size size, IntPtr src, ref Point origin, uint key, ref Blend blend, uint flags);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr item);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr item);
        [StructLayout(LayoutKind.Sequential)]
        struct Blend { public byte op, flags, opacity, alpha; }

        readonly Forms.Timer ticker = new Forms.Timer { Interval = 16 };
        readonly Stopwatch clock = new Stopwatch();
        readonly double scale;
        Point center;
        bool rightClick;

        protected override bool ShowWithoutActivation { get { return true; } }
        protected override Forms.CreateParams CreateParams {
            get {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x80000 | 0x20 | 0x08000000 | 0x80; // LAYERED | TRANSPARENT | NOACTIVATE | TOOLWINDOW
                return cp;
            }
        }
        public ActionRipple(double dpiScale) {
            scale = Math.Max(1.0, dpiScale);
            FormBorderStyle = Forms.FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = Forms.FormStartPosition.Manual;
            AutoScaleMode = Forms.AutoScaleMode.None;
            ticker.Tick += delegate { Step(); };
        }
        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            SetWindowDisplayAffinity(Handle, 0x11); // WDA_EXCLUDEFROMCAPTURE
        }
        public void Pulse(int x, int y, bool isRight) {
            center = new Point(x, y);
            rightClick = isRight;
            clock.Restart();
            if (!Visible) Show();
            Step();
            ticker.Start();
        }
        void Step() {
            double t = clock.Elapsed.TotalSeconds / 0.36;
            if (t >= 1.0) {
                ticker.Stop();
                Hide();
                return;
            }
            double ease = 1.0 - Math.Pow(1.0 - t, 3.0);
            int dim = (int)Math.Ceiling(68 * scale);
            double maxR = 26 * scale;
            double r = (6 * scale) + (maxR - 6 * scale) * ease;
            int alpha = Math.Max(0, Math.Min(255, (int)Math.Round((1.0 - t) * 240)));
            Color ringColor = rightClick ? Color.FromArgb(alpha, 168, 154, 255) : Color.FromArgb(alpha, 68, 234, 218);
            Color fillColor = rightClick ? Color.FromArgb(alpha / 6, 168, 154, 255) : Color.FromArgb(alpha / 6, 68, 234, 218);
            Color dotColor = Color.FromArgb(alpha, 255, 255, 255);

            using (var bmp = new Bitmap(dim, dim, PixelFormat.Format32bppPArgb)) {
                using (var g = Graphics.FromImage(bmp)) {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    g.Clear(Color.Transparent);
                    float cx = dim / 2f, cy = dim / 2f;
                    float rf = (float)r;
                    using (var fill = new SolidBrush(fillColor))
                        g.FillEllipse(fill, cx - rf, cy - rf, rf * 2, rf * 2);
                    using (var pen = new Pen(ringColor, (float)(2.2 * scale)))
                        g.DrawEllipse(pen, cx - rf, cy - rf, rf * 2, rf * 2);
                    float dr = (float)(3.5 * scale);
                    using (var dot = new SolidBrush(dotColor))
                        g.FillEllipse(dot, cx - dr, cy - dr, dr * 2, dr * 2);
                }
                IntPtr memDc = CreateCompatibleDC(IntPtr.Zero);
                IntPtr hBmp = IntPtr.Zero, oldBmp = IntPtr.Zero;
                try {
                    hBmp = bmp.GetHbitmap(Color.FromArgb(0));
                    oldBmp = SelectObject(memDc, hBmp);
                    var pos = new Point(center.X - dim / 2, center.Y - dim / 2);
                    var sz = new Size(dim, dim);
                    var origin = Point.Empty;
                    var blend = new Blend { op = 0, flags = 0, opacity = 255, alpha = 1 };
                    UpdateLayeredWindow(Handle, IntPtr.Zero, ref pos, ref sz, memDc, ref origin, 0, ref blend, 2);
                } finally {
                    if (oldBmp != IntPtr.Zero) SelectObject(memDc, oldBmp);
                    if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
                    if (memDc != IntPtr.Zero) DeleteDC(memDc);
                }
            }
        }
    }
}
