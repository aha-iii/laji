#import "shadow.h"
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <dlfcn.h>

typedef int32_t CGSConnectionID;

static void *skyLightHandle(void) {
    static void *h = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        h = dlopen("/System/Library/Frameworks/SkyLight.framework/SkyLight", RTLD_LAZY);
    });
    return h;
}

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(uint32_t)w height:(uint32_t)h refreshRate:(double)r;
@end
@interface CGVirtualDisplaySettings : NSObject
@property (nonatomic) uint32_t hiDPI;
@property (nonatomic, strong) NSArray *modes;
@end
@interface CGVirtualDisplayDescriptor : NSObject
@property (nonatomic, strong) NSString *name;
@property (nonatomic) uint32_t maxPixelsWide;
@property (nonatomic) uint32_t maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) uint32_t vendorID;
@property (nonatomic) uint32_t productID;
@property (nonatomic) uint32_t serialNumber;
@property (nonatomic, strong) dispatch_queue_t queue;
@end
@interface CGVirtualDisplay : NSObject
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)d;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)s;
@property (readonly) uint32_t displayID;
@end

static CGVirtualDisplay *gDisplay = nil;
static uint32_t gWidth = 0, gHeight = 0;

int32_t laji_shadow_create(uint32_t width, uint32_t height) {
    if (gDisplay) { return (int32_t)gDisplay.displayID; }
    CGVirtualDisplayDescriptor *d = [[CGVirtualDisplayDescriptor alloc] init];
    d.name = @"Laji Shadow";
    d.maxPixelsWide = width;
    d.maxPixelsHigh = height;
    d.sizeInMillimeters = CGSizeMake(width / 4.2, height / 4.2);
    d.vendorID = 0x4C4A;
    d.productID = 0x0001;
    d.serialNumber = 1;
    d.queue = dispatch_get_main_queue();

    CGVirtualDisplayMode *m = [[CGVirtualDisplayMode alloc] initWithWidth:width height:height refreshRate:60];
    CGVirtualDisplaySettings *s = [[CGVirtualDisplaySettings alloc] init];
    s.modes = @[m];
    s.hiDPI = 1;

    CGVirtualDisplay *disp = [[CGVirtualDisplay alloc] initWithDescriptor:d];
    if (![disp applySettings:s]) { return 0; }
    gDisplay = disp;
    gWidth = width;
    gHeight = height;
    return (int32_t)disp.displayID;
}

void laji_shadow_destroy(void) {
    gDisplay = nil;          // 释放即撤屏
    gWidth = gHeight = 0;
}

uint32_t laji_shadow_display(void) { return gDisplay ? gDisplay.displayID : 0; }

static AXUIElementRef firstWindow(pid_t pid) {
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) { return NULL; }
    CFTypeRef wins = NULL;
    if (AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, &wins) != kAXErrorSuccess || !wins) {
        CFRelease(app);
        return NULL;
    }
    NSArray *arr = (__bridge NSArray *)wins;
    AXUIElementRef out = arr.count ? (__bridge AXUIElementRef)arr[0] : NULL;
    CFRelease(app);
    return out;
}

int laji_shadow_frame(pid_t pid, double *x, double *y, double *w, double *h) {
    AXUIElementRef win = firstWindow(pid);
    if (!win) { return -2; }
    CGPoint old = CGPointZero;
    CGSize oldSize = CGSizeZero;
    AXValueRef v = NULL;
    if (AXUIElementCopyAttributeValue(win, kAXPositionAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGPointType, &old);
        CFRelease(v);
    }
    if (AXUIElementCopyAttributeValue(win, kAXSizeAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGSizeType, &oldSize);
        CFRelease(v);
    }
    if (x) *x = old.x;
    if (y) *y = old.y;
    if (w) *w = oldSize.width;
    if (h) *h = oldSize.height;
    return 0;
}

int laji_shadow_move_in(pid_t pid, double *x, double *y, double *w, double *h) {
    if (!gDisplay) { return -1; }
    AXUIElementRef win = firstWindow(pid);
    if (!win) { return -2; }

    CGPoint old = CGPointZero;
    CGSize oldSize = CGSizeZero;
    AXValueRef v = NULL;
    if (AXUIElementCopyAttributeValue(win, kAXPositionAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGPointType, &old);
        CFRelease(v);
    }
    if (AXUIElementCopyAttributeValue(win, kAXSizeAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGSizeType, &oldSize);
        CFRelease(v);
    }
    NSLog(@"[shadow] move_in read old=(%.0f,%.0f) size=(%.0f,%.0f) display=%u", old.x, old.y, oldSize.width, oldSize.height, gDisplay.displayID);
    if (x) *x = old.x;
    if (y) *y = old.y;
    if (w) *w = oldSize.width;
    if (h) *h = oldSize.height;

    CGRect bounds = CGDisplayBounds(gDisplay.displayID);
    // 先缩到影子屏能装下，再挪过去；顺序反了窗会先被裁掉一半
    CGSize target = CGSizeMake(MIN(oldSize.width, bounds.size.width - 40),
                               MIN(oldSize.height, bounds.size.height - 80));
    if (target.width > 200 && target.height > 200) {
        AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &target);
        AXUIElementSetAttributeValue(win, kAXSizeAttribute, sv);
        CFRelease(sv);
    }
    CGPoint to = CGPointMake(bounds.origin.x + 20, bounds.origin.y + 40);
    AXValueRef pv = AXValueCreate(kAXValueCGPointType, &to);
    AXUIElementSetAttributeValue(win, kAXPositionAttribute, pv);
    CFRelease(pv);
    return 0;
}

int laji_shadow_move_out(pid_t pid, double x, double y, double w, double h) {
    AXUIElementRef win = firstWindow(pid);
    if (!win) { return -2; }
    CGPoint p = CGPointMake(x, y);
    AXValueRef pv = AXValueCreate(kAXValueCGPointType, &p);
    AXUIElementSetAttributeValue(win, kAXPositionAttribute, pv);
    CFRelease(pv);
    if (w > 100 && h > 100) {
        CGSize s = CGSizeMake(w, h);
        AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &s);
        AXUIElementSetAttributeValue(win, kAXSizeAttribute, sv);
        CFRelease(sv);
    }
    return 0;
}

// ---------------------------------------------------------------------------
// R2-A 多实例：字典持有每块屏的 CGVirtualDisplay，ARC 释放即撤屏。
// ---------------------------------------------------------------------------

static NSMutableDictionary<NSNumber *, CGVirtualDisplay *> *gMulti = nil;
static uint64_t gNextHandle = 1;

static CGVirtualDisplay *makeMultiDisplay(uint32_t width, uint32_t height, uint32_t serial) {
    CGVirtualDisplayDescriptor *d = [[CGVirtualDisplayDescriptor alloc] init];
    d.name = [NSString stringWithFormat:@"Laji Task %u", serial];
    d.maxPixelsWide = width;
    d.maxPixelsHigh = height;
    d.sizeInMillimeters = CGSizeMake(width / 4.2, height / 4.2);
    d.vendorID = 0x4C4A;
    d.productID = 0x2000 + serial;
    d.serialNumber = serial;
    d.queue = dispatch_get_main_queue();

    CGVirtualDisplayMode *m = [[CGVirtualDisplayMode alloc] initWithWidth:width height:height refreshRate:60];
    CGVirtualDisplaySettings *s = [[CGVirtualDisplaySettings alloc] init];
    s.modes = @[m];
    s.hiDPI = 1;

    CGVirtualDisplay *disp = [[CGVirtualDisplay alloc] initWithDescriptor:d];
    if (![disp applySettings:s]) { return nil; }
    return disp;
}

uint64_t laji_shadow_create_multi(uint32_t width, uint32_t height, uint32_t serial) {
    if (!gMulti) { gMulti = [NSMutableDictionary dictionary]; }
    CGVirtualDisplay *disp = makeMultiDisplay(width, height, serial);
    if (!disp) { return 0; }
    uint64_t handle = gNextHandle++;
    gMulti[@(handle)] = disp;
    return handle;
}

void laji_shadow_destroy_multi(uint64_t handle) {
    [gMulti removeObjectForKey:@(handle)];
}

void laji_shadow_destroy_all_multi(void) {
    [gMulti removeAllObjects];
}

uint32_t laji_shadow_display_for_handle(uint64_t handle) {
    CGVirtualDisplay *d = gMulti[@(handle)];
    return d ? d.displayID : 0;
}

int laji_shadow_move_in_handle(uint64_t handle, pid_t pid,
                                double *x, double *y, double *w, double *h) {
    CGVirtualDisplay *disp = gMulti[@(handle)];
    if (!disp) { return -1; }
    AXUIElementRef win = firstWindow(pid);
    if (!win) { return -2; }

    CGPoint old = CGPointZero;
    CGSize oldSize = CGSizeZero;
    AXValueRef v = NULL;
    if (AXUIElementCopyAttributeValue(win, kAXPositionAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGPointType, &old);
        CFRelease(v);
    }
    if (AXUIElementCopyAttributeValue(win, kAXSizeAttribute, (CFTypeRef *)&v) == kAXErrorSuccess && v) {
        AXValueGetValue(v, kAXValueCGSizeType, &oldSize);
        CFRelease(v);
    }
    if (x) *x = old.x;
    if (y) *y = old.y;
    if (w) *w = oldSize.width;
    if (h) *h = oldSize.height;

    CGRect bounds = CGDisplayBounds(disp.displayID);
    CGSize target = CGSizeMake(MIN(oldSize.width, bounds.size.width - 40),
                               MIN(oldSize.height, bounds.size.height - 80));
    if (target.width > 200 && target.height > 200) {
        AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &target);
        AXUIElementSetAttributeValue(win, kAXSizeAttribute, sv);
        CFRelease(sv);
    }
    CGPoint to = CGPointMake(bounds.origin.x + 20, bounds.origin.y + 40);
    AXValueRef pv = AXValueCreate(kAXValueCGPointType, &to);
    AXUIElementSetAttributeValue(win, kAXPositionAttribute, pv);
    CFRelease(pv);
    return 0;
}

// ---------------------------------------------------------------------------
// 真实几何回读 + 三路 fallback 搬入（R2-TRY）。
// 几何一律以 CGWindowListCopyWindowInfo 为准，不信 AX 返回值；每路挪完都回读
// 校验窗口中心落在目标屏内，才认成功。
// ---------------------------------------------------------------------------

uint32_t laji_shadow_window_id_for_pid(pid_t pid) {
    if (pid <= 0) { return 0; }
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
                                                  kCGWindowListExcludeDesktopElements,
                                                  kCGNullWindowID);
    if (!list) { return 0; }
    uint32_t wid = 0;
    CFIndex count = CFArrayGetCount(list);
    for (CFIndex i = 0; i < count; i++) {
        CFDictionaryRef w = CFArrayGetValueAtIndex(list, i);
        CFNumberRef np = CFDictionaryGetValue(w, kCGWindowOwnerPID);
        pid_t owner = 0;
        if (np) { CFNumberGetValue(np, kCFNumberSInt32Type, &owner); }
        if (owner != pid) { continue; }
        CFDictionaryRef bd = CFDictionaryGetValue(w, kCGWindowBounds);
        if (!bd) { continue; }
        double wd = 0, ht = 0;
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Width")), kCFNumberDoubleType, &wd);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Height")), kCFNumberDoubleType, &ht);
        if (wd < 40 || ht < 40) { continue; }
        CFNumberRef wn = CFDictionaryGetValue(w, kCGWindowNumber);
        if (wn) { CFNumberGetValue(wn, kCFNumberSInt32Type, (int32_t *)&wid); }
        break;
    }
    CFRelease(list);
    return wid;
}

int laji_shadow_real_frame(pid_t pid, uint32_t *widOut,
                           double *x, double *y, double *w, double *h) {
    uint32_t wid = laji_shadow_window_id_for_pid(pid);
    if (wid == 0) { return -2; }
    if (widOut) { *widOut = wid; }
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
                                                  kCGWindowListExcludeDesktopElements,
                                                  kCGNullWindowID);
    if (!list) { return -2; }
    int found = -2;
    CFIndex count = CFArrayGetCount(list);
    for (CFIndex i = 0; i < count; i++) {
        CFDictionaryRef winDict = CFArrayGetValueAtIndex(list, i);
        CFNumberRef wn = CFDictionaryGetValue(winDict, kCGWindowNumber);
        int32_t num = 0;
        if (wn) { CFNumberGetValue(wn, kCFNumberSInt32Type, &num); }
        if ((uint32_t)num != wid) { continue; }
        CFDictionaryRef bd = CFDictionaryGetValue(winDict, kCGWindowBounds);
        if (!bd) { break; }
        double rx = 0, ry = 0, rw = 0, rh = 0;
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("X")), kCFNumberDoubleType, &rx);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Y")), kCFNumberDoubleType, &ry);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Width")), kCFNumberDoubleType, &rw);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Height")), kCFNumberDoubleType, &rh);
        if (x) *x = rx;
        if (y) *y = ry;
        if (w) *w = rw;
        if (h) *h = rh;
        found = 0;
        break;
    }
    CFRelease(list);
    return found;
}

static int cgFrameForWid(uint32_t wid, double *x, double *y, double *w, double *h) {
    if (wid == 0) { return -2; }
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
                                                  kCGWindowListExcludeDesktopElements,
                                                  kCGNullWindowID);
    if (!list) { return -2; }
    int found = -2;
    CFIndex count = CFArrayGetCount(list);
    for (CFIndex i = 0; i < count; i++) {
        CFDictionaryRef winDict = CFArrayGetValueAtIndex(list, i);
        CFNumberRef wn = CFDictionaryGetValue(winDict, kCGWindowNumber);
        int32_t num = 0;
        if (wn) { CFNumberGetValue(wn, kCFNumberSInt32Type, &num); }
        if ((uint32_t)num != wid) { continue; }
        CFDictionaryRef bd = CFDictionaryGetValue(winDict, kCGWindowBounds);
        if (!bd) { break; }
        double rx = 0, ry = 0, rw = 0, rh = 0;
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("X")), kCFNumberDoubleType, &rx);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Y")), kCFNumberDoubleType, &ry);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Width")), kCFNumberDoubleType, &rw);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Height")), kCFNumberDoubleType, &rh);
        if (x) *x = rx;
        if (y) *y = ry;
        if (w) *w = rw;
        if (h) *h = rh;
        found = 0;
        break;
    }
    CFRelease(list);
    return found;
}

static NSArray<NSNumber *> *cgWidsForPid(pid_t pid) {
    NSMutableArray *a = [NSMutableArray array];
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
                                                  kCGWindowListExcludeDesktopElements,
                                                  kCGNullWindowID);
    if (!list) { return a; }
    CFIndex count = CFArrayGetCount(list);
    for (CFIndex i = 0; i < count; i++) {
        CFDictionaryRef w = CFArrayGetValueAtIndex(list, i);
        CFNumberRef np = CFDictionaryGetValue(w, kCGWindowOwnerPID);
        pid_t owner = 0;
        if (np) { CFNumberGetValue(np, kCFNumberSInt32Type, &owner); }
        if (owner != pid) { continue; }
        CFDictionaryRef bd = CFDictionaryGetValue(w, kCGWindowBounds);
        if (!bd) { continue; }
        double wd = 0, ht = 0;
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Width")), kCFNumberDoubleType, &wd);
        CFNumberGetValue(CFDictionaryGetValue(bd, CFSTR("Height")), kCFNumberDoubleType, &ht);
        if (wd < 40 || ht < 40) { continue; }
        CFNumberRef wn = CFDictionaryGetValue(w, kCGWindowNumber);
        int32_t num = 0;
        if (wn) { CFNumberGetValue(wn, kCFNumberSInt32Type, &num); }
        [a addObject:@((uint32_t)num)];
    }
    CFRelease(list);
    return a;
}

static CFArrayRef axWindowList(pid_t pid) {
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    CFArrayRef raw = NULL;
    if (AXUIElementCopyAttributeValue(app, kAXWindowsAttribute, (CFTypeRef *)&raw) != kAXErrorSuccess) {
        raw = NULL;
    }
    CFRelease(app);
    return raw;
}

static bool widInside(CGRect bounds, uint32_t wid) {
    double rx = 0, ry = 0, rw = 0, rh = 0;
    if (cgFrameForWid(wid, &rx, &ry, &rw, &rh) != 0) { return false; }
    CGRect r = CGRectMake(rx, ry, rw, rh);
    CGPoint c = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r));
    return CGRectContainsPoint(bounds, c);
}

/// 单窗三路 fallback：AX → SkyLight 私有 API → 先缩后挪；每路后用真实几何回读校验。
static bool moveWindowInto(CGRect bounds, CGRect target, AXUIElementRef axWin, uint32_t wid) {
    void *sl = skyLightHandle();

    // Path A：AX 先 set size 再 set position。
    if (axWin) {
        CGSize tsz = target.size;
        AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &tsz);
        AXUIElementSetAttributeValue(axWin, kAXSizeAttribute, sv);
        CFRelease(sv);
        AXValueRef pv = AXValueCreate(kAXValueCGPointType, &target.origin);
        AXUIElementSetAttributeValue(axWin, kAXPositionAttribute, pv);
        CFRelease(pv);
        for (int i = 0; i < 10; i++) { usleep(100000); if (widInside(bounds, wid)) { return true; } }
    }

    // Path B：SkyLight 私有 API（CGSMoveWindow 优先，否则 CGSSetWindowOrigin）。
    if (sl && wid != 0) {
        CGSConnectionID (*defConn)(void) = dlsym(sl, "CGSDefaultConnection");
        CGError (*moveWin)(CGSConnectionID, CGWindowID, CGRect) = dlsym(sl, "CGSMoveWindow");
        CGError (*setOrigin)(CGSConnectionID, CGWindowID, CGPoint) = dlsym(sl, "CGSSetWindowOrigin");
        CGSConnectionID cid = defConn ? defConn() : 0;
        if (moveWin && cid) { moveWin(cid, wid, target); }
        else if (setOrigin && cid) { setOrigin(cid, wid, target.origin); }
        for (int i = 0; i < 10; i++) { usleep(100000); if (widInside(bounds, wid)) { return true; } }
    }

    // Path C：先缩到更小尺寸再挪（有些窗口只吃 resize 后的 position）。
    if (axWin) {
        CGSize small = CGSizeMake(MIN(640.0, target.size.width), MIN(400.0, target.size.height));
        AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &small);
        AXUIElementSetAttributeValue(axWin, kAXSizeAttribute, sv);
        CFRelease(sv);
        AXValueRef pv = AXValueCreate(kAXValueCGPointType, &target.origin);
        AXUIElementSetAttributeValue(axWin, kAXPositionAttribute, pv);
        CFRelease(pv);
    }
    if (sl && wid != 0) {
        CGSConnectionID (*defConn)(void) = dlsym(sl, "CGSDefaultConnection");
        CGError (*setOrigin)(CGSConnectionID, CGWindowID, CGPoint) = dlsym(sl, "CGSSetWindowOrigin");
        if (defConn && setOrigin) { setOrigin(defConn(), wid, target.origin); }
    }
    for (int i = 0; i < 10; i++) { usleep(100000); if (widInside(bounds, wid)) { return true; } }
    return false;
}

int laji_shadow_move_in_handle_v2(uint64_t handle, pid_t pid,
                                 double *x, double *y, double *w, double *h,
                                 char *errbuf, int errbufsize) {
    CGVirtualDisplay *disp = gMulti[@(handle)];
    if (!disp) {
        if (errbuf && errbufsize) { snprintf(errbuf, errbufsize, "handle %llu 无效", (unsigned long long)handle); }
        return -1;
    }
    CGRect bounds = CGDisplayBounds(disp.displayID);

    NSArray<NSNumber *> *wids = cgWidsForPid(pid);
    CFArrayRef axWins = axWindowList(pid);
    CFIndex axCount = axWins ? CFArrayGetCount(axWins) : 0;
    if (wids.count == 0 && axCount == 0) {
        if (errbuf && errbufsize) { snprintf(errbuf, errbufsize, "pid %d 没有在屏标准窗口（CG/AX 都读不到）", pid); }
        if (axWins) { CFRelease(axWins); }
        return -2;
    }

    uint32_t firstWid = wids.count ? wids[0].unsignedIntValue : 0;
    double ox = 0, oy = 0, ow = 0, oh = 0;
    if (firstWid) { cgFrameForWid(firstWid, &ox, &oy, &ow, &oh); }
    if (x) *x = ox;
    if (y) *y = oy;
    if (w) *w = ow;
    if (h) *h = oh;

    NSMutableString *secondaryFail = [NSMutableString string];
    bool primaryOk = false;
    NSUInteger total = MAX(wids.count, (NSUInteger)axCount);

    for (NSUInteger i = 0; i < total; i++) {
        uint32_t wid = i < wids.count ? wids[i].unsignedIntValue : 0;
        AXUIElementRef axWin = (axWins && i < axCount) ? (AXUIElementRef)CFArrayGetValueAtIndex(axWins, i) : NULL;
        CGFloat offX = 20 + (CGFloat)i * 24;
        CGFloat offY = 40 + (CGFloat)i * 60;
        CGFloat tw = MIN(ow > 0 ? ow : 1000.0, bounds.size.width - 40);
        CGFloat th = MIN(oh > 0 ? oh : 700.0, bounds.size.height - 80);
        CGRect target = CGRectMake(bounds.origin.x + offX, bounds.origin.y + offY, tw, th);
        bool ok = moveWindowInto(bounds, target, axWin, wid);
        if (i == 0) { primaryOk = ok; }
        else if (!ok) { [secondaryFail appendFormat:@" wid=%u", wid]; }
    }
    if (axWins) { CFRelease(axWins); }

    if (!primaryOk) {
        double rx = 0, ry = 0, rw = 0, rh = 0;
        cgFrameForWid(firstWid, &rx, &ry, &rw, &rh);
        CGFloat etw = MIN(ow > 0 ? ow : 1000.0, bounds.size.width - 40);
        CGFloat eth = MIN(oh > 0 ? oh : 700.0, bounds.size.height - 80);
        if (errbuf && errbufsize) {
            snprintf(errbuf, errbufsize,
                     "pid=%d primary wid=%u old=(%.0f,%.0f,%.0f,%.0f) now=(%.0f,%.0f,%.0f,%.0f) target=(%.0f,%.0f,%.0f,%.0f) paths=AX,SkyLight,shrink-then-move; secondary fail:%s",
                     pid, firstWid, ox, oy, ow, oh, rx, ry, rw, rh,
                     bounds.origin.x + 20, bounds.origin.y + 40, etw, eth,
                     secondaryFail.length ? secondaryFail.UTF8String : "");
        }
        return -5;
    }
    if (secondaryFail.length && errbuf && errbufsize) {
        snprintf(errbuf, errbufsize, "主窗口搬入成功；次要窗口未入屏:%s", secondaryFail.UTF8String);
    }
    return 0;
}

// 光标可见性自检：CGCursorIsVisible 在新 SDK 被标不可用，本机 dylib 也不再导出。
// dlsym 兜底：符号在就读真实值；缺失时返回 1（中性），不把"不可读"误判成"已隐藏"。
int cu_cursor_is_visible(void) {
    static int (*probe)(void) = NULL;
    static int resolved = 0;
    if (!resolved) {
        probe = (int (*)(void))dlsym(RTLD_DEFAULT, "CGCursorIsVisible");
        resolved = 1;
    }
    return probe ? probe() : 1;
}
