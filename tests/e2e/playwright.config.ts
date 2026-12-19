import { defineConfig, devices } from "@playwright/test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const configDir = dirname(fileURLToPath(import.meta.url));
const ci = process.env.CI !== undefined && process.env.CI !== "" && process.env.CI !== "false" && process.env.CI !== "0";

export default defineConfig({
  testDir: join(configDir, "specs"),
  outputDir: join(configDir, "test-results"),
  fullyParallel: false,
  workers: 1,
  retries: ci ? 1 : 0,
  failOnFlakyTests: true,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  globalTimeout: 15 * 60_000,
  reporter: [
    ["list"],
    ["html", { outputFolder: join(configDir, "playwright-report"), open: "never" }],
  ],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    serviceWorkers: "block",
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    colorScheme: "light",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 800 },
        locale: "en-US",
        colorScheme: "light",
      },
    },
  ],
});
