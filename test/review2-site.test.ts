import { expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { createTestEnv } from "./helpers.js";

/** Things the site said that stopped being true when the features behind them changed. The behaviour has its own tests. */
it("the site says what the app does about a line of reviews, a spoken number and a photo of a document", async () => {
  const t = await createTestEnv({ CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15125550100" });
  const app = await buildServer(t.ctx);
  const page = async (url: string) => (await app.inject({ url })).body.replace(/&#39;/g, "'");
  expect(await page("/how-it-works")).toContain("a 1 or 2 star review goes ahead of the happy ones"); // promptNext in reviews.ts
  expect(await page("/missed-calls")).toContain("If they say a different one, you get that too"); // "Number they gave" in calls/service.ts
  expect(await page("/questions")).toContain("looks like it shows a document or someone's details"); // holdBack in photos.ts
});
