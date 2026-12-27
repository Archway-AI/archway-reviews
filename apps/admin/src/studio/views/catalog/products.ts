import { useResource, useStudio } from "../../runtime.tsx";
export function useCatalogProducts() {
  const { client } = useStudio();
  return useResource("listProducts:50", () => client.listProducts({ limit: 50 }));
}

export function catalogName(products: ReturnType<typeof useCatalogProducts>, id: string) {
  return products.status === "ready" ? products.data.find((p) => p.productId === id)?.name : null;
}
