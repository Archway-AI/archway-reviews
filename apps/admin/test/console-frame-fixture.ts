/** A made-up Console answer for one organization with one store. */
export const CONSOLE_URL = "https://console.example.test";

export const FRAME_ANSWER = {
  schema: "archway.console-frame.v1",
  org: { id: "org_fieldwork", name: "Fieldwork Group", role: "owner" },
  otherOrgs: [],
  apps: [
    {
      slug: "reviews",
      name: "Reviews",
      url: "https://reviews.example.test",
      group: "engage",
      storeScope: "required",
      storeIds: ["store_1"],
    },
  ],
  stores: [{ id: "store_1", name: "Fieldwork Goods", host: "shopify" }],
  attention: { total: 0, byApp: {}, incomplete: ["reviews"] },
  links: {
    home: "/",
    stores: "/stores",
    attention: "/",
    people: null,
    orgSettings: "/settings",
    mySettings: "/account",
  },
} as const;
