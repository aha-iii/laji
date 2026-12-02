//! 领域模型：对话消息与 Run 元数据。

pub mod approval;
pub mod expert;
pub mod handoff;
pub mod hint;
pub mod intent;
pub mod media;
pub mod memory_entry;
pub mod message;
pub mod run;
pub mod run_command;
pub mod run_phase;
pub mod session_episode;
pub mod session_memory;
pub mod system_prompt;
pub mod tool_surface;

pub use expert::ExpertSelection;
pub use handoff::{HandoffFact, HandoffPack};
pub use hint::{HintDecisions, TodosHintDecision};
pub use intent::{IntentRouteDecision, IntentRouteInput, IntentRouteTier, QueryIntent};
pub use media::{
    ArchiveFormat, MediaBundle, MediaHint, MediaKind, MediaLimits, MediaRejectReason,
    MediaRejection, MediaSource, ResolvedImage, ToolMediaOutcome, ToolMediaSource,
    VisionFallbackMode,
};
pub use memory_entry::{
    MemoryEntry, MemorySource, MemoryWriteOutcome, MemoryWriteRequest, GLOBAL_WORKSPACE_ID,
};
pub use message::{ChatMessage, ContentPart, ImageSource, Role, ToolCallRecord};
pub use run::{RunBudget, RunRecord, RunStatus, StoredRunEvent};
pub use run_command::RunCommand;
pub use run_phase::RunPhase;
pub use session_episode::{SessionCoverageRef, SessionEpisodeCommit};
pub use session_memory::WorkspaceSessionSummary;
pub use system_prompt::{
    ContributorTrust, PromptProfileId, SectionSlot, StaticPromptOptions, SystemPromptInput,
};
pub use tool_surface::{ToolSurface, COMPANION_TOOL_NAMES};
