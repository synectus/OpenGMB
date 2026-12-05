import type { ReactNode } from "react";

export const WELCOME_STEPS = ["kind", "connect", "import", "style", "reply", "first"] as const;
export type WelcomeStep = (typeof WELCOME_STEPS)[number];

/** One screen of the first run: where you are, a heading and the one thing to do. */
export function StepFrame({
  progress,
  names,
  step,
  title,
  intro,
  children,
}: {
  progress: string;
  names: Record<WelcomeStep, string>;
  step: WelcomeStep;
  title: string;
  intro?: string;
  children: ReactNode;
}) {
  const at = WELCOME_STEPS.indexOf(step);
  return (
    <section aria-labelledby="welcome-h" className="flex flex-col gap-5 rounded-panel border border-border bg-card p-(--panel-p) shadow-card">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-semibold text-muted-foreground">
          {progress} · {names[step]}
        </p>
        <ol aria-hidden className="flex gap-1.5">
          {WELCOME_STEPS.map((s, i) => (
            <li key={s} className={`h-1.5 flex-1 rounded-full ${i <= at ? "bg-primary" : "bg-muted"}`} />
          ))}
        </ol>
      </div>
      <div className="flex flex-col gap-1.5">
        <h2 id="welcome-h" className="font-display text-xl font-bold text-foreground">
          {title}
        </h2>
        {intro ? <p className="text-sm text-muted-foreground">{intro}</p> : null}
      </div>
      {children}
    </section>
  );
}
