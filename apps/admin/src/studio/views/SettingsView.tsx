import { Page, PageHeader, RouteTabs } from "../ui.tsx";
import { BillingPanel } from "./settings/BillingPanel.tsx";
import { ConfigPanel } from "./settings/ConfigPanel.tsx";
import { IntegrationsPanel } from "./settings/IntegrationsPanel.tsx";
import { ModerationPanel } from "./settings/ModerationPanel.tsx";
import { SetupPanel } from "./settings/SetupPanel.tsx";

export function SettingsView() {
  return (
    <Page>
      <PageHeader
        title="Settings"
        description="Connect your storefront, set your moderation policy, and manage integrations and billing."
      />
      <RouteTabs
        panels={{
          setup: <SetupPanel />,
          moderation: <ModerationPanel />,
          integrations: <IntegrationsPanel />,
          billing: <BillingPanel />,
          config: <ConfigPanel />,
        }}
      />
    </Page>
  );
}
