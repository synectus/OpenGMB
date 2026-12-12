import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import type { ReactNode } from "react";
import { MESSAGE_SETS, narrowMessages, pickMessages, type MessageSet } from "../messages/client";

/**
 * Sends the browser the namespaces of one set (messages/client.ts) for the subtree below it. The
 * inner provider REPLACES the outer messages, so the set is the full list for the subtree. Put it
 * in the layout of the route (or the page when the route has no folder of its own). `only` keeps just the listed top-level keys of a
 * namespace (lib/client-messages.test.ts checks that every key the route's components read is listed).
 */
export async function ClientMessages({ set, only, children }: { set: MessageSet; only?: Record<string, readonly string[]>; children: ReactNode }) {
  const picked = pickMessages(await getMessages(), MESSAGE_SETS[set]);
  return (
    <NextIntlClientProvider messages={only ? narrowMessages(picked, only) : picked}>
      {children}
    </NextIntlClientProvider>
  );
}
