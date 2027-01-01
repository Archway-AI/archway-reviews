import { activeTab } from "../routes.ts";
import { useStudio } from "../runtime.tsx";
import { Page, PageHeader, RouteTabs } from "../ui.tsx";
import { BillingPanel } from "./settings/BillingPanel.tsx";
import { ConfigPanel } from "./settings/ConfigPanel.tsx";
import { IntegrationsPanel } from "./settings/IntegrationsPanel.tsx";
import { ModerationPanel } from "./settings/ModerationPanel.tsx";
import { PrivacyPanel } from "./settings/PrivacyPanel.tsx";
import { SetupPanel } from "./settings/SetupPanel.tsx";

export function SettingsView() {
  const { session, location } = useStudio();
  return (
    <Page>
      <PageHeader
        title={session.shopifyEmbedded && activeTab(location) === "setup" ? "Setup" : "Settings"}
      />
      <RouteTabs
        panels={{
          setup: <SetupPanel />,
          moderation: <ModerationPanel />,
          integrations: <IntegrationsPanel />,
          billing: <BillingPanel />,
          privacy: <PrivacyPanel />,
          config: <ConfigPanel />,
        }}
      />
    </Page>
  );
}
