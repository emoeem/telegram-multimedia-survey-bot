import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { WORKSPACES } from "../../../admin/src/workspaces";

describe("PWA 缓存版本与后台壳层一致性守卫", () => {
  it("pwa.ts 的 CURRENT_CACHE 与 public/sw.js 的 CACHE 完全一致（防止主线程误删生效缓存）", () => {
    const swSource = readFileSync(join(process.cwd(), "admin", "public", "sw.js"), "utf8");
    const pwaSource = readFileSync(join(process.cwd(), "admin", "src", "pwa.ts"), "utf8");
    const swCache = swSource.match(/const\s+CACHE\s*=\s*"([^"]+)"/)?.[1];
    const pwaCache = pwaSource.match(/CURRENT_CACHE\s*=\s*"([^"]+)"/)?.[1];
    expect(swCache).toBeTruthy();
    expect(pwaCache).toBe(swCache);
  });

  it("Layout.tsx 顶栏面包屑覆盖 WORKSPACES 全部页签路由（不再漏配回退为「总览」）", () => {
    const layoutSource = readFileSync(join(process.cwd(), "admin", "src", "components", "Layout.tsx"), "utf8");
    for (const workspace of WORKSPACES) {
      for (const tab of workspace.tabs) {
        expect(
          layoutSource.includes(`"${tab.to}"`),
          `Layout.tsx 面包屑映射缺少工作区页签路径 ${tab.to}（${tab.label}）`,
        ).toBe(true);
      }
    }
  });

  it("Layout.tsx 对 creator 角色仅保留 surveys 工作区，不泄露无权限工作区图标", () => {
    const layoutSource = readFileSync(join(process.cwd(), "admin", "src", "components", "Layout.tsx"), "utf8");
    expect(layoutSource).toContain('WORKSPACES.filter((workspace) => workspace.id === "surveys")');
  });
});
