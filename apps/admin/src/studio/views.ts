import type { StudioViews } from "./StudioApp.tsx";
import { ActivityView } from "./views/ActivityView.tsx";
import { AnalyticsView } from "./views/AnalyticsView.tsx";
import { CatalogView } from "./views/CatalogView.tsx";
import { CollectView } from "./views/CollectView.tsx";
import { CroView } from "./views/CroView.tsx";
import { OverviewView } from "./views/OverviewView.tsx";
import { ReviewsView } from "./views/ReviewsView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";
import { WidgetsView } from "./views/WidgetsView.tsx";

export const STUDIO_VIEWS: StudioViews = {
  overview: OverviewView,
  reviews: ReviewsView,
  widgets: WidgetsView,
  collect: CollectView,
  cro: CroView,
  catalog: CatalogView,
  analytics: AnalyticsView,
  activity: ActivityView,
  settings: SettingsView,
};
