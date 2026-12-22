# laji-cu 自绘界面操作手册（以 Blender 为样板）

> 适用：没有 AX 控件的自绘界面（Blender / 游戏 / Electron 画布 / 远程桌面窗口）。
> 来源：2026-12-20 用 laji-cu 从零驱动 Blender 5.3 完成 Ling 建模的实战记录。
> 驱动：`crates/laji-tools/bin/laji-cu`（md5 `543b270ede053447a525bf043fbf3b96`）。

## 0. 一句话结论

自绘界面**只能走键盘**。laji-cu 现在的可行路径是：

```
open → read（确认窗口）→ key shift+f4（keyboard_policy=direct）
→ pbcopy 写好命令 → key cmd+v → key return → 等产物 → 用文件 mtime + 控制台日志验收
```

一次 8 动作编排总耗时约 3s，单动作 P50 ≈ 150ms。

## 1. 三条硬规则

| 规则 | 原因 | 做法 |
|---|---|---|
| 自绘界面必须传 `keyboard_policy=direct` | 默认路径要求目标 app 是前台，一有系统弹窗（UserNotificationCenter / 屏幕录制授权）就整串 `E_REOBSERVE` | 每个 `write` 带 `"keyboard_policy":"direct"`，直投 pid，不抢焦点 |
| 不要用 `type` 往里打字 | 没有 AX 就核不到内容，只会返回 `E_WRITE_UNCERTAIN`，且字符可能被当成快捷键 | `pbcopy` 写剪贴板 + `key cmd+v` |
| 不要用 `click_at` | Blender 无 AX 元素 → `ax_press_failed`；`via=cursor` 又要求 `topmostOwnerPid == pid` | 用快捷键把焦点送到目标区域（Blender：`shift+f4` 控制台、`shift+f5` 3D 视图、`f3` 搜索） |

## 2. Blender 专用键位（实测）

| 目的 | 键 | 备注 |
|---|---|---|
| Python 控制台 | `shift+f4` | **必须带真 Shift**（见 §4 修复），鼠标要停在目标区域上方 |
| 回 3D 视图 | `shift+f5` | |
| 搜索（万能入口） | `f3` | 不需要修饰键，最稳 |
| 侧栏 | `n` | |
| 渲染 | `f12`，看图 `f11` | |
| 退出 | `cmd+q` | 前台时走 HID 路径即可 |

## 3. 脚本执行的坑

```python
# 在控制台里 exec 时，下面这行会把控制台一起重建，脚本当场中断（现象：场景变空、控制台历史清空）
bpy.ops.wm.read_factory_settings(use_empty=True)
```

GUI 内执行要改成手工清场，headless（`blender -b --python`）才可以保留那行：

```python
for ob in list(bpy.data.objects):      bpy.data.objects.remove(ob, do_unlink=True)
for c  in list(bpy.data.collections):  bpy.data.collections.remove(c)
for m  in list(bpy.data.materials):    bpy.data.materials.remove(m)
```

另外 Blender 5.x 的 EEVEE 引擎 id 是 `BLENDER_EEVEE`，`BLENDER_EEVEE_NEXT`（4.2 的写法）会报 `enum not found`。

## 4. 本轮修掉的驱动缺陷

1. **直投 pid 时修饰键丢失**（`pressChordToPid`）：`cmd+v` 落成裸 `v`、`shift+f4` 落成 `f4`（Blender 里 F4 = 文件菜单）。
   修法：把修饰键当真实按键在组合键前后各按一次（ctrl 59 / opt 58 / shift 56 / cmd 55），目标进程才能从自己的 keydown 里看到修饰位。
2. **`E_REOBSERVE` 不说人话**：以前只说"前台已切换"，现在会带上占前台的 app：
   `前台已切换（当前前台：UserNotificationCenter（com.apple.UserNotificationCenter pid 82903)）…可传 keyboard_policy=direct`。
3. （上一轮）`topmostOwnerPid` 忽略 window layer，把 Dock 等系统层当遮挡者 → 光标点击 100% 被拒；
4. （上一轮）HID 路径 `shift+f1..f12` 修饰位丢失。

## 5. 验收口径（不要信工具返回 ok）

自绘界面的动作返回 ok 只代表事件投递成功，**不代表 app 执行了**。三条独立证据一起看：

1. 产物文件 `stat -f%m` / 大小是否变（最硬）；
2. Blender 控制台尾部日志（`[Ling] DONE -> …`）；
3. `screencapture -x` 截图人眼确认。

反例：`cmd+v` 返回 `ok:true`、耗时 33ms，但控制台只出现 `>>> v` → `NameError`。

## 6. 本机环境注意

- 用 `LAJI_CU_UI=0 LAJI_CU_PREVIEW=0 LAJI_CU_PREVIEW_SHARE=0 laji-cu --headless` 跑：HUD 预览会触发"请求绕过系统无痕浏览窗口"系统授权弹窗，这个弹窗由 **UserNotificationCenter** 持有，会抢走前台，导致后续动作全部 `E_REOBSERVE`。
- 该弹窗需要人工点"允许"才会消失，脚本无法也不应该代点。
