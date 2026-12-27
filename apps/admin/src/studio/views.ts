import { lazy, type ComponentType } from "react";
import type { StudioViews } from "./StudioApp.tsx";
import { OverviewView } from "./views/OverviewView.tsx";
import { UnavailableView } from "./UnavailableView.tsx";

// Overview opens by default. Other screens fetch their code only when visited.
export const viewLoaders = {
  overview: async () => OverviewView,
  reviews: async () => (await import("./views/ReviewsView.tsx")).ReviewsView,
  widgets: async () => (await import("./views/WidgetsView.tsx")).WidgetsView,
  collect: async () => (await import("./views/CollectView.tsx")).CollectView,
  cro: async () => (await import("./views/CroView.tsx")).CroView,
  catalog: async () => (await import("./views/CatalogView.tsx")).CatalogView,
  analytics: async () => (await import("./views/AnalyticsView.tsx")).AnalyticsView,
  activity: async () => (await import("./views/ActivityView.tsx")).ActivityView,
  settings: async () => (await import("./views/SettingsView.tsx")).SettingsView,
} satisfies Record<keyof StudioViews, () => Promise<ComponentType>>;

export function deferredView(load: () => Promise<ComponentType>) {
  return lazy(async () => ({ default: await load().catch(() => UnavailableView) }));
}

export const STUDIO_VIEWS: StudioViews = {
  overview: OverviewView,
  reviews: deferredView(viewLoaders.reviews),
  widgets: deferredView(viewLoaders.widgets),
  collect: deferredView(viewLoaders.collect),
  cro: deferredView(viewLoaders.cro),
  catalog: deferredView(viewLoaders.catalog),
  analytics: deferredView(viewLoaders.analytics),
  activity: deferredView(viewLoaders.activity),
  settings: deferredView(viewLoaders.settings),
};
