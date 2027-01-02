import { Button } from "@archwayai/ui";
import type { AdminSetupStatus } from "../../client.ts";
import { useStudio } from "../runtime.tsx";
import { CopyField, SectionCard } from "../ui.tsx";
import { EnvironmentHint, PlaygroundLink } from "./install.tsx";

/** Below this many published reviews, bringing old reviews over is the fastest win. */
export const FEW_REVIEWS = 10;

/**
 * The first things a store outside Shopify needs: its widget key, the install code and the
 * importer. Shopify stores get the key and the script through the theme app embed instead.
 */
export function QuickLinksCard(props: {
  readonly status: AdminSetupStatus;
  readonly showImport: boolean;
}) {
  const { session, navigate } = useStudio();
  if (props.status.host.kind === "shopify" || session.shopifyEmbedded) return null;
  const publicKey = props.status.publicKey ?? session.publicKey;
  return (
    <SectionCard
      title="Quick links"
      description="What a store on its own site needs to show reviews."
    >
      <div data-quick-links="" className="min-w-0 space-y-4">
        {publicKey ? <CopyField label="Public widget key" value={publicKey} /> : null}
        <EnvironmentHint apiUrl={session.widgetApiUrl} publicKey={publicKey} />
        <div className="flex min-w-0 flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => navigate("widgets", { tab: "install" })}
          >
            Add widgets to your store
          </Button>
          {props.showImport ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => navigate("catalog", { tab: "importers" })}
            >
              Import a CSV from Judge.me, Okendo or Yotpo
            </Button>
          ) : null}
        </div>
        <PlaygroundLink
          playgroundUrl={session.playgroundUrl}
          apiUrl={session.widgetApiUrl}
          publicKey={publicKey}
        />
      </div>
    </SectionCard>
  );
}
