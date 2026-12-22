import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";

test("sidebar activity persists only message times and never changes configuration time", () => {
  const store = new Store(":memory:");
  try {
    const project = store.createProject({ name: "test", path: "." });
    const agent = store.createAgent({ projectId: project.id, provider: "codex", name: "inactive", config: {}, cwd: "." });
    assert.deepEqual(store.messageActivity(agent.id), { messageAt: 0, replyAt: 0 });
    store.recordMessage(agent.id, 100, false);
    assert.deepEqual(store.messageActivity(agent.id), { messageAt: 100, replyAt: 0 });
    store.recordMessage(agent.id, 200, true);
    store.recordMessage(agent.id, 180, false);
    store.recordMessage(agent.id, 100, true);
    store.recordMessage(agent.id, Number.NaN, true);
    assert.equal(store.getAgent(agent.id)?.updatedAt, agent.updatedAt);
    const latest = { messageAt: 200, replyAt: 200 };
    assert.deepEqual(store.listAgents({})[0].activity, latest);
    store.updateAgent(agent.id, { name: "renamed" });
    assert.deepEqual(store.messageActivity(agent.id), latest);
    store.recordMessage(agent.id, 250, false);
    assert.deepEqual(store.messageActivity(agent.id), { messageAt: 250, replyAt: 200 });
  } finally { store.close(); }
});
