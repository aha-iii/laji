//! C ABI for Electron `koffi` / `dlopen`：同进程启动私有 gRPC Host。

use std::ffi::CString;
use std::os::raw::c_char;
use std::sync::{Arc, Mutex};

use crate::serve::{serve_embedded, EmbeddedEndpoint};

struct EmbeddedHandle {
    endpoint: EmbeddedEndpoint,
    shutdown: Arc<tokio::sync::Notify>,
    runtime: Option<tokio::runtime::Runtime>,
    join: Option<tokio::task::JoinHandle<()>>,
}

static EMBEDDED: Mutex<Option<EmbeddedHandle>> = Mutex::new(None);

/// Start in-process host on a dedicated tokio runtime.
/// Returns 0 on success; negative on error. On success, call [`laji_host_endpoint_json`].
#[no_mangle]
pub extern "C" fn laji_host_start() -> i32 {
    let mut slot = match EMBEDDED.lock() {
        Ok(g) => g,
        Err(_) => return -1,
    };
    if slot.is_some() {
        return 0;
    }

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("laji-host")
        .build()
    {
        Ok(rt) => rt,
        Err(_) => return -2,
    };

    let (ep, shutdown, join) = match rt.block_on(serve_embedded()) {
        Ok(v) => v,
        Err(e) => {
            tracing::error!(error = %e, "laji_host_start failed");
            return -3;
        }
    };

    *slot = Some(EmbeddedHandle {
        endpoint: ep,
        shutdown,
        runtime: Some(rt),
        join: Some(join),
    });
    0
}

/// Heap-allocated JSON. Caller frees with [`laji_host_string_free`].
#[no_mangle]
pub extern "C" fn laji_host_endpoint_json() -> *mut c_char {
    let slot = match EMBEDDED.lock() {
        Ok(g) => g,
        Err(_) => return std::ptr::null_mut(),
    };
    let Some(h) = slot.as_ref() else {
        return std::ptr::null_mut();
    };
    match serde_json::to_string(&h.endpoint) {
        Ok(s) => CString::new(s)
            .map(|c| c.into_raw())
            .unwrap_or(std::ptr::null_mut()),
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn laji_host_string_free(ptr: *mut c_char) {
    if ptr.is_null() {
        return;
    }
    unsafe {
        drop(CString::from_raw(ptr));
    }
}

/// Stop embedded host. Idempotent.
#[no_mangle]
pub extern "C" fn laji_host_stop() -> i32 {
    let mut slot = match EMBEDDED.lock() {
        Ok(g) => g,
        Err(_) => return -1,
    };
    let Some(mut h) = slot.take() else {
        return 0;
    };
    h.shutdown.notify_waiters();
    if let Some(join) = h.join.take() {
        if let Some(rt) = h.runtime.as_ref() {
            let _ = rt.block_on(async {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), join).await;
            });
        }
    }
    if let Some(rt) = h.runtime.take() {
        // 不用 `drop(rt)`：多线程 runtime 的 drop 会等阻塞池里的 `spawn_blocking` 跑完。
        // 保留期删除那种活儿（整库扫一遍 runs、逐会话大事务）会让「退出」变成又一次卡死，
        // 而用户遇到卡死的应对就是 taskkill —— 正是我们要除掉的那个环。
        rt.shutdown_timeout(std::time::Duration::from_secs(2));
    }
    0
}
