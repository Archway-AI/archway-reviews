import { Fragment } from "react";
import { Badge, Button } from "@archwayai/ui";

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
  const next = progress.steps.find(
    (step) =>
      !step.done && step.route && !(props.hideSettingsRoutes && step.route.route === "settings"),
  );

  return (
    <SectionCard
      title="Finish setup"
      badge={
        <span
          role="progressbar"
          aria-valuenow={progress.completed}
          aria-valuemax={progress.total}
          aria-label={progress.complete ? "All set" : "Setup progress"}
          className="text-[0.8125rem] leading-[1.125rem] text-ds-muted"
        >
          {progress.completed} of {progress.total} done
        </span>
      }
    >
      <ol className="min-w-0 divide-y divide-ds-line border-t border-ds-line">
        {progress.steps.map((step) => {
          const route =
            !step.done &&
            step.route &&
            !(props.hideSettingsRoutes && step.route.route === "settings")
              ? step.route
              : null;
          return (
            <Fragment key={step.id}>
              <li
                data-step={step.id}
                data-done={step.done ? "true" : "false"}
                className="flex min-w-0 flex-wrap items-start justify-between gap-3 py-3"
              >
                <div className="flex min-w-0 basis-80 grow items-start gap-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-ds-foreground">
                      {props.hideSettingsRoutes && step.id === "theme_blocks"
                        ? "Add the review block"
                        : step.title}
                      <span className="sr-only">{step.done ? " (done)" : " (not done)"}</span>
                    </p>
                    {step.done && step.id !== "app_embed" ? null : (
                      <p className="mt-0.5 text-[0.8125rem] leading-[1.125rem] text-ds-muted [overflow-wrap:anywhere]">
                        {step.description}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-x-4">
                      {!step.done
                        ? step.links.map((link) => (
                            <a
                              key={`${link.label}:${link.href}`}
                              href={link.href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[13px] leading-[18px] font-medium text-ds-foreground hover:underline"
                            >
                              {props.hideSettingsRoutes &&
                              step.id === "theme_blocks" &&
                              link.label === "Add reviews section"
                                ? "Open theme editor"
                                : link.label}
                              <span className="sr-only"> (opens in a new tab)</span>
                            </a>
                          ))
                        : null}
                    </div>
                  </div>
                </div>
                <div className="flex max-w-full flex-wrap items-center justify-end gap-2 ml-auto">
                  {step.done ? <Badge tone="ok">Done</Badge> : null}{" "}
                  {step.manual ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-ds-muted"
                      onClick={() => props.onToggleManual(step.id as ManualSetupStep, !step.done)}
                    >
                      {step.done
                        ? "Mark as not done"
                        : props.hideSettingsRoutes
                          ? "Mark done"
                          : "Mark as done"}
                    </Button>
                  ) : null}
                  {route ? (
                    <Button
                      size="sm"
                      variant={next === step ? "primary" : "secondary"}
                      onClick={() => props.onOpenRoute(route)}
                    >
                      {route.tab === "queue" ? "Review" : routeLabel(route)}
                    </Button>
                  ) : null}
                </div>
              </li>
            </Fragment>
          );
        })}
      </ol>
      {props.hideSettingsRoutes ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => props.onOpenRoute({ route: "catalog", tab: "importers" })}
        >
          Import your existing reviews
        </Button>
      ) : null}
    </SectionCard>
  );
}

export function SetupChecklist(props: { readonly variant: "overview" | "settings" }) {
  const { setup, session, confirmedSteps, setStepConfirmed, navigate } = useStudio();
  return (
    <ResourceView resource={setup} label="setup progress">
      {(status) => {
        const progress = setupProgress(status, confirmedSteps, session.shopifyApiKey);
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
