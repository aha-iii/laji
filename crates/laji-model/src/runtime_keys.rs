//! 运行时 API key 覆盖层：daemon 是 key 的唯一持有者。
//!
//! 客户端（Laji Agent / Laji Code）各自解密本地信封后经 `SetModelKey` 推送，
//! 这里只放内存：不落盘、不进日志、不回写 `config.toml`。
//!
//! 为什么不再用环境变量：
//!  - daemon spawn 的每个工具子进程都会继承 env（crates 内没有 `env_remove` / `env_clear`），
//!    一次 `bash -c env` 就能读到明文；
//!  - env 在进程启动时固定，换 key 必须重启 daemon；
//!  - 谁 spawn daemon 谁注入 —— VS Code 扩展不 spawn，于是永远改不到 key。
//!
//! 解析优先级：本表（profile 名）→ `ModelConfig.api_key`（profile 内联）→ 环境变量。
//! 进程退出后表为空，由之后连上的客户端重新推送。

use std::collections::BTreeMap;
use std::sync::{OnceLock, RwLock};

/// `SetModelKey.model` 为空串时的表键：全局回退，等价旧的 `LAJI_API_KEY`。
const GLOBAL: &str = "";

fn table() -> &'static RwLock<BTreeMap<String, String>> {
    static TABLE: OnceLock<RwLock<BTreeMap<String, String>>> = OnceLock::new();
    TABLE.get_or_init(|| RwLock::new(BTreeMap::new()))
}

fn normalize(scope: &str) -> String {
    scope.trim().to_string()
}

/// 写入；`api_key` 为空串等价于清除。返回写入后该 scope 是否存在。
pub fn set(scope: &str, api_key: &str) -> bool {
    let scope = normalize(scope);
    let key = api_key.trim();
    let mut t = table().write().unwrap_or_else(|e| e.into_inner());
    if key.is_empty() {
        t.remove(&scope);
        false
    } else {
        t.insert(scope, key.to_string());
        true
    }
}

/// 清除；返回本来是否存在。
pub fn clear(scope: &str) -> bool {
    let scope = normalize(scope);
    table()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&scope)
        .is_some()
}

/// profile 名对应的内存 key。
pub fn get(scope: &str) -> Option<String> {
    let scope = normalize(scope);
    table()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&scope)
        .cloned()
}

/// 全局内存 key（profile 未声明 `api_key_env` 时的回退）。
pub fn global() -> Option<String> {
    get(GLOBAL)
}

/// 已设置 key 的 scope（不含值），供 `DescribeModelKeys` 使用。
pub fn scopes() -> Vec<String> {
    table()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .cloned()
        .collect()
}

#[cfg(test)]
pub fn len() -> usize {
    table().read().unwrap_or_else(|e| e.into_inner()).len()
}

/// 清空全表（仅测试：生产靠进程退出回收）。
#[cfg(test)]
pub fn clear_all() {
    table().write().unwrap_or_else(|e| e.into_inner()).clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, MutexGuard};
    /// 表是进程级静态的，Rust 默认并行跑用例 → 用一把锁把断言变成互斥的。
    fn guard() -> MutexGuard<'static, ()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        let m = LOCK.get_or_init(|| Mutex::new(()));
        let g = m.lock().unwrap_or_else(|e| e.into_inner());
        clear_all();
        g
    }

    #[test]
    fn set_get_clear_round_trip() {
        let _g = guard();
        assert_eq!(get("m1"), None);
        assert!(set("m1", "  sk-a  "));
        assert_eq!(get("m1").as_deref(), Some("sk-a"));
        assert!(clear("m1"));
        assert_eq!(get("m1"), None);
        assert!(!clear("m1"));
    }

    #[test]
    fn empty_key_clears_instead_of_storing() {
        let _g = guard();
        assert!(set("m1", "sk-a"));
        assert!(!set("m1", "   "));
        assert_eq!(get("m1"), None);
    }

    #[test]
    fn global_scope_is_the_empty_string() {
        let _g = guard();
        assert!(set("", "sk-global"));
        assert_eq!(global().as_deref(), Some("sk-global"));
        assert_eq!(scopes(), vec![String::new()]);
    }

    #[test]
    fn scopes_lists_without_values() {
        let _g = guard();
        set("b", "sk-b");
        set("a", "sk-a");
        assert_eq!(scopes(), vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn later_write_wins() {
        let _g = guard();
        set("m1", "sk-old");
        set("m1", "sk-new");
        assert_eq!(get("m1").as_deref(), Some("sk-new"));
        assert_eq!(len(), 1);
    }
}
