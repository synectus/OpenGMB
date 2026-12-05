"use client";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { FIX_HREF, FIX_MESSAGE, failureProblem, fixAllowed, isLinkFix, type FixKind, type ProblemContext } from "../lib/failure-labels";
import { useProblemText } from "./use-problem-text";
import { useGranted } from "./viewer-can";
import { buttonClass, secondaryButtonClass } from "./ui";

type Handlers = { onRetry?: () => void; onAlsoRetry?: () => void; onRemove?: () => void; onEdit?: () => void; busy?: boolean };
type Props = Handlers & { tone?: "bad" | "warn"; className?: string } & (
    | { code: string; ctx?: ProblemContext; text?: never; fix?: never }
    | { text: string; fix: FixKind | null; code?: never; ctx?: never }
  );

const TONE = {
  bad: "border-bad-border bg-bad-bg text-bad",
  warn: "border-warn-border bg-warn-bg text-warn",
} as const;

/** The one sentence the owner reads, in their language, with the one button that fixes it. A code with no sentence says "Something went wrong" and keeps the code behind "Details". */
export function ProblemNotice(props: Props) {
  const t = useTranslations("problems");
  const textOf = useProblemText();
  const granted = useGranted();
  const { tone = "bad", className = "", busy = false } = props;
  const problem = props.code !== undefined ? failureProblem(props.code, props.ctx) : null;
  const text = problem ? textOf(problem) : props.text!;
  const fix = problem ? problem.fix : props.fix!;
  const allowed = fix ? fixAllowed(fix, granted) : false;
  const label = fix && allowed ? t(`fix.${FIX_MESSAGE[fix]}` as never) : null;
  const askText = fix && !allowed ? t(`ask.${FIX_MESSAGE[fix]}` as never) : null;
  const onClick = fix === "retry" ? props.onRetry : fix === "remove_from_queue" ? props.onRemove : fix === "edit" ? props.onEdit : undefined;
  const href = fix ? FIX_HREF[fix] : undefined;
  const primary = fix === "retry" || fix === "remove_from_queue";
  const cls = primary ? buttonClass : secondaryButtonClass;
  return (
    <div role="alert" className={`flex flex-col gap-2 rounded-control border px-3 py-2 text-sm ${TONE[tone]} ${className}`}>
      <p>{text}</p>
      {askText && <p>{askText}</p>}
      {label && href && (
        <Link href={href} className={`${cls} self-start`}>
          {label}
        </Link>
      )}
      {isLinkFix(fix) && props.onAlsoRetry && (
        <button type="button" className="self-start text-sm font-semibold underline disabled:opacity-50" disabled={busy} onClick={props.onAlsoRetry}>
          {t("fix.retry")}
        </button>
      )}
      {label && !href && onClick && (
        <button type="button" className={`${cls} self-start`} disabled={busy} onClick={onClick}>
          {label}
        </button>
      )}
      {problem?.unknownCode && (
        <details className="text-[13px]">
          <summary className="cursor-pointer">{t("details")}</summary>
          <p className="font-mono">{t("ref", { code: problem.unknownCode })}</p>
        </details>
      )}
    </div>
  );
}
