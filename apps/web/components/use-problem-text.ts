import { useTranslations } from "next-intl";
import { problemText, type Problem } from "../lib/failure-labels";

/** The sentence of a problem in the reader's language. A plain hook (no "use client"), so server and client components both call it. */
export function useProblemText() {
  const t = useTranslations("problems");
  const tc = useTranslations("common");
  return (p: Problem) =>
    problemText(p, (x, params) => (x.ai ? tc(`aiBlock.${x.key}` as never) : t(`codes.${x.key}` as never, params as never)));
}
