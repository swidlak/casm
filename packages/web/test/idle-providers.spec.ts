import { readFileSync } from "node:fs";
import { test, expect, openNewAgent } from "./fixtures.ts";
import { testHome } from "./config.ts";

for (const legacy of [false, true]) {
  test("idle sidebar does not wake Cursor, Codex or Claude" + (legacy ? " on a legacy host" : ""), async ({ page }) => {
    const launches: string[] = [];
    let opened = "";
    let deliver!: (status: "running" | "idle") => void;
    await page.routeWebSocket("**", socket => {
      const server = socket.connectToServer();
      const lists = new Set<number>();
      let cursor = "";
      socket.onMessage(raw => {
        const req = JSON.parse(String(raw));
        if (req.method === "agent.list") lists.add(req.id);
        if (["agent.history", "agent.commands", "agent.wait", "agent.usage", "agent.find", "agent.subagents", "provider.catalog", "provider.limits"].includes(req.method)) {
          launches.push(req.method + ":" + (req.params.provider || req.params.id));
        }
        server.send(raw);
      });
      server.onMessage(raw => {
        const result = JSON.parse(String(raw));
        if (lists.delete(result.id)) {
          for (const agent of result.result.agents) {
            if (legacy) delete agent.activity;
            if (agent.name === "Agent 00") opened = agent.id;
            else if (agent.name === "Agent 01") { cursor = agent.id; agent.provider = "cursor"; }
            else if (agent.name === "Agent 02") agent.provider = "codex";
          }
        }
        socket.send(JSON.stringify(result));
      });
      deliver = status => socket.send(JSON.stringify({ jsonrpc: "2.0", method: "agent.status", params: {
        agentId: cursor, status, ...(!legacy && { activity: { messageAt: 1, replyAt: status === "idle" ? 1 : 0 } }),
      } }));
    });
    await page.goto("/");
    await page.getByLabel("Server token").fill(readFileSync(testHome + "/web-token", "utf8"));
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const row = page.getByRole("button", { name: /Agent 00/ });
    await expect(row).toBeVisible();
    await page.getByRole("button", { name: /Show \d+ more chats/ }).first().click();
    await page.getByRole("button", { name: "Show recent chats" }).first().click();
    deliver("running"); deliver("idle");
    await page.waitForTimeout(1800);
    expect(launches).toEqual([]);
    await row.click();
    await expect(page.getByText(/Message 319/).first()).toBeVisible();
    expect(launches.filter(c => c.startsWith("agent.history"))).toEqual(["agent.history:" + opened]);
    expect(launches.filter(c => c.startsWith("provider."))).toEqual(["provider.catalog:claude"]);
    expect(launches.filter(c => c.startsWith("agent.commands"))).toEqual([]);
    const count = launches.length;
    const composer = page.getByLabel("Message", { exact: true });
    await composer.fill("send once");
    await composer.press("Enter");
    await expect(page.getByText("echo: send once", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      for (let i = 0; i < 4; i++) {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    deliver("running"); deliver("idle");
    await page.waitForTimeout(600);
    expect(launches).toHaveLength(count);
    await page.getByLabel("Message", { exact: true }).fill("/rev");
    await expect.poll(() => launches.filter(x => x === "agent.commands:" + opened).length).toBe(1);
    await page.getByLabel("Message", { exact: true }).fill("");
    await openNewAgent(page);
    await expect(page.getByRole("combobox", { name: "Model", exact: true })).toBeVisible();
    expect(launches.some(c => c.endsWith(":cursor") || c.endsWith(":codex"))).toBe(false);
  });
}

test("reopening slash commands recovers from a failed lookup", async ({ page }) => {
  let calls = 0;
  await page.routeWebSocket("**", socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const req = JSON.parse(String(raw));
      if (req.method === "agent.commands" && ++calls === 1) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: 1003, message: "offline" } }));
        return;
      }
      server.send(raw);
    });
  });
  await page.goto("/");
  await page.getByLabel("Server token").fill(readFileSync(testHome + "/web-token", "utf8"));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Agent 00/ }).click();
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("/rev");
  await expect(page.getByText(/Agent commands unavailable/)).toBeVisible();
  await input.fill("");
  await input.fill("/rev");
  await expect(page.getByRole("listbox", { name: "Slash commands" })).toContainText("/review");
  await expect(page.getByText(/Agent commands unavailable/)).toHaveCount(0);
  expect(calls).toBe(2);
});

test.describe("Codex only", () => {
  test.use({ scenario: "codex-only", defaultProvider: "codex" });
  test("sending in Codex never opens dormant Cursor and Claude conversations", async ({ page }) => {
    const calls: string[] = [];
    let selected = "";
    await page.routeWebSocket("**", socket => {
      const server = socket.connectToServer();
      socket.onMessage(data => {
        const { method, params } = JSON.parse(String(data));
        if (method === "agent.subscribe") selected = params.id;
        if (["agent.history", "agent.commands", "agent.find", "agent.usage", "provider.catalog", "provider.limits"].includes(method))
          calls.push(method + ":" + (params.id ?? params.provider));
        server.send(data);
      });
    });
    await page.goto("/");
    await page.getByLabel("Server token").fill(readFileSync(testHome + "/web-token", "utf8"));
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const row = (n: string) => page.getByRole("button", { name: new RegExp("Agent " + n) });
    await expect(row("01").locator(".provider-icon")).toHaveAttribute("aria-label", "Cursor");
    await expect(row("02").locator(".provider-icon")).toHaveAttribute("aria-label", "Claude");
    await expect(row("00").locator(".provider-icon")).toHaveAttribute("aria-label", "Codex");
    await row("00").click();
    await expect(page.getByText(/Message 319/).first()).toBeVisible();
    await page.getByLabel("Message", { exact: true }).fill("check");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("echo: check", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(1800);
    expect(selected).not.toBe("");
    expect(calls.sort()).toEqual(["agent.history:" + selected, "provider.catalog:codex"]);
  });
});
