//! 插件扩展注册表：Loop / ContextPipeline 的唯一扩展入口。

mod context_layer;
mod docker_runtime_backend;
mod k8s_runtime_backend;
mod local_runtime_backend;
mod registry;
mod system_prompt;
mod workspace_copy;

pub use context_layer::FileContextLayer;
pub use docker_runtime_backend::DockerRuntimeBackend;
pub use k8s_runtime_backend::K8sRuntimeBackend;
pub use local_runtime_backend::LocalRuntimeBackend;
pub use registry::ExtensionRegistry;
pub use system_prompt::build_system_prompt_composer;
