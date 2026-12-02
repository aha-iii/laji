fn main() -> Result<(), Box<dyn std::error::Error>> {
    std::env::set_var("PROTOC", protoc_bin_vendored::protoc_bin_path()?);
    let root = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?);
    let proto_root = root.join("../../proto");
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(
            &[
                proto_root.join("laji/agent/v1/event.proto"),
                proto_root.join("laji/agent/v1/session.proto"),
                proto_root.join("laji/agent/v1/daemon.proto"),
            ],
            &[proto_root.clone()],
        )?;
    // proto 在 crate 之外（仓库根 `proto/`），不声明的话改了 proto 不会重跑本脚本，
    // 生成物会悄悄落后于契约（历史上 `shared/protocol.ts` 对不上就是这个原因的一种表现）。
    for f in ["event.proto", "session.proto", "daemon.proto"] {
        println!(
            "cargo:rerun-if-changed={}",
            proto_root.join("laji/agent/v1").join(f).display()
        );
    }
    Ok(())
}
