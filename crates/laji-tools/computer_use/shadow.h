// 影子桌面：造一块系统看不见的虚拟显示器，把应用窗口搬上去。
//
// 为什么单独用 ObjC 写：CGVirtualDisplay 是私有类，Swift 里没有声明，
// 硬用 KVC + 运行时反射会踩到 alloc 的坑（实测直接段错误）。ObjC 里
// 自己 @interface 一遍最省事，也最稳。
#import <Foundation/Foundation.h>

int32_t laji_shadow_create(uint32_t width, uint32_t height);

/// 光标可见性自检（dlsym 兜底；符号缺失返回 1=中性）。
int cu_cursor_is_visible(void);
void    laji_shadow_destroy(void);
uint32_t laji_shadow_display(void);

/// 把 pid 的第一个窗口搬进影子屏，原位置/尺寸通过 out 参数回填（供搬回来用）。
/// 在造屏之前先记下窗口现在在哪。
/// 必须先记再造屏：虚拟屏一上线，macOS 会把"上次在这块屏上的窗口"按记忆的 frame
/// 搬回来，此刻读到的已经是 (-1420,40)，拿它当原位置就会把窗口丢在那儿回不来。
int laji_shadow_frame(pid_t pid, double *x, double *y, double *w, double *h);

int laji_shadow_move_in(pid_t pid, double *x, double *y, double *w, double *h);
/// 搬回原位。传 0 尺寸表示只挪位置不改大小。
int laji_shadow_move_out(pid_t pid, double x, double y, double w, double h);

// ---------------------------------------------------------------------------
// R2-A 多实例：每任务一块虚拟屏。handle 为不透明句柄，0 表示无效。
// 单例接口（上面那组）保留给旧影子桌面路径，多任务路径走这一组。
// ---------------------------------------------------------------------------

/// 建一块 1440×900 量级的虚拟屏，返回句柄；失败返回 0。serial 用于区分描述符。
uint64_t laji_shadow_create_multi(uint32_t width, uint32_t height, uint32_t serial);
/// 销毁指定句柄对应的虚拟屏。
void     laji_shadow_destroy_multi(uint64_t handle);
/// 销毁全部多实例虚拟屏（退出清理用）。
void     laji_shadow_destroy_all_multi(void);
/// 句柄对应的 CGDirectDisplayID；无效句柄返回 0。
uint32_t laji_shadow_display_for_handle(uint64_t handle);
/// 把 pid 的第一个窗口搬进指定句柄的屏内；x/y/w/h 回填原 frame（供搬回）。
/// 返回 0 成功，-1 句柄无效，-2 读不到 AX 窗口。
int      laji_shadow_move_in_handle(uint64_t handle, pid_t pid,
                                    double *x, double *y, double *w, double *h);

/// pid 第一个在屏标准窗口的 CGWindowID；没有返回 0。
uint32_t laji_shadow_window_id_for_pid(pid_t pid);

/// 读 pid 目标窗口的真实 CG frame（CGWindowList 几何，不信 AX 返回值）。
/// 返回 0 读到；-2 找不到在屏窗口。wid 可空。
int      laji_shadow_real_frame(pid_t pid, uint32_t *wid,
                                double *x, double *y, double *w, double *h);

/// 搬入指定屏：AX 定位 → SkyLight 私有 API → 先缩后挪 三路 fallback，
/// 每路之后都用 CGWindowList 真实几何回读、校验窗口中心落在屏内才认成功。
/// out x/y/w/h 回填原 frame；errbuf 回填失败细节（pid / 标题 / 当前 frame / 尝试路径）。
/// 返回：0 成功；-1 句柄无效；-2 无窗口；-3 AX 路径失败；-4 SPI 路径失败；-5 校验仍不在屏内。
int      laji_shadow_move_in_handle_v2(uint64_t handle, pid_t pid,
                                       double *x, double *y, double *w, double *h,
                                       char *errbuf, int errbufsize);
