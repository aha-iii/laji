// 安装进度浮层的全局挂载点：任务状态在 `../install-job-store` 里跨菜单常驻，
// 这里把弹框和右下角卡片画出来。挂在 App 根部，切到任何菜单都不消失。
//
// 同时装多个插件时：弹框只画正在聚焦的那一条，其余排进右下角的卡片栈
// （每个任务一张，点「查看进度」可以把它换到弹框里）。
import { PluginInstallDialog, PluginInstallToast } from "./PluginInstallDialog";
import { dismissInstallJob, expandInstallJob, minimizeInstallJob, useInstallJob } from "../install-job-store";
import { invoke } from "../bridge";

export function InstallJobOverlays() {
  const { jobs, openId } = useInstallJob();
  const openJob = openId === null ? undefined : jobs.find((j) => j.id === openId);
  // `done` 的收进卡片：「装好了」不需要再占一块弹框。
  const dialogJob = openJob !== undefined && !openJob.dismissed && openJob.phase !== "done" ? openJob : undefined;
  const toasts = jobs.filter((j) => !j.dismissed && j.id !== dialogJob?.id);
  if (dialogJob === undefined && toasts.length === 0) return null;

  const restart = () => void invoke("app:relaunch", {});

  return (
    <>
      {dialogJob !== undefined ? (
        <PluginInstallDialog
          job={dialogJob}
          onMinimize={() => minimizeInstallJob(dialogJob.id)}
          onClose={() => dismissInstallJob(dialogJob.id)}
          onRestart={restart}
        />
      ) : null}

      {toasts.length > 0 ? (
        <div className="nd-install-toast-stack">
          {toasts.map((job) => (
            <PluginInstallToast
              key={job.id}
              job={job}
              onExpand={() => expandInstallJob(job.id)}
              onRestart={restart}
              onDismiss={() => dismissInstallJob(job.id)}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}
