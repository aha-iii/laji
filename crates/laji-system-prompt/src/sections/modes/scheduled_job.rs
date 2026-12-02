//! 桌面无人值守定时任务（CreateRun.schedule_job_id）。

pub fn scheduled_job_section(job_id: &str) -> String {
    format!(
        "## Scheduled automation job\n\
This run is an unattended scheduled job (`schedule_job_id`: `{job_id}`). No user is at the keyboard.\n\
- Interactive session tools (`builtin:ask_questions`) are not available.\n\
- Do not pause for confirmation or preference wizards; make reasonable assumptions and state them in the final reply.\n\
- Complete the task with available tools rather than asking the user to choose options."
    )
}
