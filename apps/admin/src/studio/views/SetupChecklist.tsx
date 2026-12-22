import { Badge, Button } from "@archwayai/ui";
import { CheckCircle2, Circle } from "lucide-react";
import { STUDIO_ROUTES } from "../routes.ts";
import { ResourceView, SectionCard } from "../ui.tsx";
import { useStudio } from "../runtime.tsx";
import {
  type ManualSetupStep,
  setupProgress,
  type SetupProgress,
  type SetupStep,
} from "../setup.ts";

type StepRoute = NonNullable<SetupStep["route"]>;

function routeLabel(target: StepRoute): string {
  const route = STUDIO_ROUTES[target.route];
  const tab = route.tabs.find((candidate) => candidate.id === target.tab);
  return tab?.label ?? route.label;
}

export function SetupChecklistCard(props: {
  readonly progress: SetupProgress;
  readonly onToggleManual: (step: ManualSetupStep, done: boolean) => void;
  readonly onOpenRoute: (target: StepRoute) => void;
  /** Hides "Go to" buttons that point back at the Settings page that already shows the card. */
  readonly hideSettingsRoutes?: boolean;
}) {
  const { progress } = props;
  const percent = Math.round((progress.completed / progress.total) * 100);
  const remaining = progress.total - progress.completed;
  return (
    <SectionCard
      title="Finish setup"
      {...(remaining > 0
        ? { description: `${remaining} ${remaining === 1 ? "step" : "steps"} left.` }
        : {})}
      badge={progress.complete ? <Badge tone="ok">All set</Badge> : undefined}
    >
      <div className="min-w-0 space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="font-medium tabular-nums text-ds-foreground">
            {progress.completed} of {progress.total} done
          </span>
          {progress.complete ? <span className="text-ds-success">Ready to go.</span> : null}
        </div>
        <div
          role="progressbar"
          aria-label="Setup progress"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.completed}
          className="h-1.5 w-full overflow-hidden rounded-full bg-ds-subtle"
        >
          <div className="h-full rounded-full bg-ds-accent" style={{ width: `${percent}%` }} />
        </div>
      </div>
      <ol className="min-w-0 divide-y divide-ds-line border-t border-ds-line">
        {progress.steps.map((step) => {
          const route =
            !step.done &&
            step.route &&
            !(props.hideSettingsRoutes && step.route.route === "settings")
              ? step.route
              : null;
          return (
            <li
              key={step.id}
              data-step={step.id}
              data-done={step.done ? "true" : "false"}
              className={`flex min-w-0 flex-wrap items-start justify-between gap-3 py-3 ${step.done ? "opacity-75" : ""}`}
            >
              <div className="flex min-w-0 grow basis-60 items-start gap-2.5">
                {step.done ? (
                  <CheckCircle2
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-ds-success"
                  />
                ) : (
                  <Circle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ds-dim" />
                )}
                <div className="min-w-0 flex-1">
                  <p
                    className={`text-sm font-medium ${step.done ? "text-ds-muted" : "text-ds-foreground"}`}
                  >
                    {step.title}
                    <span className="sr-only">{step.done ? " (done)" : " (not done)"}</span>
                  </p>
                  {step.done ? null : (
                    <p className="mt-0.5 text-sm text-ds-muted [overflow-wrap:anywhere]">
                      {step.description}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-6 sm:pl-0">
                {!step.done
                  ? step.links.map((link) => (
                      <a
                        key={`${link.label}:${link.href}`}
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1 text-sm font-medium text-ds-foreground hover:bg-ds-subtle"
                      >
                        {link.label}
                        <span className="sr-only"> (opens in a new tab)</span>
                      </a>
                    ))
                  : null}
                {step.manual ? (
                  <Button
                    size="sm"
                    variant={step.done ? "ghost" : "secondary"}
                    onClick={() => props.onToggleManual(step.id as ManualSetupStep, !step.done)}
                  >
                    {step.done ? "Mark as not done" : "Mark as done"}
                  </Button>
                ) : null}
                {route ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="px-0"
                    onClick={() => props.onOpenRoute(route)}
                  >
                    Go to {routeLabel(route)}
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </SectionCard>
  );
}

export function SetupChecklist(props: { readonly variant: "overview" | "settings" }) {
  const { setup, session, confirmedSteps, setStepConfirmed, navigate } = useStudio();
  return (
    <ResourceView resource={setup} label="setup progress">
      {(status) => {
        const progress = setupProgress(
          status,
          confirmedSteps,
          session.shopifyApiKey,
          session.publicApiUrl,
        );
        if (props.variant === "overview" && progress.complete) return null;
        return (
          <SetupChecklistCard
            progress={progress}
            hideSettingsRoutes={props.variant === "settings"}
            onToggleManual={setStepConfirmed}
            onOpenRoute={(target) => navigate(target.route, { tab: target.tab ?? null })}
          />
        );
      }}
    </ResourceView>
  );
}
