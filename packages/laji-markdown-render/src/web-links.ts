import { createContext } from "react";

/** The host may open ordinary Markdown web links inside its own UI. */
export const MarkdownWebLinksContext = createContext<((url: string) => void) | null>(null);
