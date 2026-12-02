//! 视频降解：ffmpeg 均匀抽帧 → 每帧交给现有 Image 管道。
//!
//! provider 侧没有原生视频块，所以视频**不**进 `ContentPart`。这里把一段视频
//! 降解成 N 张代表帧，再由 `facade` 当成普通图片入队 —— 降采样、预算裁剪、
//! 非 Vision 模型兜底全部免费继承。
//!
//! ## 为什么抽帧而不是直传
//!
//! 厂商网关会直接 400 `unsupported content type`，而这条 400 会把整轮打成失败；
//! 附件又已落进 `run_messages`，下一轮连同历史重放，于是此后每轮必 400
//! （同 [`crate::mime::VISION_MIMES`] 注释里记录的坑）。

use std::path::{Path, PathBuf};
use std::process::Command;

/// Windows 下 `CREATE_NO_WINDOW`：不弹黑色控制台窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 抽帧参数；来源 `[context.media]`。
#[derive(Debug, Clone)]
pub struct FrameExtractConfig {
    /// ffmpeg 可执行文件路径；空 = 自动查找。
    pub ffmpeg: String,
    /// 抽多少帧（1..=24）。
    pub frames: usize,
    /// 每帧长边上限；0 = 1280。
    pub max_edge: u32,
}

impl Default for FrameExtractConfig {
    fn default() -> Self {
        Self {
            ffmpeg: String::new(),
            frames: 6,
            max_edge: 1280,
        }
    }
}

/// 按顺序查找 ffmpeg：显式配置 → `PATH` → `imageio_ffmpeg` 随包二进制。
///
/// 最后一条是刻意留的：`pip install imageio-ffmpeg` 会把 ffmpeg 二进制
/// 放进包目录，不需要管理员权限、不进系统 PATH —— 桌面端最省事的一条路。
pub fn resolve_ffmpeg(explicit: &str) -> Option<PathBuf> {
    let trimmed = explicit.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        return p.is_file().then_some(p);
    }
    let exe = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(exe);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    imageio_ffmpeg_binary(exe)
}

/// `imageio_ffmpeg` 把二进制放在 `<site-packages>/imageio_ffmpeg/binaries/`。
fn imageio_ffmpeg_binary(exe: &str) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        roots.push(PathBuf::from(local).join("Programs").join("Python"));
    }
    if let Ok(py) = std::env::var("PYTHON_HOME") {
        roots.push(PathBuf::from(py));
    }
    roots.push(PathBuf::from("C:/Python312"));
    roots.push(PathBuf::from("C:/Python311"));

    for root in roots {
        let binaries = root.join("Lib").join("site-packages").join("imageio_ffmpeg").join("binaries");
        let Ok(entries) = std::fs::read_dir(&binaries) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.starts_with("ffmpeg") && name.contains(exe.trim_end_matches(".exe")) {
                return Some(entry.path());
            }
        }
    }
    None
}

/// 从 ffmpeg 的 stderr 里读时长（秒）。
///
/// 不依赖 `ffprobe`：`imageio_ffmpeg` 只带 ffmpeg，多要一个二进制会让
/// 「装好了却还是抽不了帧」变成新的支持成本。
fn probe_duration(ffmpeg: &Path, video: &Path) -> Option<f64> {
    let out = command(ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(video)
        .output()
        .ok()?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    let idx = stderr.find("Duration:")?;
    let rest = &stderr[idx + "Duration:".len()..];
    let stamp = rest.trim_start();
    let hms = stamp.split(',').next()?.trim();
    let mut parts = hms.split(':');
    let h: f64 = parts.next()?.trim().parse().ok()?;
    let m: f64 = parts.next()?.trim().parse().ok()?;
    let s: f64 = parts.next()?.trim().parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

fn command(ffmpeg: &Path) -> Command {
    let mut cmd = Command::new(ffmpeg);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 把 `video_rel` 抽帧到 `out_dir_rel`，返回帧的 workspace 相对路径（按帧序）。
///
/// **同步阻塞**：调用方（`resolve_run_media`）在 async 上下文里，单次抽帧
/// 通常 1–3 秒。这是刻意的取舍 —— 抽帧要从头解复用整段视频，未来若变慢，
/// 应在外层套 `spawn_blocking`，而不是在这里改成流式。
pub fn extract_frames(
    workspace: &Path,
    video_rel: &str,
    out_dir_rel: &str,
    cfg: &FrameExtractConfig,
) -> Result<Vec<String>, String> {
    let ffmpeg =
        resolve_ffmpeg(&cfg.ffmpeg).ok_or_else(|| "ffmpeg not found (set [context.media].ffmpeg or install imageio-ffmpeg)".to_string())?;
    let video_abs =
        laji_core::resolve_in_workspace(workspace, video_rel).map_err(|e| e.to_string())?;
    if !video_abs.is_file() {
        return Err(format!("video not found: {video_rel}"));
    }
    let out_abs = laji_core::resolve_in_workspace(workspace, out_dir_rel).map_err(|e| e.to_string())?;
    // 重抽时先清掉旧帧，否则上一次的残留会被当成这一条视频的内容。
    let _ = std::fs::remove_dir_all(&out_abs);
    std::fs::create_dir_all(&out_abs).map_err(|e| format!("create frame dir: {e}"))?;

    let frames = cfg.frames.clamp(1, 24);
    let max_edge = if cfg.max_edge == 0 { 1280 } else { cfg.max_edge };
    let duration = probe_duration(&ffmpeg, &video_abs).unwrap_or(0.0);
    // fps 上限 2：再高就是在同一秒里重复取相似画面，白烧 Vision 预算。
    let fps = if duration > 0.5 {
        (frames as f64 / duration).clamp(0.01, 2.0)
    } else {
        1.0
    };
    let filter = format!("fps={fps:.4},scale='min({max_edge},iw)':-2");
    let pattern = out_abs.join("frame_%03d.jpg");

    let out = command(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(&video_abs)
        .args(["-vf", &filter, "-frames:v", &frames.to_string(), "-q:v", "3"])
        .arg(&pattern)
        .output()
        .map_err(|e| format!("run ffmpeg: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("ffmpeg failed: {}", stderr.trim()));
    }

    let mut names: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&out_abs) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("frame_") && name.ends_with(".jpg") {
                names.push(name);
            }
        }
    }
    names.sort();
    if names.is_empty() {
        return Err("ffmpeg produced no frames".to_string());
    }
    let prefix = out_dir_rel.trim().trim_end_matches('/').replace('\\', "/");
    Ok(names.into_iter().map(|n| format!("{prefix}/{n}")).collect())
}

/// 抽帧输出目录：同一条视频固定一个位置，重抽即覆盖。
pub fn frames_dir_for(video_rel: &str) -> String {
    let stem: String = video_rel
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("video")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    format!(".laji/media/frames/{stem}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_dir_is_stable_and_path_safe() {
        let a = frames_dir_for("assets/clip one.mp4");
        let b = frames_dir_for("assets/clip one.mp4");
        assert_eq!(a, b);
        assert_eq!(a, ".laji/media/frames/clip_one_mp4");
        assert!(!a.contains('\\'));
    }

    #[test]
    fn duration_parsing_handles_ffmpeg_format() {
        // 与 `Duration: 00:00:12.34, start: ...` 同形。
        let stderr = "  Duration: 00:01:05.20, start: 0.000000, bitrate: 1234 kb/s";
        let idx = stderr.find("Duration:").unwrap();
        let rest = &stderr[idx + "Duration:".len()..];
        let hms = rest.trim_start().split(',').next().unwrap().trim();
        let mut parts = hms.split(':');
        let h: f64 = parts.next().unwrap().trim().parse().unwrap();
        let m: f64 = parts.next().unwrap().trim().parse().unwrap();
        let s: f64 = parts.next().unwrap().trim().parse().unwrap();
        assert!((h * 3600.0 + m * 60.0 + s - 65.2).abs() < 1e-6);
    }

    #[test]
    fn missing_explicit_ffmpeg_is_not_silently_ignored() {
        assert!(resolve_ffmpeg("C:/definitely/not/here/ffmpeg.exe").is_none());
    }
}
