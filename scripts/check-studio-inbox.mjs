import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createReviewsStudioHandler } from "../apps/admin/src/studio/server.ts";

// Run against the locally built Studio with the in-memory store. No upstream or sign-in.
const { chromium } = createRequire(import.meta.url)("playwright-core");
const studio = createReviewsStudioHandler({
  env: {},
  fetchImpl: async () => {
    throw new Error("Unexpected upstream request");
  },
});
const server = createServer(async (req, res) => {
  if (req.method !== "GET") return res.writeHead(405).end();
  const response = await studio(new Request(new URL(req.url, origin), { headers: req.headers }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
let browser;
try {
  const out = process.argv[2];
  if (out) await mkdir(out, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  for (const width of [1440, 768, 390, 320])
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin && route.request().method() === "GET"
          ? route.continue()
          : route.abort(),
      );
      await page.goto(origin + "/reviews");
      const button = (name) => page.getByRole("button", { name, exact: true });
      const byKey = async (locator) => {
        await locator.focus();
        await page.keyboard.press("Enter");
      };
      const download = button("Export review index");
      await download.waitFor();
      await page.evaluate(() => {
        const create = URL.createObjectURL;
        URL.createObjectURL = () => {
          URL.createObjectURL = create;
          throw new Error("Synthetic file failure");
        };
      });
      await byKey(download);
      await page.getByText("Could not export review data. Try again.", { exact: true }).waitFor();
      const saved = page.waitForEvent("download");
      await byKey(download);
      const file = await saved;
      assert.equal(file.suggestedFilename(), "review-index-all-decisions.json");
      const rows = JSON.parse(await readFile(await file.path(), "utf8"));
      assert(rows.length > 0);
      assert.equal(
        await page.locator('[data-tab-count="published"]').textContent(),
        String(rows.length),
      );
      assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
      for (const row of rows)
        assert.deepEqual(Object.keys(row).toSorted(), [
          "id",
          "productId",
          "rating",
          "revisionN",
          "state",
          "subjectKind",
          "submittedAt",
        ]);
      const replies = page.getByRole("button", { name: /^Reply to the review by/ });
      await byKey(replies.first());
      await byKey(button("Open reply templates"));
      await byKey(button("New template"));
      await page.getByLabel("Template name", { exact: true }).fill("Delivery");
      await page.getByLabel("Template text", { exact: true }).fill("Thanks for letting us know.");
      await page.getByRole("checkbox", { name: "Private email only" }).check();
      await byKey(button("Save team template"));
      await byKey(button("Use draft"));
      const body = page.getByLabel("Your reply", { exact: true });
      assert.equal(await body.inputValue(), "Thanks for letting us know.");
      await body.fill("Please share more details.");
      const visibility = page.getByLabel("Show publicly on site");
      assert(await visibility.isDisabled());
      assert.equal(await visibility.getAttribute("aria-checked"), "false");
      assert(await button("Send reply").isDisabled());
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await byKey(replies.nth(1));
      assert.equal(await body.inputValue(), "");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      const replyFilter = page.getByRole("combobox", { name: "Reply", exact: true });
      const started = performance.now();
      await byKey(button("Published without a reply"));
      await page.getByText("No reply yet", { exact: true }).first().waitFor();
      await replies.first().waitFor();
      const replyChoice = async (name) => {
        await byKey(replyFilter);
        const option = page.getByRole("option", { name, exact: true });
        await option.waitFor();
        await byKey(option);
        await page.locator('[role="combobox"]:focus').waitFor();
      };
      await replyChoice("Private only");
      await page.getByText("No reviews match", { exact: true }).waitFor();
      assert.equal(await replies.count(), 0);
      await replyChoice("Site reply");
      await replies.first().waitFor();
      assert.equal(await replies.count(), 3);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const replyFilterMs = Math.round(performance.now() - started);
      await byKey(button("Clear filters"));
      await page.locator("[data-active-filters]").waitFor({ state: "hidden" });
      const html = page.locator("html");
      if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark")
        await byKey(button("Switch to dark mode"));
      assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
      const openReview = page.getByRole("button", { name: /^Open the review by/ });
      const cards = page.locator("[data-review-card]");
      const openedId = await cards.first().getAttribute("data-review-card");
      assert(openedId);
      await byKey(openReview.first());
      await body.fill("An unsent reply");
      await byKey(button("Open team follow-up"));
      await byKey(button("Assign to me"));
      await byKey(button("Save follow-up"));
      const handoff = button("Hand off to team");
      await handoff.waitFor();
      const note = page.getByLabel("Private team note", { exact: true });
      await note.fill("Check the parcel reference");
      await byKey(handoff);
      const escalation = page.getByRole("checkbox", { name: "Escalate for team review" });
      assert(await escalation.isChecked());
      assert(await escalation.isDisabled());
      const drawer = page.getByRole("dialog");
      assert(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await byKey(button("Undo assignment change"));
      assert(!(await escalation.isChecked()));
      assert.equal(await note.inputValue(), "Check the parcel reference");
      const handoffStart = performance.now();
      await byKey(handoff);
      await byKey(button("Save follow-up"));
      await drawer.getByText("Unassigned", { exact: true }).waitFor();
      const handoffMs = performance.now() - handoffStart;
      assert.equal(await body.inputValue(), "An unsent reply");
      assert(await button("Save follow-up").evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      await byKey(button("Unassigned escalations"));
      await page.locator('[data-active-filters="2"]').waitFor();
      await cards.nth(1).waitFor({ state: "hidden" });
      await cards.getByText("Escalated", { exact: true }).waitFor();
      assert.equal(await cards.count(), 1);
      assert.equal(await cards.first().getAttribute("data-review-card"), openedId);
      assert.doesNotMatch(await page.locator("body").innerText(), /Check the parcel reference/);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await byKey(button("Clear filters"));
      await page.locator("[data-active-filters]").waitFor({ state: "hidden" });
      const views = page.getByRole("group", { name: "Review views", exact: true });
      const editName = views.getByRole("textbox", { name: "View name" });
      for (const name of ["Morning", "Evening"]) {
        await byKey(button("Save view"));
        await editName.fill(name);
        const pin = views.getByLabel("Pin above reviews");
        await pin.focus();
        await page.keyboard.press("Space");
        await byKey(button("Save changes"));
        await views.locator(":scope > button").filter({ hasText: name }).waitFor();
      }
      await byKey(views.locator("summary"));
      await byKey(button("Make default, Evening"));
      await button("Clear default view Evening").waitFor();
      const shortcuts = views.locator(":scope > button").filter({ hasText: /^(Morning|Evening)$/ });
      const reorders = [];
      for (const [direction, position] of [
        ["down", 2],
        ["up", 1],
      ]) {
        const start = performance.now();
        await byKey(button("Move " + direction + ", Morning"));
        await views
          .getByText(`Moved Morning to position ${position} of 2.`, { exact: true })
          .waitFor();
        await views
          .locator("details button:focus")
          .filter({ hasText: /^Morning$/ })
          .waitFor();
        reorders.push(performance.now() - start);
        assert.deepEqual(
          await shortcuts.allTextContents(),
          position === 1 ? ["Morning", "Evening"] : ["Evening", "Morning"],
        );
        assert.equal(
          await button("Clear default view Evening").getAttribute("aria-pressed"),
          "true",
        );
      }
      await byKey(button("Edit view Evening"));
      await editName.fill("After hours");
      await byKey(button("Save changes"));
      await button("Clear default view After hours").waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.goto(origin + "/reviews?tab=queue");
      const checkbox = (author) =>
        page.getByRole("checkbox", { name: "Select review by " + author, exact: true });
      const dana = checkbox("Dana R.");
      const marcus = checkbox("Marcus T.");
      await dana.waitFor();
      if (colorScheme === "dark" && (await html.getAttribute("data-ds-mode")) !== "dark")
        await byKey(button("Switch to dark mode"));
      assert.equal((await html.getAttribute("data-ds-mode")) ?? "light", colorScheme);
      for (const row of [dana, marcus]) {
        await row.focus();
        await page.keyboard.press("Space");
      }
      const dialog = page.getByRole("dialog");
      await byKey(button("Reject selected (2)"));
      await dialog.locator("select").selectOption("personal_info");
      const startReject = performance.now();
      await byKey(button("Reject 2 reviews"));
      await page.getByText("1 rejected, 1 not applied", { exact: true }).waitFor();
      await marcus.waitFor({ state: "hidden" });
      const rejectMs = performance.now() - startReject;
      assert(await dana.isChecked());
      await byKey(page.locator("[data-bulk-outcome] summary"));
      const historyMs = [];
      const checkHistory = async (name, action, reversed) => {
        const trigger = page.getByRole("button", { name });
        const start = performance.now();
        await byKey(trigger);
        await dialog.getByText(action, { exact: true }).waitFor();
        historyMs.push(Math.round(performance.now() - start));
        assert.equal(
          await dialog.getByText("Decision reversed", { exact: true }).count(),
          reversed ? 1 : 0,
        );
        assert.equal(await dialog.locator("li").count(), reversed ? 2 : 1);
        assert.doesNotMatch(await dialog.innerText(), /rating|flagId|person-sample-owner/);
        assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await page.locator("[data-bulk-outcome] button:focus").waitFor();
        assert(await trigger.evaluate((el) => el === document.activeElement));
      };
      const rejection = /^Check history for Marcus/;
      await checkHistory(rejection, "Rejected · Personal information", false);
      const undo = page.getByRole("button", { name: /^Undo rejection for Marcus/ });
      await byKey(undo);
      await dialog.getByText(/may publish automatically/).waitFor();
      assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await byKey(button("Keep rejection"));
      await dialog.waitFor({ state: "hidden" });
      await byKey(undo);
      const startUndo = performance.now();
      await byKey(button("Return to queue"));
      await page.getByText("Rejection undone", { exact: true }).waitFor();
      await marcus.waitFor();
      const undoMs = performance.now() - startUndo;
      assert(!(await marcus.isChecked()));
      assert(await dana.isChecked());
      await checkHistory(rejection, "Rejected · Personal information", true);
      await byKey(button("Publish selected (1)"));
      await page.locator("[data-bulk-outcome]").getByText("1 published", { exact: true }).waitFor();
      await byKey(page.locator("[data-bulk-outcome] summary"));
      await checkHistory(/^Check history for Dana/, "Published", false);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.goto(origin + "/analytics");
      for (const [range, sent, submitted] of [
        ["30d", 78, 17],
        ["90d", 214, 51],
        ["all", 1340, 322],
      ]) {
        if (range !== "30d") {
          const period = page.getByRole("combobox", { name: "Period" });
          await byKey(period);
          const choice = page.getByRole("option", {
            name: range === "90d" ? "Last 90 days" : "All time",
          });
          await choice.waitFor();
          await byKey(choice);
          await choice.waitFor({ state: "hidden" });
          // The picker restores focus as it closes. Let it finish before moving to the export.
          await page.locator('[role="combobox"]:focus').waitFor();
        }
        let periodFields;
        for (const kind of ["outcomes", "schedule"]) {
          const schedule = kind === "schedule";
          const downloadLink = page.getByRole("link", { name: `Download request ${kind}` });
          const path = `request-${kind}-${range}.csv`;
          await page.locator(`a[download="${path}"]`).waitFor();
          const saving = page.waitForEvent("download");
          await byKey(downloadLink);
          const csv = await saving;
          assert.equal(csv.suggestedFilename(), path);
          const [header, row, end, ...extra] = (await readFile(await csv.path(), "utf8")).split(
            "\r\n",
          );
          assert.equal(
            header,
            schedule
              ? "period,first_due_from_utc,through_utc,due,sent,unconfirmed,skipped,failed,sent_late"
              : "period,first_send_from_utc,through_utc,sent,delivered,opened,clicked,submitted,published,bounced",
          );
          assert.equal(end, "");
          assert.equal(extra.length, 0);
          const fields = row.split(",");
          assert.equal(fields.length, schedule ? 9 : 10);
          assert.equal(fields[0], range);
          assert.equal(fields[1] === "", range === "all");
          assert(Number.isFinite(Date.parse(fields[2])));
          assert.equal(Number(fields[schedule ? 4 : 3]), sent);
          if (!schedule) {
            assert.equal(Number(fields[7]), submitted);
            periodFields = fields.slice(0, 3);
          }
          const grid = page.getByRole("table").filter({
            has: page.getByRole("rowheader", {
              name: schedule ? "Due" : "Delivered",
              exact: true,
            }),
          });
          const values = await grid.locator("tbody tr td:nth-child(3)").allTextContents();
          assert.deepEqual(
            values.map((n) => Number(n.replaceAll(",", ""))),
            fields.slice(3).map(Number),
          );
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        }

        const table = page.getByRole("table", { name: "Products reviewed after a request" });
        const productLink = page.getByRole("link", { name: "Download request products" });
        const path = `request-products-${range}.csv`;
        await page.locator(`a[download="${path}"]`).waitFor();
        const saving = page.waitForEvent("download");
        await byKey(productLink);
        const csv = await saving;
        assert.equal(csv.suggestedFilename(), path);
        const lines = (await readFile(await csv.path(), "utf8")).split("\r\n");
        assert.equal(
          lines.shift(),
          "period,first_send_from_utc,through_utc,product_key,submitted,published",
        );
        assert.equal(lines.pop(), "");
        const productRows = table.locator("tbody tr");
        const shares = [0.5, 0.4, 0.25, 0.15];
        assert.equal(lines.length, shares.length);
        assert.equal(await productRows.count(), shares.length);
        for (const [index, share] of shares.entries()) {
          const tr = productRows.nth(index);
          const key = await tr.getByRole("rowheader").innerText();
          if (index === 0) assert.equal(key, "sku-pour-over-kettle");
          if (index === 3) assert.equal(key.length, 128);
          const orders = Math.floor(submitted * share);
          const published = Math.floor(Math.floor(submitted * 0.85) * share);
          assert.deepEqual(lines[index].split(","), [
            ...periodFields,
            `product:${key}`,
            String(orders),
            String(published),
          ]);
          const cells = await tr.locator("td > span:last-child").allTextContents();
          if (width < 640) {
            assert.deepEqual(
              await tr.locator("td > span[aria-hidden=true]:visible").allTextContents(),
              ["Submitted", "Published"],
            );
            const rowHeader = tr.getByRole("rowheader");
            assert(
              await rowHeader.evaluate(
                (cell) => cell.clientWidth >= 220 && cell.clientHeight < 150,
              ),
            );
          }
          assert.equal(cells[0], String(orders));
          assert.equal(
            cells[1].replace(/\s+/g, ""),
            `${published}(${Math.round((published / orders) * 100)}%)`,
          );
        }
        assert(
          await table.evaluate(
            (node) =>
              Array.from(node.querySelectorAll("tbody td,tbody th")).every(
                (cell) => cell.scrollWidth <= cell.clientWidth + 1,
              ) && document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        );
        if (out && range === "30d") {
          await table.scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(out, `${width}-${colorScheme}.png`) });
        }
      }
      await page.goto(origin + "/reviews?tab=qa");
      const question = page.locator('[data-question="qa-2"]');
      const answer = question.locator('[data-answer="ans-qa-2"]');
      const publish = { name: "Publish", exact: true };
      await answer.getByText("Publish the question before publishing this answer.").waitFor();
      assert.equal(await answer.getByRole("button", publish).count(), 0);
      await byKey(question.getByRole("button", publish));
      const publishAnswer = answer.getByRole("button", publish);
      await publishAnswer.waitFor();
      assert.equal(await answer.getByRole("button", { name: "Hide", exact: true }).count(), 0);
      await byKey(publishAnswer);
      await answer.getByRole("button", { name: "Hide", exact: true }).waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          width,
          colorScheme,
          rows: rows.length,
          keyboard: true,
          private: true,
          separateQaApprovals: true,
          downloadRecovery: true,
          replyFilterMs,
          handoffMs,
          requestExports: 6,
          requestProductExports: 3,
          reorders,
          rejectMs,
          undoMs,
          historyMs,
        }),
      );
      await page.close();
    }
} finally {
  await browser?.close();
  server.close();
}
