"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

const MAX_REFRESHES = 60;

/** While `waiting`, reloads the server-rendered page every 2 s, at most 60 times. Returns true once it gave up. */
export function usePollWhile(waiting: boolean): boolean {
  const router = useRouter();
  const [polls, setPolls] = useState(0);
  useEffect(() => {
    if (!waiting || polls >= MAX_REFRESHES) return;
    const id = setTimeout(() => {
      setPolls((n) => n + 1);
      router.refresh();
    }, 2000);
    return () => clearTimeout(id);
  }, [waiting, polls, router]);
  return polls >= MAX_REFRESHES;
}
