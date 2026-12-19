import { afterAll, afterEach } from "vitest";
import { cleanupTestDbs, closeAdminDb } from "./helpers.js";

// On real Postgres every test gets fresh databases; close and drop them after each test.
afterEach(async () => {
  await cleanupTestDbs();
});
afterAll(async () => {
  await closeAdminDb();
});
