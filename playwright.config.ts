import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

// 本地开发环境若未单独下载 ms-playwright 缓存，自动回退系统 /usr/sbin/chromium（CI 不设置，走官方缓存）。
const systemChromium = !process.env.CI && existsSync("/usr/sbin/chromium") ? "/usr/sbin/chromium" : undefined;

export default defineConfig({
  testDir: "./qa",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "off",
    screenshot: "only-on-failure",
    ...(systemChromium ? { launchOptions: { executablePath: systemChromium } } : {}),
  },
  webServer: {
    command: "node scripts/visual-qa-server.mjs",
    port: 4173,
    reuseExistingServer: !process.env.CI,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
