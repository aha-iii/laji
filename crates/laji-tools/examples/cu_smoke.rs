//! 手动试一下 `builtin:computer_use`，不用起整个 Laji。
//!
//! ```sh
//! cargo run -p laji-tools --example cu_smoke -- '{"op":"status"}'
//! cargo run -p laji-tools --example cu_smoke -- '{"op":"read","app":"访达"}'
//! cargo run -p laji-tools --example cu_smoke -- '{"op":"write","app":"访达","action":"key","key":"cmd+n"}'
//! ```
//!
//! 参数就是模型的 arguments JSON，原样喂给工具；省得为了验证一个动作起整个 agent。

#[cfg(any(windows, target_os = "macos"))]
use std::path::Path;

#[cfg(any(windows, target_os = "macos"))]
use laji_core::Tool;

#[cfg(any(windows, target_os = "macos"))]
#[tokio::main]
async fn main() {
    // 多个参数按顺序跑，共用同一个会话——这样才能验证「read 拿编号，write 用编号」。
    let mut calls: Vec<String> = std::env::args().skip(1).collect();
    if calls.is_empty() {
        calls.push(r#"{"op":"status"}"#.into());
    }
    let tool = laji_tools::computer_use::ComputerUseTool::new();
    for (i, args) in calls.iter().enumerate() {
        println!("--- [{i}] {args}");
        match tool.invoke(args, Path::new(".")).await {
            Ok(result) => {
                println!("ok={} bytes={}", result.ok, result.output_bytes);
                println!("{}", result.output);
            }
            Err(e) => eprintln!("invoke failed: {e}"),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn main() {
    eprintln!("内置桌面驱动支持 macOS 和 Windows。");
}
