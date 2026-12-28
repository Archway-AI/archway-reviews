import { Window, type HTMLElement } from "happy-dom";
import { expect, it, vi } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import type { CollectionService } from "../../src/service/collection.ts";
import { FORM_STRINGS } from "../../src/domain/locales.ts";

async function openForm() {
  const url = "https://reviews.example.com/v1/collect/tok";
  const handler = createCollectionHandler({
    collection: {
      loadFormByToken: async () => ({
        orderId: "o-1",
        storeName: "Fieldwork",
        items: [
          {
            lineItemId: "l1",
            productId: "p1",
            title: "Mug",
            imageUrl: null,
            alreadyReviewed: false,
          },
        ],
        questions: [],
      }),
    } as unknown as CollectionService,
    requests: {} as never,
  });
  const html = await (await handler(new Request(url, { headers: { accept: "text/html" } }))).text();
  const win = new Window({
    url,
    settings: { enableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true },
  });
  const fetch = vi.spyOn(win, "fetch").mockRejectedValue(new Error("offline"));
  win.document.write(html);
  const get = (id: string) => win.document.querySelector<HTMLElement>("#" + id)!;
  get("rating-4").click();
  win.document.querySelector("textarea")!.value = "Good glaze";
  get("submit-btn").click();
  await vi.waitFor(() => expect(get("check-btn").hasAttribute("disabled")).toBe(false));
  return { win, get, fetch, html };
}

async function checkMissing({
  win,
  get,
  fetch,
}: Pick<Awaited<ReturnType<typeof openForm>>, "win" | "get" | "fetch">) {
  const headers = fetch.mock.calls[0]![1]!.headers;
  fetch.mockResolvedValueOnce(new win.Response('{"confirmed":false}', { headers }));
  get("check-btn").click();
  await vi.waitFor(() => expect(get("retry-btn").hidden).toBe(false));
}

it.each([true, false])(
  "checks a duplicate retry receipt immediately (confirmed %s)",
  async (confirmed) => {
    const { win, get, fetch } = await openForm();
    try {
      await checkMissing({ win, get, fetch });
      const headers = fetch.mock.calls[0]![1]!.headers;
      fetch
        .mockResolvedValueOnce(
          new win.Response('{"error":"duplicate_submission"}', { status: 409 }),
        )
        .mockResolvedValueOnce(new win.Response(JSON.stringify({ confirmed }), { headers }));
      get("retry-btn").click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
      expect(fetch.mock.calls[3]).toEqual([
        expect.stringMatching(/\/receipt\?productId=p1$/),
        expect.objectContaining({ method: "GET", headers }),
      ]);
      expect(get("done-view").hidden).toBe(!confirmed);
      expect(get("retry-btn").hidden).toBe(true);
      if (confirmed) expect(get("recovery-note").hidden).toBe(false);
      else {
        expect(get("status").textContent).toBe(FORM_STRINGS.en.client.submitErrors[0]);
        expect(get("check-btn").hidden).toBe(false);
      }
    } finally {
      await win.happyDOM.close();
    }
  },
);

it("retries the same submission once and only offers a receipt check after reload", async () => {
  const { win, get, fetch, html } = await openForm();
  try {
    await checkMissing({ win, get, fetch });
    const first = fetch.mock.calls[0]![1]!;
    expect(first.method).toBe("POST");
    expect(first.headers).toMatchObject({ "idempotency-key": expect.stringMatching(/.+/) });
    expect(JSON.parse(String(first.body))).toMatchObject({
      productId: "p1",
      rating: 4,
      body: "Good glaze",
    });
    get("retry-btn").click();
    expect(get("retry-btn").hidden).toBe(true);
    get("retry-btn").click();
    await vi.waitFor(() => expect(get("check-btn").hasAttribute("disabled")).toBe(false));
    expect(get("retry-btn").hidden).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]![1]).toMatchObject({
      method: "POST",
      headers: first.headers,
      body: first.body,
    });

    win.document.open();
    win.document.write(html);
    win.document.close();
    expect(get("retry-btn").hidden).toBe(true);
    expect(get("check-btn").hidden).toBe(false);
    get("retry-btn").click();
    get("submit-btn").click();
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    await win.happyDOM.close();
  }
});

it("shows the draft warning above retry and keeps the manual check below", async () => {
  const { win, get } = await openForm();
  try {
    expect(get("submit-btn").textContent).toBe("Submit review");
    expect(get("status").querySelector("strong")?.textContent).toBe(
      "We couldn’t confirm your review.",
    );
    expect(get("status").textContent).toContain("No files were sent. Copy your draft");
    expect(get("status").nextElementSibling).toBe(get("retry-btn"));
    expect(get("retry-btn").nextElementSibling).toBe(get("check-btn"));
    expect(get("check-btn").hidden).toBe(false);
  } finally {
    await win.happyDOM.close();
  }
});

it("keeps a second submission unavailable until a receipt check answers", async () => {
  const { win, get, fetch } = await openForm();
  try {
    expect(get("check-btn").hidden).toBe(false);
    expect(get("retry-btn").hidden).toBe(true);
    get("retry-btn").click();
    expect(fetch).toHaveBeenCalledTimes(1);
    get("check-btn").click();
    await vi.waitFor(() =>
      expect(get("status").textContent).toBe(FORM_STRINGS.en.client.pendingReceipt),
    );
    expect(get("retry-btn").hidden).toBe(true);
    expect(fetch.mock.calls[1]?.[1]?.method).toBe("GET");
  } finally {
    await win.happyDOM.close();
  }
});
