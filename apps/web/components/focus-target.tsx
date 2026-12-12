"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * OM8: an email or push link opens a review "to reply". On arrival, scroll to the element matching `selector` (the reply text box)
 * or, when there is none, `fallback` (the card itself, which has tabIndex -1), and put the keyboard focus there, once. Never aim it
 * at a button: one stray Enter would post, publish, retry or spend AI credit. Renders nothing; a page mounts it only when the link
 * asked for it.
 */
export function FocusTarget({ selector, fallback }: { selector: string; fallback: string }) {
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>(fallback);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.focus({ preventScroll: true });
  }, [selector, fallback]);
  return null;
}

/**
 * Home is already streaming when it learns it has no card for a link's review, so it cannot answer with a server redirect (that
 * ends the stream with an error). It renders this instead, which moves the browser on to the same review on Reviews.
 */
export function GoTo({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => router.replace(href), [router, href]);
  return null;
}
