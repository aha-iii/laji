import hljs from "highlight.js/lib/core";

import { useMarkdownLabels } from "../../labels-context";
import { escapeHtml } from "../pipeline";
import { basename, languageFromPath, type CitationFence } from "../parse-citation";
import type { CitationRichBlock, RichContentRenderProps } from "../types";
import { FileTypeIcon } from "./FileTypeIcon";
import { RichCopyButton } from "./RichCopyButton";

/** Workspace code citation — filename + line range header. */
export function CitationCodeBlockView({
  block,
  onOpenFile,
}: RichContentRenderProps<CitationRichBlock>) {
  const labels = useMarkdownLabels();
  const cite: CitationFence = block;
  const language = languageFromPath(cite.filePath);
  const known = hljs.getLanguage(language) !== undefined;
  const body = known
    ? hljs.highlight(block.text, { language, ignoreIllegals: true }).value
    : escapeHtml(block.text);
  const fileName = basename(cite.filePath);
  const lineLabel = labels.lines(cite.startLine, cite.endLine);

  const openFile = () => {
    onOpenFile?.(cite.filePath, cite.startLine, cite.endLine, "file");
  };

  return (
    <div className="code-block rc-code rc-citation">
      <div className="rc-code-head">
        <div className="rc-code-head-left">
          <FileTypeIcon path={cite.filePath} />
          <button type="button" className="rc-code-file" title={cite.filePath} onClick={openFile}>
            {fileName}
          </button>
          <span className="rc-code-lines">{lineLabel}</span>
        </div>
        <RichCopyButton text={block.text} className="rc-card-copy rc-code-head-copy" />
      </div>
      <pre className="rc-code-body">
        <code
          className={known ? `hljs language-${language}` : undefined}
          dangerouslySetInnerHTML={{ __html: body }}
        />
      </pre>
    </div>
  );
}
