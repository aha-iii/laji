//! HostRuntime smoke：进程内 boot + ping（隔离数据目录；关闭 index 避免 reqwest::blocking）。

use laji_core::AgentConfigFile;
use laji_host::{BootOptions, HostRuntime};

#[test]
fn host_ping_after_boot() {
    let tmp = tempfile::tempdir().expect("tmpdir");
    std::env::set_var("LAJI_DATA_DIR", tmp.path());
    std::env::remove_var("XDG_RUNTIME_DIR");

    let mut config = AgentConfigFile::default();
    config.index.enabled = false;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let host = rt
        .block_on(HostRuntime::boot(BootOptions {
            config: Some(config),
        }))
        .expect("boot host");
    let pong = host.ping();
    assert!(!pong.version.is_empty(), "version must be set");
    assert_eq!(pong.socket_path, "in-process");
    rt.block_on(host.shutdown());
    drop(rt);
}
