//! 人机审批决定（领域类型）：gRPC `ApproveTool` 与 Loop 等待方共用。

/// 用户对一次审批的决定。工具审批常用 Approve/Deny/EditArguments；Plan 审批可带 `Edit` 计划正文。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum ApprovalDecision {
    Approve,
    Deny,
    /// Plan 审批：用户修改后的计划正文。
    Edit {
        plan: String,
    },
    /// 工具审批：用户修改后的 arguments JSON（如部分 hunk 被 Reject）。
    EditArguments {
        arguments_json: String,
    },
    /// Questions 卡片：`question_answer` / `question_skipped`。
    QuestionAnswer {
        answer: String,
        skipped: bool,
    },
}

impl ApprovalDecision {
    /// `ApproveToolRequest{approved, edited_plan, edited_arguments_json, question_*}` → 决定。
    pub fn from_request(
        approved: bool,
        edited_plan: &str,
        edited_arguments_json: &str,
        question_answer: &str,
        question_skipped: bool,
    ) -> Self {
        if question_skipped {
            return Self::QuestionAnswer {
                answer: String::new(),
                skipped: true,
            };
        }
        if !question_answer.trim().is_empty() {
            return Self::QuestionAnswer {
                answer: question_answer.to_string(),
                skipped: false,
            };
        }
        if !approved {
            return Self::Deny;
        }
        if !edited_plan.trim().is_empty() {
            return Self::Edit {
                plan: edited_plan.to_string(),
            };
        }
        if !edited_arguments_json.trim().is_empty() {
            return Self::EditArguments {
                arguments_json: edited_arguments_json.to_string(),
            };
        }
        Self::Approve
    }

    /// 工具审批只关心放行与否：`Edit*` / 已作答的 QuestionAnswer 视为放行。
    pub fn is_approved(&self) -> bool {
        !matches!(self, Self::Deny)
    }
}
