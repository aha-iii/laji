import { createContext, useContext } from "react";

/** Laji is the only interaction skin (vertical activity stream). */
export type UiStyle = "laji";

export const DEFAULT_UI_STYLE: UiStyle = "laji";

const UiStyleContext = createContext<UiStyle>(DEFAULT_UI_STYLE);

export const UiStyleProvider = UiStyleContext.Provider;

export function useUiStyle(): UiStyle {
  return useContext(UiStyleContext);
}

/** Vertical step stream (read → edit → shell). */
export function usesActivityStream(_style: UiStyle = DEFAULT_UI_STYLE): boolean {
  return true;
}
