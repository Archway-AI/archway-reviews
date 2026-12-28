import { Button } from "@archwayai/ui";
import { useStudio } from "../../runtime.tsx";
import { PageHeader } from "../../ui.tsx";

export function ReviewsHeader() {
  const { navigate, session } = useStudio();
  return (
    <PageHeader
      title="Reviews"
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            className="hidden sm:inline-flex"
            onClick={() => navigate("catalog", { tab: "importers" })}
          >
            Import
          </Button>
          <Button
            size="sm"
            className="hidden sm:inline-flex"
            variant={session.shopifyEmbedded ? "ink" : "secondary"}
            onClick={() => navigate("collect")}
          >
            Request reviews
          </Button>
          <Button size="sm" className="sm:hidden" variant="ink" onClick={() => navigate("collect")}>
            Request reviews
          </Button>
        </>
      }
    />
  );
}
