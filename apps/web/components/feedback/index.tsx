import { MessageSquarePlus } from "lucide-react";
import { useTranslations } from "next-intl";

/** Community edition: reports go to the project's GitHub issues. Same export name as the hosted component. */
export function FeedbackButton() {
  const t = useTranslations("shell.feedback");
  return (
    <a
      href="https://github.com/synectus/OpenGMB/issues"
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t("githubLabel")}
      title={t("githubLabel")}
      className="inline-flex size-[38px] items-center justify-center rounded-control border border-border bg-card text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <MessageSquarePlus aria-hidden className="size-[18px]" />
    </a>
  );
}
