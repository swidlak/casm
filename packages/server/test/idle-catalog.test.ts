import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { AgentManager } from "../src/agents.ts";
import { claudeProvider } from "../src/providers/claude.ts";
import { codexProvider } from "../src/providers/codex.ts";
import { cursorProvider } from "../src/providers/cursor.ts";
import type { Provider } from "../src/providers/types.ts";

test("mode checks reuse each static provider's modes without booting its model catalog", async () => {
  const store = new Store(":memory:");
  let calls = 0;
  const providers = [cursorProvider(), codexProvider(), claudeProvider()].map(p => ({
    ...p, async catalog() { calls++; throw new Error("idle provider opened"); },
  }));
  const manager = new AgentManager(store, new Map(providers.map(p => [p.id, p])), () => {});
  try {
    for (const p of providers) {
      assert.ok(p.fixedModes?.length);
      assert.equal(await manager.modes(p.id), p.fixedModes);
    }
    assert.ok((await manager.modes("cursor"))?.some(m => m.id === "ask"));
    assert.equal(calls, 0);
  } finally { await manager.shutdown(); store.close(); }
});

test("dynamic modes use one catalog and a stale failed read cannot invalidate a newer refresh", async () => {
  const store = new Store(":memory:");
  let calls = 0;
  const first = Promise.withResolvers<never>();
  const dynamic: Provider = {
    ...cursorProvider(), fixedModes: undefined,
    async catalog() {
      if (++calls === 1) return first.promise;
      return { models: [], modes: [{ id: "dynamic" }] };
    },
  };
  const manager = new AgentManager(store, new Map([[dynamic.id, dynamic]]), () => {});
  try {
    const attempt = manager.modes(dynamic.id);
    await manager.catalog(dynamic.id, true);
    first.reject(new Error("outdated"));
    assert.equal(await attempt, null);
    assert.deepEqual(await manager.modes(dynamic.id), [{ id: "dynamic" }]);
    assert.deepEqual(await manager.modes(dynamic.id), [{ id: "dynamic" }]);
    assert.equal(calls, 2);
  } finally { await manager.shutdown(); store.close(); }
});
