# Review request email previews

In Studio, open Collect and choose Email template. The preview starts with the language saved in Widgets. If the profile has no language, the email uses English. Preview language lets an operator inspect any of the 18 supported email locales. Select Store language to return to the saved language. These controls do not modify the profile, change a draft or schedule messages.

Switch between First email, Reminder and Last reminder to compare subject lines. The editor shows the localized default for fields that still match their original defaults. Custom text stays as written. A custom reminder subject applies to both reminders. The editor checks the active plan and the enabled coupon program before displaying reward text. If the editor cannot verify the plan or load the program, the preview omits the disclosure. The server checks its own permissions and program at render time.

The Mobile preview fits a phone up to 375 pixels wide. Desktop shows the 600-pixel frame and allows horizontal scrolling when necessary. Configure `REVIEWS_PUBLIC_API_URL` for clickable sample links in live Studio. Without that public base URL the editor leaves relative links inactive. Configured links open the token-free example in the displayed language. Product and star selections survive. Submissions and unsubscribe actions are disabled on this example.

## Test messages

Only an explicit operator action requests a test message. That request carries the selected step, draft and displayed language together. Changing the language while a test is pending does not change the recorded language of that test. A capture confirms only local rendering. A queued Campaigns message is still pending. The operator receipt shows the adapter and separates queue acceptance from a sent message. When Klaviyo handles the event, its configured flow controls the final message. Do not use a preview to infer provider acceptance, inbox appearance or delivery.

## Verify locally

With PostgreSQL 18 and the repository dependencies installed, unset TEST_DATABASE_URL. The following checks use synthetic data and a local capture provider. The browser rehearsal permits only local reads. It opens the sample Studio, changes the preview without saving and captures a test addressed to a reserved example domain. No live provider configuration is required.

```sh
REVIEWS_EMAIL_PREVIEW_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/request-preview-language.test.ts test/api/email-templates.test.ts test/api/hosted-review-form.test.ts test/domain/w2a-email-locale.test.ts
pnpm --dir apps/admin exec vitest run --maxWorkers=1 test/w0b-email-template.test.tsx test/sample-request-language.test.ts
pnpm build:admin
node scripts/check-email-preview.mjs
```

The benchmark uses 100 sequential requests per host and language case. It measures the in-process handler and PostgreSQL, including request construction and response decoding. These observations exclude browser rendering, internet transit and providers. The browser check needs Playwright Core and Chromium. Pass an optional directory for screenshots.
