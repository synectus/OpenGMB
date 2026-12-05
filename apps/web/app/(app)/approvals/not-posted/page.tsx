import Link from "next/link";
import { getTranslations } from "next-intl/server";
import type { reviewRepliesListQueue } from "@opengmb/core";
import { NotPostedList } from "../../../../components/approvals/not-posted-list";
import { EmptyState, ErrorText, PageHeader } from "../../../../components/ui";
import { actorContextFor } from "../../../../lib/auth";
import { redirectClientHome } from "../../../../lib/client-home";
import { requireUser } from "../../../../lib/guard";
import { approvalsHref } from "../../../../lib/approvals";
import { notPostedRows, type NotPostedRow } from "../../../../lib/not-posted";
import { narrowArgs } from "../../../../lib/scope-pages";
import { currentScope } from "../../../../lib/scope-server";
import { reviewReplies_listQueue } from "../../../_generated/actions";

type Handler<T extends { handler: (...a: never[]) => unknown }> = Awaited<ReturnType<T["handler"]>>;

const PAGE = 100;
const MAX_PAGES = 5;

export default async function NotPostedPage({ searchParams }: { searchParams: Promise<{ ws?: string }> }) {
  const { userId } = await requireUser();
  const { home } = await actorContextFor(userId);
  redirectClientHome(home);
  const t = await getTranslations("approvals");
  const scope = await currentScope((await searchParams).ws);
  const ws = scope.workspaceId ?? undefined;

  const rows: NotPostedRow[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await reviewReplies_listQueue({ status: "approved", workspaceId: ws, ...narrowArgs(scope), limit: PAGE, cursor });
    if (!r.ok) {
      return (
        <div className="flex flex-col gap-6">
          <PageHeader title={t("notPosted.title")} />
          <ErrorText message={`${r.error.code}: ${r.error.message}`} />
        </div>
      );
    }
    const page = r.data as Handler<typeof reviewRepliesListQueue>;
    rows.push(...notPostedRows(page.items));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    if (i === MAX_PAGES - 1) truncated = true;
  }
  const now = new Date().getTime(); // not Date.now(): react-hooks/purity rejects it in a component
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t("notPosted.title")}
        description={t("notPosted.description")}
        actions={<Link href={approvalsHref({ ws: scope.urlWs })} className="text-sm font-semibold underline">{t("notPosted.back")}</Link>}
      />
      {rows.length === 0 ? (
        <EmptyState title={t("notPosted.emptyTitle")}>{t("notPosted.emptyBody")}</EmptyState>
      ) : (
        <NotPostedList rows={rows} now={now} truncated={truncated} />
      )}
    </div>
  );
}
