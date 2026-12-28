// Real hosted handler, synthetic service and loopback HTTP. Requires Node 24 and agent-browser.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { createCollectionHandler } from "../src/api/collection.ts";
import { ReviewError } from "../src/domain/errors.ts";
import { FORM_STRINGS, SUPPORTED_LOCALES } from "../src/domain/locales.ts";

const submissions = [];
const uploads = [];
const mediaBinding = "m".repeat(43);
const checks = [];
let requestCount = 0;
const submitBytes = [];
let receiptGate;
let expired = false;
let gate;
let failNextSubmit = false;
let interruption;
const handler = createCollectionHandler({
  collection: {
    async loadFormByToken(token) {
      const reopened =
        token === "later-preview" ||
        (token.startsWith("later-") && submissions.some((entry) => entry.token === token));
      const reward =
        token.startsWith("later-") ||
        ["revision", "disabled", "offered", "legacy", "changed"].includes(token);
      return {
        orderId: "sample",
        storeName: "Fieldwork Goods",
        accentColor: "#0F766E",
        logoUrl: null,
        incentiveDisclosure: reward ? "Synthetic thank-you" : null,
        incentiveRequiresMedia: reward && token !== "offered",
        ...(token === "legacy" || token === "changed" ? { incentiveVersion: "first" } : {}),
        allowVideo: false,
        items: (token === "three"
          ? ["Stoneware mug", "Copper kettle", "Tea pot"]
          : ["Stoneware mug", "Copper kettle"]
        ).map((title, i) => ({
          productId: "p" + i,
          lineItemId: "l" + i,
          title,
          imageUrl: null,
          alreadyReviewed: (token === "revision" || reopened) && i === 0,
          ...(reopened && i === 0 ? { mediaBinding } : {}),
          incentiveEligible: reward && (token !== "revision" || i !== 0),
        })),
        questions: [
          {
            attributeKey: "size",
            label: "How was the size?",
            helpText: null,
            required: false,
            sortOrder: 0,
            kind: "multi_choice",
            options: ["Small", "Large"],
            maxSelections: 1,
            forProductIds: ["p0", "p1"],
          },
        ],
      };
    },
    async hasSubmissionReceipt(token, productId, commandId) {
      checks.push({ token, productId, commandId });
      if (expired) throw new ReviewError("stale_revision");
      if (receiptGate) {
        await receiptGate.promise;
        return false;
      }
      return submissions.some(
        (entry) =>
          entry.token === token &&
          entry.input.productId === productId &&
          entry.commandId === commandId,
      );
    },
    async submitByToken(token, input, commandId) {
      if (failNextSubmit) {
        failNextSubmit = false;
        throw new ReviewError("invalid_content");
      }
      const reviewId = randomUUID();
      submissions.push({ input, reviewId, token, commandId });
      await gate?.promise;
      if (token === "revision" && input.productId === "p0") {
        return { reviewId, created: false, revision: 2, incentiveStatus: "reviewed" };
      }
      if (token === "legacy" || token === "changed")
        return {
          reviewId,
          created: true,
          revision: 1,
          incentiveStatus: "offered",
          incentiveVersion: token === "changed" ? "second" : "first",
        };
      if (token === "disabled")
        return { reviewId, created: true, revision: 1, incentiveStatus: "unavailable" };
      if (token === "offered" || token === "revision")
        return { reviewId, created: true, revision: 1, incentiveStatus: "offered" };
      return { reviewId, created: true, revision: 1 };
    },
    async preflightMediaUpload() {
      if (expired) throw new ReviewError("stale_revision");
      return { tenantId: "sample" };
    },
    async uploadMediaByToken(_token, reviewId, bytes) {
      if (typeof reviewId !== "string") await gate?.promise;
      uploads.push({ reviewId, bytes: bytes.length });
      return { id: randomUUID() };
    },
  },
});

const server = createServer(async (req, res) => {
  requestCount++;
  if (req.url.endsWith("/submit")) submitBytes.push(Number(req.headers["content-length"]));
  const response = await handler(
    new Request(new URL(req.url, origin), {
      method: req.method,
      headers: req.headers,
      ...(req.method === "POST" ? { body: req, duplex: "half" } : {}),
    }),
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  // The service has accepted this review. Lose or damage only its acknowledgement.
  if (interruption && req.url.endsWith("/submit")) {
    const { mode, resume } = interruption;
    interruption = undefined;
    if (mode === "server-error") {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end('{"error":"internal_error"}');
    }
    if (mode === "stale-receipt") {
      const previous = submissions.at(-2);
      res.writeHead(201, {
        "content-type": "application/json",
        "idempotency-key": previous.commandId,
      });
      return res.end(JSON.stringify({ reviewId: previous.reviewId, created: true, revision: 1 }));
    }
    if (mode === "invalid-receipt") {
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(JSON.stringify({ reviewId: submissions.at(-1).reviewId }));
    }
    if (mode === "body") {
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.write(bytes.subarray(0, 3));
      await resume.promise;
      return res.end(bytes.subarray(3));
    }
    await resume.promise;
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(bytes);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const url = origin + "/v1/collect/sample";

const luminance = (rgb) =>
  rgb.match(/\d+/g).reduce((sum, channel, i) => {
    const c = Number(channel) / 255;
    return (
      sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    );
  }, 0);

const productsOnly = process.argv.includes("--products-only");

async function verify(width, scheme) {
  const session = "reviews-form-" + randomUUID();
  gate = Promise.withResolvers();
  const browser = async (...args) => {
    const { stdout } = await promisify(execFile)(
      "agent-browser",
      ["--session", session, "--json", ...args],
      { timeout: 30000 },
    );
    const result = JSON.parse(stdout);
    assert.equal(result.success, true, result.error);
    return result.data.result;
  };
  const inspect = (expr) => browser("eval", expr);
  // Let native select type-ahead start a new search for each product.
  const chooseProduct = async (initial) => {
    await browser("wait", "1100");
    await browser("press", initial);
  };
  const state = () =>
    inspect(`({
    product: document.querySelector('[name=productId]:checked').value,
    rating: document.querySelector('[name=rating]:checked')?.value || "",
    title: document.querySelector('#headline').value,
    text: document.querySelector('#body').value,
    author: document.querySelector('#display-name').value,
    photos: document.querySelectorAll('#media-list img').length,
    answer: document.querySelector('.cq input:checked')?.value || "",
    disabled: document.querySelectorAll('.cq input:disabled').length,
  })`);
  try {
    await browser("--allowed-domains", "127.0.0.1", "--color-scheme", scheme, "open", url);
    await browser("set", "viewport", String(width), "844");
    assert.equal(await inspect("document.documentElement.scrollWidth <= innerWidth"), true);
    assert.equal(await inspect(`matchMedia('(prefers-color-scheme: ${scheme})').matches`), true);
    const colors = await inspect(`({
      panel: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.querySelector('#body')).color,
      send: getComputedStyle(document.querySelector('#submit-btn')).backgroundColor
    })`);
    assert.deepEqual(colors, {
      panel: scheme === "dark" ? "rgb(22, 22, 26)" : "rgb(255, 255, 255)",
      text: scheme === "dark" ? "rgb(250, 250, 249)" : "rgb(28, 25, 23)",
      send: "rgb(15, 118, 110)",
    });
    if (productsOnly) {
      await browser("open", origin + "/v1/collect/three");
      const list = "document.querySelector('#other-items')";
      assert.equal(await inspect(list + ".labels[0].textContent"), "Other items in this order");
      assert.deepEqual(await inspect("Array.from(" + list + ".options, o => o.text)"), [
        "Stoneware mug",
        "Copper kettle",
        "Tea pot",
      ]);
      await inspect(list + ".focus()");
      for (const name of ["Copper kettle", "Tea pot"]) {
        await chooseProduct(name[0].toLowerCase());
        assert.equal(
          await inspect("document.querySelector('.product:has(:checked) .ptitle').textContent"),
          name,
        );
        assert.equal(await inspect("document.activeElement.selectedOptions[0].text"), name);
      }
      gate.resolve();
      await browser("click", "label[for=rating-5]");
      await browser("fill", "#body", "Keeps the tea hot.");
      await inspect(`(() => {
        const send = window.fetch;
        window.attempts = [];
        window.fetch = async (url, options) => {
          window.retryDuringSend = !document.querySelector("#retry-btn").hidden;
          if (options.method === "GET") {
            return new Response('{"confirmed":false}', { headers: options.headers });
          }
          attempts.push([options.headers["idempotency-key"], options.body]);
          if (attempts.length === 1) return new Response('{"error":"invalid_content"}', {status:400});
          if (attempts.length === 2) throw new TypeError("offline");
          return send(url, options);
        };
      })()`);
      await browser("click", "#submit-btn");
      await browser("wait", "#status[data-tone=error]");
      assert.equal(
        await inspect("document.querySelector('#submit-btn').textContent"),
        "Submit review",
      );
      await browser("fill", "#body", "The pot keeps tea hot.");

      await browser("click", "#submit-btn");
      await browser("wait", "#status[data-tone=error]");
      assert.equal(await inspect("window.retryDuringSend"), false);
      assert.equal(await inspect("document.querySelector('#retry-btn').hidden"), true);
      await browser("click", "#check-btn");
      await browser("wait", "#retry-btn:not([hidden])");
      assert.equal(
        await inspect("document.querySelector('#retry-btn:not([hidden])')?.textContent"),
        "Try again",
      );
      await inspect(
        "document.querySelector('#retry-btn').click(); document.querySelector('#retry-btn').click()",
      );
      await browser("wait", "#done-view:not([hidden])");
      assert.equal(submissions.at(-1).input.productId, "p2");
      const attempts = await inspect("window.attempts");
      assert.equal(attempts.length, 3);
      assert.ok(attempts[1][0]);
      assert.notEqual(attempts[0][0], attempts[1][0]);
      assert.deepEqual(attempts[2], attempts[1]);
      return;
    }
    if (width <= 640) {
      assert.deepEqual(
        await inspect(
          `Array.from(document.querySelectorAll('input,select,textarea')).filter(e=>getComputedStyle(e).fontSize!=="16px").map(e=>e.id)`,
        ),
        [],
      );
      assert.deepEqual(
        await inspect(
          `Array.from(document.querySelectorAll('button,select,.pick,.choice,.star-row label,.scale label')).filter(e=>e.offsetHeight && e.offsetHeight<44).map(e=>e.outerHTML.slice(0,60))`,
        ),
        [],
      );
    }
    const placeholder = await inspect(`(() => {
      const field = document.querySelector("#body");
      const style = getComputedStyle(field, "::placeholder");
      return [style.color,style.opacity,getComputedStyle(field).color];
    })()`);
    assert.equal(placeholder[1], "1");
    assert.notEqual(placeholder[0], placeholder[2]);
    const levels = [colors.panel, placeholder[0]].map(luminance).toSorted((a, b) => a - b);
    assert.ok((levels[1] + 0.05) / (levels[0] + 0.05) >= 4.5);
    if (process.argv.includes("--later-only")) {
      const laterUrl = origin + "/v1/collect/later-" + width + "?productId=p0";
      const start = submissions.length;
      const files = uploads.length;
      const shown = (selector) =>
        inspect(`document.querySelector("${selector}").checkVisibility()`);
      const choose = () =>
        inspect(`(() => {
        const data = new DataTransfer();
        const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c=>c.charCodeAt(0));
        data.items.add(new File([bytes],"detail.png",{type:"image/png"}));
        const input = document.querySelector("#media-input");
        input.files = data.files;
        input.dispatchEvent(new Event("change"));
        return bytes.length;
      })()`);
      await browser("open", laterUrl);
      assert.equal(await shown("#files-only"), false);
      gate.resolve();
      await browser("click", "label[for=rating-1]");
      await browser("fill", "#body", "The handle came off.");
      await browser("click", "#submit-btn");
      await browser("wait", "#done-view:not([hidden])");
      await browser("reload");
      await browser("wait", "#files-only:enabled");
      await browser("click", "label[for=rating-5]");
      await browser("fill", "#body", "An unsent draft.");
      const draft = await state();
      await inspect("document.querySelector('#other-items').focus()");
      await browser("press", "Tab");
      assert.equal(await inspect("document.activeElement.id"), "files-only");
      await browser("press", "Space");
      assert.equal(await shown("#submit-btn"), false);
      assert.equal(await shown("#review-content"), false);
      assert.equal(await shown(".reward"), true);
      assert.equal(await inspect("document.querySelector('#attach-btn').disabled"), true);
      const bytes = await choose();
      await inspect("document.querySelector('#other-items').focus()");
      await chooseProduct("c");
      assert.equal(await shown("#files-only"), false);
      assert.equal(await shown("#submit-btn"), true);
      assert.equal((await state()).photos, 0);
      await chooseProduct("s");
      assert.equal((await state()).photos, 1);
      assert.equal(await shown("#attach-btn"), true);
      assert.equal(await inspect("document.documentElement.scrollWidth <= innerWidth"), true);
      const before = requestCount;
      gate = Promise.withResolvers();
      await inspect(
        "document.querySelector('form').requestSubmit();document.querySelector('#attach-btn').focus()",
      );
      await browser("press", "Enter");
      assert.equal(
        await inspect(
          "document.querySelector('#files-only').disabled && document.querySelector('.products').disabled",
        ),
        true,
      );
      await inspect("document.querySelector('#attach-btn').click()");
      gate.resolve();
      await browser("wait", "#later-uploads [data-tone=ok]");
      assert.equal(requestCount, before + 1);
      assert.equal(await inspect("document.activeElement.id"), "later-uploads");
      assert.equal(await shown("#reward-sent-note"), false);
      assert.equal(uploads.length, files + 1);
      assert.deepEqual(uploads.at(-1), {
        reviewId: { productId: "p0", binding: mediaBinding },
        bytes,
      });
      assert.deepEqual(await state(), draft);
      expired = true;
      await choose();
      await browser("click", "#attach-btn");
      await browser("wait", "#later-uploads [data-tone=error]");
      expired = false;
      assert.equal(
        await inspect("document.querySelector('#later-uploads [data-tone=error]').textContent"),
        FORM_STRINGS.en.client.submitErrors[410],
      );
      assert.equal(await shown("#done-view"), false);
      await browser("click", "#files-only");
      assert.deepEqual(await state(), draft);
      assert.equal(submissions.length, start + 1);
      assert.equal(submissions.at(-1).input.body, "The handle came off.");
      assert.equal(submissions.at(-1).input.rating, 1);
      assert.equal(uploads.length, files + 1);
      assert.equal(requestCount, before + 2);
      console.info(
        JSON.stringify({
          width,
          scheme,
          reviewPosts: 1,
          laterUploads: 1,
          expiredRefusals: 1,
          mediaBytes: bytes,
        }),
      );
      return;
    }
    if (process.argv.includes("--offers-only")) {
      gate.resolve();
      const shown = (selector) =>
        inspect(`document.querySelector("${selector}").checkVisibility()`);
      const submit = async () => {
        await browser("click", "label[for=rating-1]");
        await browser("fill", "#body", "The handle chipped.");
        await browser("click", "#submit-btn");
        await browser("wait", "#done-view:not([hidden])");
        assert.equal(await inspect("document.activeElement.id"), "done-view");
        assert.equal(await inspect("document.documentElement.scrollWidth <= innerWidth"), true);
      };
      for (const token of ["revision", "disabled", "offered", "legacy", "changed"]) {
        await browser("open", origin + "/v1/collect/" + token + "?productId=p0");
        const mixed = token === "revision";
        assert.equal(await shown(".reward"), !mixed);
        if (mixed) {
          const before = requestCount;
          await inspect("document.querySelector('#other-items').focus()");
          await chooseProduct("c");
          assert.equal(await shown(".reward"), true);
          await chooseProduct("s");
          assert.equal(await shown(".reward"), false);
          assert.equal(requestCount, before);
        }
        await submit();
        assert.equal(await shown("#reward-sent-note"), token === "offered");
        if (token !== "offered")
          assert.equal(await shown("#reward-media-note"), token === "legacy");
        await browser("click", "#next-btn");
        assert.equal((await state()).product, "p1");
        assert.equal(await shown(".reward"), token !== "disabled" && token !== "changed");
        if (mixed) {
          await submit();
          assert.equal(await shown("#reward-media-note"), true);
          assert.equal(await shown("#reward-sent-note"), false);
        }
        console.info(JSON.stringify({ width, scheme, token, product: "p1", verified: true }));
      }
      return;
    }
    const initialRequests = requestCount;
    const writing = FORM_STRINGS.en.client.writing;
    const idea = () => inspect("document.querySelector('#writing-question').textContent");
    assert.equal(
      await inspect(`(() => {
        const prompt = document.querySelector("#writing-prompt");
        const region = prompt.parentElement;
        return prompt.hidden && !region.textContent && region.getAttribute("role") === "status"
          && region.checkVisibility() && !region.closest('[aria-hidden="true"]');
      })()`),
      true,
    );
    const openIdea = async () => {
      await inspect("document.querySelector('#body').focus()");
      await browser("press", "Tab");
      assert.equal(await inspect("document.activeElement.id"), "writing-toggle");
      assert.equal(await inspect("getComputedStyle(document.activeElement).outlineStyle"), "solid");
      await browser("press", "Enter");
      assert.equal(
        await inspect("document.querySelector('#writing-toggle').getAttribute('aria-expanded')"),
        "true",
      );
      assert.equal(
        await inspect("document.querySelector('#writing-toggle').textContent"),
        writing.skip,
      );
      assert.equal(await inspect("document.documentElement.scrollWidth <= innerWidth"), true);
    };
    await openIdea();
    assert.equal(await idea(), writing.feature);
    await browser("press", "Space");
    assert.equal(await inspect("document.activeElement.id"), "body");
    assert.equal((await state()).text, "");
    await browser("click", "label[for=rating-2]");
    await browser("fill", "#headline", "Narrow handle");
    await browser("fill", "#body", "The mug handle feels small.");
    const draftBefore = await state();
    await openIdea();
    assert.equal(await idea(), writing.duration);
    assert.equal(
      await inspect("document.querySelector('#writing-product').textContent"),
      "Stoneware mug",
    );
    assert.deepEqual(await state(), draftBefore);
    await browser("fill", "#display-name", "Pat");
    await browser("click", ".cq input[value=Small]");
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await inspect(`(() => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob("${png}"), c => c.charCodeAt(0));
      data.items.add(new File([bytes], "mug.png", {type:"image/png"}));
      const input = document.querySelector('#media-input');
      input.files = data.files;
      input.dispatchEvent(new Event('change'));
      document.querySelector('#other-items').focus();
    })()`);
    await browser("mouse", "move", "1", "1");
    const mug = await state();
    assert.equal(mug.photos, 1);
    assert.equal(mug.disabled, 1);
    const stars = () =>
      inspect(
        "Array.from(document.querySelectorAll('#stars svg')).filter(star => getComputedStyle(star).fill !== 'none').length",
      );
    assert.equal(await stars(), 2);
    await chooseProduct("c");
    assert.equal(await stars(), 0);
    assert.equal(
      await inspect("getComputedStyle(document.querySelector('#other-items')).outlineStyle"),
      "solid",
    );
    assert.deepEqual(await state(), {
      product: "p1",
      rating: "",
      title: "",
      text: "",
      author: "",
      photos: 0,
      answer: "",
      disabled: 0,
    });
    assert.equal(await idea(), "");
    assert.equal(await inspect("document.querySelector('#writing-prompt').hidden"), true);
    await browser("click", "label[for=rating-5]");
    await browser("fill", "#body", "I used this kettle every day for two weeks.");
    const kettleBefore = await state();
    await openIdea();
    assert.equal(await idea(), writing.feature);
    assert.equal(
      await inspect("document.querySelector('#writing-product').textContent"),
      "Copper kettle",
    );
    await browser("press", "Space");
    assert.equal(await inspect("document.activeElement.id"), "body");
    assert.deepEqual(await state(), kettleBefore);
    const timings = await inspect(`(() => {
      const button=document.querySelector("#writing-toggle");
      const prompt=document.querySelector("#writing-prompt");
      const samples=[];
      for(let i=0;i<=100;i++) {
        const start=performance.now();
        button.click();
        if (!(prompt.getBoundingClientRect().height>0)) throw new Error("Prompt did not open");
        if(i) samples.push(performance.now()-start);
        button.click();
      }
      return samples.sort((a,b)=>a-b);
    })()`);
    assert.equal(await inspect("localStorage.length + sessionStorage.length"), 0);
    assert.equal(await inspect("history.state"), null);
    assert.deepEqual(await state(), kettleBefore);
    assert.equal(requestCount, initialRequests);
    console.info(
      JSON.stringify({
        width,
        scheme,
        ideaOpens: timings.length,
        requests: requestCount - initialRequests,
        p50Ms: timings[49],
        p95Ms: timings[94],
        p99Ms: timings[98],
      }),
    );
    await browser("click", ".cq input[value=Large]");
    // Stall only the kettle attachment. Accelerate its idle watchdog while leaving
    // the mug's real loopback upload and all other browser timers intact.
    await inspect(`(() => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob("${png}"), c => c.charCodeAt(0));
      data.items.add(new File([bytes],"stalled.png",{type:"image/png"}));
      const input = document.querySelector("#media-input");
      input.files = data.files;
      input.dispatchEvent(new Event("change"));
      const timer = window.setTimeout;
      window.setTimeout = (callback,ms,...args) =>
        timer(callback,ms===30000 && document.querySelector("#form-view").hidden ? 100 : ms,...args);
      const send=XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function(file){
        if (file.name !== "stalled.png") return send.call(this,file);
        window.stalledTimeout=this.timeout;
        this.abort=()=>{
          window.setTimeout=timer;
          XMLHttpRequest.prototype.send=send;
          window.stalledAborted=true;
          this.onabort();
        };
      };
    })()`);
    const kettle = await state();
    await inspect("document.querySelector('#other-items').focus()");
    await chooseProduct("s");
    assert.deepEqual(await state(), mug);
    assert.equal(await idea(), writing.duration);
    assert.equal(await stars(), 2);
    await chooseProduct("c");
    assert.deepEqual(await state(), kettle);
    assert.equal(await idea(), "");
    await browser("click", "#submit-btn");
    await inspect("document.querySelector('[name=productId][value=p0]').click()");
    assert.deepEqual(await state(), { ...kettle, disabled: 2 });
    gate.resolve();
    await browser("wait", "#uploads [data-tone=error]");
    assert.equal(await inspect("window.stalledAborted"), true);
    assert.equal(await inspect("window.stalledTimeout"), 300000);
    await browser("wait", "#next-btn:not([hidden]):enabled");
    await browser("click", "#next-btn");
    assert.deepEqual(await state(), mug);
    assert.equal(await inspect("document.activeElement.value"), "p0");
    failNextSubmit = true;
    await browser("click", "#submit-btn");
    await browser("wait", "#status[data-tone=error]");
    assert.deepEqual(await state(), mug);
    assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), false);
    await browser("click", "#submit-btn");
    await browser("wait", "#uploads [data-tone=ok]");
    assert.equal(await inspect("document.querySelector('#all-done').hidden"), false);
    assert.deepEqual(
      submissions.slice(-2).map(({ input }) => input),
      [
        {
          productId: "p1",
          rating: 5,
          body: kettle.text,
          title: null,
          customAnswers: { size: ["Large"] },
        },
        {
          productId: "p0",
          rating: 2,
          body: mug.text,
          title: mug.title,
          authorDisplayName: "Pat",
          customAnswers: { size: ["Small"] },
        },
      ],
    );
    const sentBytes = [submitBytes.at(-3), submitBytes.at(-1)];
    assert.deepEqual(
      sentBytes,
      submissions.slice(-2).map(({ input }) => Buffer.byteLength(JSON.stringify(input))),
    );
    console.info(JSON.stringify({ width, scheme, submitBodyBytes: sentBytes }));
    assert.deepEqual(uploads.at(-1), {
      reviewId: submissions.at(-1).reviewId,
      bytes: Buffer.from(png, "base64").length,
    });
    console.info(
      JSON.stringify({ width, scheme, submissions: submissions.length, uploads: uploads.length }),
    );
    const locale = width === 390 ? "es" : "en";
    const modes =
      width === 390
        ? ["headers", "server-error", "stale-receipt"]
        : ["body", "invalid-receipt", "reload-in-flight"];
    for (const mode of [...modes, "valid-edit"]) {
      const before = submissions.length;
      const filesBefore = uploads.length;
      const resume = Promise.withResolvers();
      try {
        const editing = mode === "invalid-receipt" || mode === "valid-edit";
        // Each scenario gets its own invitation. Reopening the same URL can retain
        // the current history entry, including the deliberately expired marker.
        const target = editing ? origin + "/v1/collect/revision" : url + "-" + mode;
        await browser("open", target + "?productId=p0&lang=" + locale);
        await browser("click", "#submit-btn");
        assert.equal(await inspect("document.activeElement.name"), "rating");
        assert.equal(submissions.length, before);
        await browser("click", "label[for=rating-2]");
        await browser("fill", "#body", "The handle chipped.");
        await browser("click", ".cq input[value=Small]");
        await inspect(`(() => {
          const data = new DataTransfer();
          const bytes = Uint8Array.from(atob("${png}"), c => c.charCodeAt(0));
          data.items.add(new File([bytes],"pending.png",{type:"image/png"}));
          const input = document.querySelector("#media-input");
          input.files = data.files;
          input.dispatchEvent(new Event("change"));
          if (${mode === "headers" || mode === "body"}) {
            const timer = window.setTimeout;
            window.setTimeout = (fn, ms, ...args) => {
              if (ms !== 30000) return timer(fn,ms,...args);
              window.setTimeout = timer;
              return timer(fn,500,...args);
            };
          }
        })()`);
        const draft = await state();
        assert.equal(draft.photos, 1);
        if (mode === "valid-edit") {
          // The review and the upload can succeed even when history cleanup fails.
          await inspect(`(() => {
            const replace = history.replaceState.bind(history);
            history.replaceState = (state, title) => {
              if (!Object.keys(state.reviewAttempts).length) throw new Error("cleanup blocked");
              replace(state, title);
            };
          })()`);
          await browser("click", "#submit-btn");
          await browser("wait", "#uploads [data-tone=ok]");
          assert.equal(submissions.length, before + 1);
          assert.equal(uploads.length, filesBefore + 1);
          assert.equal(uploads.at(-1).reviewId, submissions.at(-1).reviewId);
          assert.equal(submissions.at(-1).input.productId, "p0");
          assert.equal(await inspect("document.querySelector('#next-btn').hidden"), false);
          assert.equal(await inspect("document.querySelector('#reward-sent-note').hidden"), true);
          await browser("reload");
          await browser("click", "#check-btn");
          await browser("wait", "#done-view:not([hidden])");
          assert.equal(await inspect("document.querySelector('#reward-sent-note').hidden"), true);
          assert.equal(await inspect("document.querySelector('#reward-media-note').hidden"), true);
          assert.equal(
            await inspect("document.querySelector('#recovery-note').textContent"),
            FORM_STRINGS[locale].client.recovered,
          );
          assert.equal(submissions.length, before + 1);
          assert.equal(uploads.length, filesBefore + 1);
          console.info(
            JSON.stringify({
              width,
              scheme,
              locale,
              mode,
              submissions: 1,
              uploads: 1,
              reload: true,
              checks: 1,
            }),
          );
          continue;
        }
        if (mode === "reload-in-flight") {
          // If history is unavailable, do not dispatch an untrackable review.
          await inspect(`history.replaceState = () => { throw new Error("unavailable"); }`);
          await browser("click", "#submit-btn");
          await browser("wait", "#status[data-tone=error]");
          assert.equal(submissions.length, before);
          await inspect("delete history.replaceState");
          interruption = { mode, resume };
          await browser("click", "#submit-btn");
          await browser("wait", "#check-btn:not([hidden]):disabled");
          assert.equal(submissions.length, before + 1);
          await browser("reload");
          await browser("wait", "#check-btn:not([hidden]):enabled");
          assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), true);
          await browser("click", "#check-btn");
          await browser("wait", "#done-view:not([hidden])");
          resume.resolve();
          assert.equal(submissions.length, before + 1);
          assert.equal(uploads.length, filesBefore);
          console.info(
            JSON.stringify({
              width,
              scheme,
              locale,
              mode,
              submissions: 1,
              uploads: 0,
              reload: true,
              checks: 1,
            }),
          );
          continue;
        }
        await browser("click", "#writing-toggle");
        assert.equal(
          await inspect("document.querySelector('#body').getAttribute('aria-describedby')"),
          "body-count writing-prompt",
        );
        interruption = { mode, resume };
        await browser("click", "#submit-btn");
        await browser("wait", "#status[data-tone=error]");
        assert.equal(await inspect("document.activeElement.id"), "status");
        assert.equal(await inspect("document.querySelector('#writing-prompt').hidden"), true);
        assert.equal(
          await inspect("document.querySelector('#body').getAttribute('aria-describedby')"),
          "body-count",
        );
        assert.equal(
          await inspect("document.querySelector('#status').textContent"),
          FORM_STRINGS[locale].client.submitErrors[0],
        );
        assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), true);
        assert.deepEqual(await state(), { ...draft, disabled: 2 });
        resume.resolve();
        await inspect("document.querySelector('form').requestSubmit()");
        await inspect("document.querySelector('#other-items').focus()");
        await chooseProduct("c");
        assert.equal((await state()).product, "p1");
        assert.equal((await state()).photos, 0);
        assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), false);
        await browser("click", "label[for=rating-4]");
        await browser("fill", "#body", "Kettle pours well.");
        await browser("click", "#submit-btn");
        await browser("wait", "#next-btn:not([hidden]):enabled");
        await browser("click", "#next-btn");
        assert.deepEqual(await state(), { ...draft, disabled: 2 });
        assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), true);
        await inspect("document.querySelector('form').requestSubmit()");
        assert.equal(
          await inspect("document.querySelector('[name=productId]:checked').dataset.reviewed"),
          editing ? "1" : "0",
        );
        assert.deepEqual(
          submissions.slice(before).map(({ input }) => input.productId),
          ["p0", "p1"],
        );
        assert.equal(uploads.length, filesBefore);
        const checksBefore = checks.length;
        const attempt = submissions[before];
        const marker = await inspect("history.state.reviewAttempts");
        assert.equal(Object.keys(marker).length, 1);
        assert.match(Object.keys(marker)[0], /^[A-Za-z0-9_-]{43}$/);
        assert.deepEqual(Object.values(marker), [attempt.commandId]);
        assert.match(attempt.commandId, /^[0-9a-f-]{36}$/);
        assert.equal(await inspect("localStorage.length + sessionStorage.length"), 0);
        await browser("reload");
        assert.deepEqual(await inspect("history.state"), { reviewAttempts: marker });
        assert.equal(checks.length, checksBefore, "No automatic status check");
        assert.deepEqual(await state(), {
          product: "p0",
          rating: "",
          title: "",
          text: "",
          author: "",
          photos: 0,
          answer: "",
          disabled: 2,
        });
        assert.equal(
          await inspect("document.querySelector('#submit-btn').disabled"),
          true,
          "Reload must not enable a duplicate",
        );
        assert.equal(await inspect("document.querySelector('#writing-toggle').hidden"), true);
        const messages = FORM_STRINGS[locale].client;
        assert.equal(
          await inspect("document.querySelector('#check-btn').textContent"),
          messages.checkReceipt,
        );
        assert.equal(
          await inspect("document.querySelector('#status').textContent"),
          messages.pendingReceipt,
        );
        assert.equal(await inspect("document.documentElement.scrollWidth <= innerWidth"), true);
        receiptGate = Promise.withResolvers();
        await browser("click", "#check-btn");
        await inspect(`(() => {
          document.querySelector('#check-btn').click();
          document.querySelector('[name=productId][value=p1]').click();
          document.querySelector('form').requestSubmit();
        })()`);
        assert.equal((await state()).product, "p0");
        receiptGate.resolve();
        await browser("wait", "#status[data-tone=error]");
        receiptGate = undefined;
        assert.equal(await inspect("document.activeElement.id"), "status");
        assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), true);
        assert.deepEqual(await inspect("history.state.reviewAttempts"), marker);
        assert.equal(checks.length, checksBefore + 1);
        expired = mode === "server-error";
        await inspect("document.querySelector('#check-btn').focus()");
        await browser("press", "Enter");
        if (expired) {
          await browser("wait", "#status[data-tone=error]");
          assert.equal(
            await inspect("document.querySelector('#status').textContent"),
            messages.submitErrors[410],
          );
          assert.equal(await inspect("document.querySelector('#submit-btn').disabled"), true);
          assert.deepEqual(await inspect("history.state.reviewAttempts"), marker);
          assert.equal(submissions.length, before + 2);
          assert.equal(uploads.length, filesBefore);
          console.info(
            JSON.stringify({
              width,
              scheme,
              locale,
              mode,
              submissions: 2,
              uploads: 0,
              reload: true,
              checks: 2,
              expired: true,
            }),
          );
          continue;
        }
        await browser("wait", "#done-view:not([hidden])");
        assert.equal(await inspect("document.activeElement.id"), "done-view");
        assert.equal(
          await inspect("document.querySelector('#done-product').textContent"),
          "Stoneware mug",
        );
        assert.equal(await inspect("document.querySelector('#recovery-note').hidden"), false);
        assert.deepEqual(await inspect("history.state.reviewAttempts"), {});
        const check = { token: attempt.token, productId: "p0", commandId: attempt.commandId };
        assert.deepEqual(checks.slice(checksBefore), [check, check]);
        assert.equal(submissions.length, before + 2);
        assert.equal(uploads.length, filesBefore);
        console.info(
          JSON.stringify({
            width,
            scheme,
            locale,
            mode,
            submissions: 2,
            uploads: 0,
            reload: true,
            checks: 2,
          }),
        );
      } finally {
        resume.resolve();
        receiptGate?.resolve();
        receiptGate = undefined;
        interruption = undefined;
        expired = false;
      }
    }
    if (width === 390) {
      for (const language of SUPPORTED_LOCALES) {
        await browser("open", url + "?lang=" + language);
        const before = requestCount;
        const { duration, feature, durationTerms } = FORM_STRINGS[language].client.writing;
        const result = await inspect(`(() => {
          const button=document.querySelector('#writing-toggle');
          const text=document.querySelector('#body');
          const questions=[];
          const draft="…";
          text.value=draft;
          for (const star of [1,2,3,4,5]) {
            document.querySelector('#rating-'+star).click();
            button.click();
            questions.push(document.querySelector('#writing-question').textContent);
            button.click();
            if(text.value!==draft) throw new Error("Draft changed");
          }
          text.value=${JSON.stringify(durationTerms[0])};
          button.click();
          return {questions,followUp:document.querySelector('#writing-question').textContent,overflow:document.documentElement.scrollWidth>innerWidth};
        })()`);
        assert.deepEqual(
          result,
          { questions: Array(5).fill(duration), followUp: feature, overflow: false },
          language,
        );
        assert.equal(requestCount, before);
      }
      console.info(
        JSON.stringify({
          width,
          writingLocales: SUPPORTED_LOCALES.length,
          ratings: 5,
          requests: 0,
        }),
      );
    }
  } finally {
    gate.resolve();
    await browser("close");
  }
}

try {
  if (process.argv.includes("--serve")) {
    console.info(
      process.argv.includes("--later-only")
        ? origin + "/v1/collect/later-preview?productId=p0"
        : url,
    );
    await once(process.stdin, "data");
    process.stdin.pause();
  } else {
    await verify(390, "light");
    await verify(1440, "dark");
    const offers = process.argv.includes("--offers-only");
    const later = process.argv.includes("--later-only");
    assert.equal(submissions.length, productsOnly || later ? 2 : offers ? 12 : 17);
    assert.equal(checks.length, productsOnly || offers || later ? 0 : 13);
    assert.equal(uploads.length, productsOnly || offers ? 0 : later ? 2 : 4);
  }
} finally {
  server.close();
}
