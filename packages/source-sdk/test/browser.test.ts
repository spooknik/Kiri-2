import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withBrowser } from "../src/browser.js";

const tempDirs: string[] = [];

function makePluginWithPlaywright(playwrightSource: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kiri-sdk-browser-"));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "test-plugin" }));
  const pwDir = path.join(dir, "node_modules", "playwright");
  mkdirSync(pwDir, { recursive: true });
  writeFileSync(
    path.join(pwDir, "package.json"),
    JSON.stringify({ name: "playwright", main: "index.cjs" }),
  );
  writeFileSync(path.join(pwDir, "index.cjs"), playwrightSource);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("browser.withBrowser / loadPlaywright", () => {
  it("loads a CJS playwright package from KIRI_PLUGIN_DIR cleanly", async () => {
    const pluginDir = makePluginWithPlaywright(`
      module.exports = {
        chromium: {
          async launch(options) {
            return {
              options,
              async newContext() { throw new Error("unused"); },
              async close() {},
            };
          },
        },
      };
    `);

    const launched = await withBrowser(
      async (browser) => (browser as unknown as { options: Record<string, unknown> }).options,
      {
        env: {
          KIRI_PLUGIN_DIR: pluginDir,
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/ms-playwright/chrome-headless-shell",
        },
      },
    );

    expect(launched).toMatchObject({
      headless: true,
      executablePath: "/ms-playwright/chrome-headless-shell",
    });
  });

  it("unwraps default.chromium when a wrapper module exports on .default", async () => {
    const pluginDir = makePluginWithPlaywright(`
      module.exports = {
        default: {
          chromium: {
            async launch() {
              return {
                async newContext() { throw new Error("unused"); },
                async close() {},
              };
            },
          },
        },
      };
    `);

    const ok = await withBrowser(async () => "launched", {
      env: { KIRI_PLUGIN_DIR: pluginDir },
    });
    expect(ok).toBe("launched");
  });

  it("surfaces the original load error instead of reporting playwright is not installed", async () => {
    const pluginDir = makePluginWithPlaywright(`
      const err = new Error("Access to /proc/sys/fs/binfmt_misc/WSLInterop denied");
      err.code = "ERR_ACCESS_DENIED";
      throw err;
    `);

    await expect(
      withBrowser(async () => "unreachable", {
        env: { KIRI_PLUGIN_DIR: pluginDir },
      }),
    ).rejects.toThrow(/ERR_ACCESS_DENIED|WSLInterop/);
  });
});
