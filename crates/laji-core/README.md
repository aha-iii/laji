# laji-core

领域类型与 **Port traits**（`Tool` / `ModelClient` / `SessionStore` / `PolicyEngine`）。

- 无 IO、无 gRPC、无 SQL
- 上层 adapter crate 实现 ports；runtime 只依赖 traits

见 [ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
