import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CasmClient } from "@casm/client";
import type { Item } from "@casm/protocol";
import { Store } from "../src/db.ts";
import { AgentManager } from "../src/agents.ts";
import { startServer } from "../src/server.ts";
import type { Provider } from "../src/providers/types.ts";

const attemptStart = Date.parse("2026-01-02T03:04:05.300Z");
const at = new Date(attemptStart - 300).toISOString();
const answered: Item[] = [
  { id: "u", kind: "user", text: "prompt", at },
  { id: "a", kind: "assistant", text: "done", at },
];

function fixture(t: TestContext, providerId: Provider["id"] = "codex") {
  const home = mkdtempSync(join(tmpdir(), "casm-queue-"));
  const store = new Store(":memory:");
  const project = store.createProject({ name: "test", path: home });
  const reads: string[] = [];
  const sent: string[] = [];
  const replies = new Map<string, () => Item[] | Promise<Item[]>>();
  const provider: Provider = {
    id: providerId,
    open() {
      return {
        send(text) { sent.push(text); }, shell() {}, async interrupt() {}, async close() {},
      };
    },
    async history(sid) { reads.push(sid); return replies.get(sid)?.() ?? []; },
    async catalog() { throw new Error("unexpected catalog"); },
    async commands() { return []; }, async usage() { return null; },
  };
  const create = (sid: string) => {
    const a = store.createAgent({ projectId: project.id, provider: providerId, name: sid, config: {}, cwd: home });
    store.updateAgent(a.id, { nativeSessionId: sid });
    return a.id;
  };
  const failed = (agentId: string, text = "prompt", notBefore: string | null = null) =>
    store.addPending({ agentId, text, reason: "failed", notBefore, note: "test", attemptStart });
  const queue = (agentId: string, text: string) =>
    store.addPending({ agentId, text, reason: "queued", notBefore: null, note: null });
  const cleanup = () => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  };
  const manager = () => {
    const instance = new AgentManager(store, new Map([[provider.id, provider]]), () => {});
    t.after(async () => { await instance.shutdown(); cleanup(); });
    return instance;
  };
  const connect = async () => {
    const token = store.createToken("test");
    const server = await startServer({ store, providers: [provider], host: "127.0.0.1", port: 0, version: "test", home });
    const client = await CasmClient.connect("ws://127.0.0.1:" + server.port, token);
    t.after(async () => { client.close(); await server.close(); cleanup(); });
    return client;
  };
  return { store, create, reads, sent, replies, failed, queue, manager, connect, home };
}

for (const provider of ["codex", "cursor"] as const) test(provider + " checks timed retries but never polls a held failure", async t => {
  const f = fixture(t, provider);
  const a = f.create("manual");
  const manual = f.failed(a);
  const auto = f.failed(f.create("scheduled"), "prompt", new Date(Date.now() + 60_000).toISOString());
  f.replies.set("scheduled", () => answered);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  manager.runDuePending();
  manager.runDuePending();
  assert.deepEqual(f.reads, ["scheduled"]);
  assert.equal(f.store.getPending(auto.id), undefined);
  assert.deepEqual(f.store.getPending(manual.id), manual);
  assert.deepEqual(f.sent, []);
});

for (const method of ["agent.retryPending", "agent.steerPending"] as const) {
  test(method + " checks the original session across restart and never repeats an answered prompt", async t => {
    const f = fixture(t, "cursor");
    const id = f.create("original");
    const m = f.failed(id);
    const late: Item[] = Array.from({ length: 60 }, (_, i) => ({ kind: "notice", id: String(i), level: "info", text: "later" }));
    f.replies.set("original", () => [...answered, ...late]);
    const client = await f.connect();
    assert.deepEqual(f.reads, []);
    await client.call("agent.restart", { id });
    await assert.rejects(client.call(method, { id, messageId: m.id }), /already answered/);
    assert.deepEqual(f.reads, ["original"]);
    assert.equal(f.store.getPending(m.id), undefined);
    assert.deepEqual(f.sent, []);
  });

  test(method + " keeps a failed read pending then sends an unanswered prompt exactly once", async t => {
    const f = fixture(t);
    const id = f.create("old");
    const m = f.failed(id);
    f.replies.set("old", () => { throw new Error("read failed"); });
    const client = await f.connect();
    await assert.rejects(client.call(method, { id, messageId: m.id }), /Nothing sent/);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.store.getPending(m.id), m);
    f.replies.set("old", () => answered.map(item => ({ ...item, at: "2020-01-01T00:00:00Z" })));
    await client.call(method, { id, messageId: m.id });
    await assert.rejects(client.call(method, { id, messageId: m.id }), /no such pending/);
    assert.deepEqual(f.sent, ["prompt"]);
  });
}

for (const atStartup of [true, false]) {
  test("an answered failure releases the next send once " + (atStartup ? "on startup" : "after startup"), async t => {
    const f = fixture(t, "cursor");
    const id = f.create("held");
    f.failed(id);
    if (atStartup) f.queue(id, "next");
    f.replies.set("held", () => answered);
    const client = await f.connect();
    if (!atStartup) {
      assert.deepEqual(f.reads, []);
      await client.call("agent.send", { id, text: "next" });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.reads, ["held"]);
    assert.deepEqual(f.sent, ["next"]);
    assert.deepEqual(f.store.listPending(id), []);
  });
}

test("a failed check with a backlog does not start a provider on every sweep", async t => {
  const f = fixture(t);
  const id = f.create("offline");
  f.failed(id);
  f.queue(id, "next");
  f.replies.set("offline", () => { throw new Error("offline"); });
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 10; i++) manager.runDuePending();
  assert.deepEqual(f.reads, ["offline"]);
  assert.deepEqual(f.sent, []);
  assert.equal(f.store.listPending(id).length, 2);
});

test("consecutive steers share a reply timestamped before the failure was saved", async t => {
  const f = fixture(t);
  const id = f.create("steers");
  const m = f.failed(id);
  assert.ok(Date.parse(m.createdAt) > attemptStart);
  f.replies.set("steers", () => [answered[0], { kind: "user", id: "b", text: "also", at }, answered[1]]);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  await assert.rejects(manager.retryPending(id, m.id), /already answered/);
  assert.equal(f.store.getPending(m.id), undefined);
  assert.deepEqual(f.sent, []);
});

test("a later independent send cannot answer an earlier failed prompt", async t => {
  const f = fixture(t);
  const id = f.create("separate");
  const m = f.failed(id);
  const later = new Date(Date.parse(m.createdAt) + 10_000).toISOString();
  f.replies.set("separate", () => [answered[0], { kind: "user", id: "b", text: "new", at: later }, { ...answered[1], at: later }]);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  await manager.retryPending(id, m.id);
  assert.deepEqual(f.sent, ["prompt"]);
});

test("undated native user IDs distinguish an answered attempt from an ambiguous replay", async t => {
  const f = fixture(t);
  const id = f.create("exact");
  const m = f.store.addPending({ agentId: id, text: "prompt", reason: "failed", notBefore: null, note: null,
    attemptStart, attemptItemId: "native-id" });
  f.replies.set("exact", () => [
    { kind: "user", id: "native-id", text: "prompt" }, { kind: "assistant", id: "answer", text: "done" },
    { kind: "user", id: "later", text: "prompt" },
  ]);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  await assert.rejects(manager.retryPending(id, m.id), /already answered/);
  assert.deepEqual(f.sent, []);
});

test("archived retries stay asleep until restore, then check before sending", async t => {
  const f = fixture(t);
  const id = f.create("archived");
  const row = f.failed(id, "prompt", new Date(0).toISOString());
  f.store.updateAgent(id, { archived: true });
  f.replies.set("archived", () => answered);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  manager.runDuePending();
  assert.deepEqual(f.reads, []);
  f.store.updateAgent(id, { archived: false });
  manager.runDuePending();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.reads, ["archived"]);
  assert.equal(f.store.getPending(row.id), undefined);
  assert.deepEqual(f.sent, []);
});

for (const reason of ["offline", "undated", "legacy"] as const) {
  test("a timed retry stays held on " + reason + " evidence, without polling", async t => {
    const f = fixture(t);
    const id = f.create("unknown");
    const notBefore = new Date(0).toISOString();
    const m = reason === "legacy"
      ? f.store.addPending({ agentId: id, text: "prompt", reason: "failed", notBefore, note: null })
      : f.failed(id, "prompt", notBefore);
    f.replies.set("unknown", () => {
      if (reason === "offline") throw new Error("offline");
      if (reason === "legacy") return answered;
      return answered.map(item => ({ ...item, at: undefined }));
    });
    const manager = f.manager();
    await manager.dropAnsweredFailed();
    manager.runDuePending();
    manager.runDuePending();
    assert.deepEqual(f.reads, ["unknown"]);
    const held = f.store.getPending(m.id)!;
    assert.equal(held.notBefore, null);
    assert.match(held.note!, /Nothing sent/);
    assert.deepEqual(f.sent, []);
    manager.editPending(id, m.id, "updated");
    await manager.retryPending(id, m.id);
    assert.deepEqual(f.sent, ["updated"]);
  });
}

test("a stale verification never removes an edit or resurrects a cancellation", async t => {
  const f = fixture(t);
  const id = f.create("old");
  const change = f.failed(id);
  const cancel = f.failed(id, "cancel");
  const history = Promise.withResolvers<Item[]>();
  f.replies.set("old", () => history.promise);
  const manager = f.manager();
  await manager.dropAnsweredFailed();
  const attempt = manager.retryPending(id, change.id);
  await assert.rejects(manager.steerPending(id, change.id), /already checking/);
  manager.editPending(id, change.id, "updated");
  manager.cancelPending(id, cancel.id);
  history.resolve(answered);
  await assert.rejects(attempt, /changed/);
  assert.equal(f.store.getPending(change.id)?.text, "updated");
  assert.equal(f.store.getPending(cancel.id), undefined);
  assert.deepEqual(f.sent, []);
});

test("a requested transcript backfills old message dates without marking old replies unread", async t => {
  const f = fixture(t);
  const id = f.create("legacy");
  const at = "2026-01-01T00:00:00.000Z";
  f.replies.set("legacy", () => [{ ...answered[1], at }, { kind: "notice", level: "info", id: "new", at: "2026-02-01", text: "notice" }]);
  const manager = f.manager();
  assert.deepEqual(manager.listWithStatus({})[0].activity, { messageAt: 0, replyAt: 0 });
  assert.deepEqual(f.reads, []);
  await manager.history(id);
  assert.deepEqual(manager.listWithStatus({})[0].activity, { messageAt: Date.parse(at), replyAt: 0 });
  assert.deepEqual(f.reads, ["legacy"]);
});

test("one projected query replaces per-agent pending lookups, preserving queue state and order", async t => {
  const f = fixture(t);
  const c = f.create("held"), x = f.create("limit");
  for (let i = 0; i < 50; i++) f.create("idle-" + i);
  const manager = f.manager();
  const later = new Date(Date.now() + 60_000).toISOString();
  f.failed(c, "must not be in projected rows");
  f.queue(c, "another");
  f.store.addPending({ agentId: x, text: "limited", reason: "limit", notBefore: later, note: "limit" });
  const expected = f.store.listAgents().map(a => manager.withStatus(a));
  const pending = t.mock.method(f.store, "listPending");
  const projected = t.mock.method(f.store, "pendingForList");
  assert.deepEqual(manager.listWithStatus({}), expected);
  assert.equal(pending.mock.callCount(), 0);
  assert.equal(projected.mock.callCount(), 1);
  assert.deepEqual(Object.keys(f.store.pendingForList().get(c)![0]).sort(), ["notBefore", "note", "reason"]);
  assert.deepEqual(f.reads, []);
});
