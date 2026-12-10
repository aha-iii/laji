import type { MarkdownViewProps } from "@laji/markdown-contract";
import { Markdown } from "./Markdown";
import { useT } from "../i18n";

interface Props {
  text: string;
  streaming?: boolean;
  onOpenFile?: MarkdownViewProps["onOpenFile"];
  loadMedia?: (path: string) => Promise<string | null>;
  onOpenExternal?: (url: string) => void;
  onCodeContextMenu?: (e: { language: string; text: string; x: number; y: number }) => void;
}

/** Final answer after the activity stream — flat markdown, no outer card chrome. */
export function AnswerCard({ text, streaming = false, onOpenFile, loadMedia, onOpenExternal, onCodeContextMenu }: Props) {
  const t = useT();
  if (text.trim() === "") return null;
  return (
    <div className="assistant-answer" role="region" aria-label={t("timeline.answer")}>
      <Markdown
        text={text}
        profile="answer"
        streaming={streaming}
        onOpenFile={onOpenFile}
        loadMedia={loadMedia}
        onOpenExternal={onOpenExternal}
        onCodeContextMenu={onCodeContextMenu}
      />
    </div>
  );
}
