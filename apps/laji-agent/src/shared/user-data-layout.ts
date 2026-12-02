/** On-disk layout under Electron `app.getPath("userData")` (e.g. `%APPDATA%\\Laji`). */

export const USER_DIR_NAME = "User";
export const SETTINGS_FILE_NAME = "settings.json";
export const APP_STATE_FILE_NAME = "state.json";

export const SECRETS_FILE_NAME = "secrets.bin";
export const USAGE_FILE_NAME = "usage.json";
/** 自动任务列表。引擎侧 SQLite 接入前，桌面进程用这个文件保住重启。 */
export const SCHEDULED_JOBS_FILE_NAME = "scheduled-jobs.json";

export const LOGS_DIR_NAME = "logs";
/** Electron main-process rolling log (VS Code–style naming). */
export const MAIN_LOG_FILE_NAME = "main.log";
/** @deprecated Renamed to {@link MAIN_LOG_FILE_NAME}; migrated on startup. */
export const LEGACY_MAIN_LOG_FILE_NAME = "desktop.log";
export const WORKBENCH_DIR_NAME = "workbench";
/** Built-in workspace for desktop-pet asks (`laji-agent://ask?from=pet`), kept off the user's project. */
export const PET_SPACE_DIR_NAME = "Pet";
/** Root of the creative-mode (studio skin) workspaces; created on demand, never picked by the user. */
export const STUDIO_SPACE_DIR_NAME = "Studio";
export const TIMELINE_CACHE_DIR_NAME = "timeline-cache";
