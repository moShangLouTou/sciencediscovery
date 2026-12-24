import { defineConfig, devices } from "@playwright/test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "../../../apps/desktop");

export default defineConfig({
  testDir: here,
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: resolve(here, "../../../.tmp/r/issue-1590-test-results"),
  use: {
    baseURL: "http://127.0.0.1:4178",
    viewport: { width: 1600, height: 1000 },
    locale: "zh-CN",
    trace: "off",
    screenshot: "off",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1000 }, locale: "zh-CN" },
    },
  ],
  webServer: {
    command: "pnpm exec vite --host 127.0.0.1 --port 4178 --strictPort",
    cwd: desktopDir,
    env: {
      SCIENCE_AGENT_API_URL: "http://127.0.0.1:4398",
      VITE_ACCOUNTS_API: "http://127.0.0.1:4178/accounts",
    },
    url: "http://127.0.0.1:4178",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
