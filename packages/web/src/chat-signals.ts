import type { Agent, Item } from "@casm/protocol";
import { lastMessageTime } from "./recent-agents.ts";
export type ChatSignal = { activity: number; messageAt?: number; replyAt?: number; unread: boolean; status: string; updatedAt: string; tail?: string };
export type ChatSignals = Record<string, ChatSignal>;
export const signalKey = (server: string, agent: string) => JSON.stringify([server, agent]);
const storageKey = "casm.chat-signals-v2";
export function readSignals(storage: Pick<Storage, "getItem">): ChatSignals {
  try {
    const current = storage.getItem(storageKey);
    const migrated = current === null;
    const parsed = JSON.parse(current ?? storage.getItem("casm.chat-signals") ?? "{}");
    return Object.fromEntries(Object.entries(parsed ?? {}).filter(([key, raw]) => {
      const s = raw as ChatSignal;
      return key.startsWith("[") && s && Number.isFinite(s.activity) && typeof s.unread === "boolean" && typeof s.status === "string" && typeof s.updatedAt === "string" && (s.messageAt === undefined || Number.isFinite(s.messageAt)) && (s.replyAt === undefined || Number.isFinite(s.replyAt));
    }).map(([key, value]) => [key, migrated ? { ...(value as ChatSignal), unread: false, tail: undefined } : value])) as ChatSignals;
  } catch { return {}; }
}
export function saveSignals(storage: Pick<Storage, "setItem">, signals: ChatSignals) {
  try { storage.setItem(storageKey, JSON.stringify(Object.fromEntries(Object.entries(signals).sort((a, b) => b[1].activity - a[1].activity).slice(0, 5000)))); } catch { /* Optional device state. */ }
}
// A first snapshot establishes a baseline, so installing this view does not
// label the entire existing archive unread. Later changes survive reload/offline.
export function observeSignal(previous: ChatSignal | undefined, agent: Pick<Agent, "status" | "updatedAt" | "activity">, reading: boolean, now = Date.now()): ChatSignal {
  const { status, updatedAt } = agent;
  const messageAt = Math.max(previous?.messageAt ?? 0, agent.activity?.messageAt ?? 0);
  const replyAt = Math.max(previous?.replyAt ?? 0, agent.activity?.replyAt ?? 0);
  const updated = Date.parse(updatedAt) || 0;
  if (!previous) return { activity: Math.max(updated, messageAt), unread: false, status, updatedAt, messageAt, replyAt };
  // No model process, transcript, or polling needed for an unselected chat.
  // A device's first snapshot after upgrading establishes the reply baseline.
  const newer = previous.replyAt !== undefined && replyAt > previous.replyAt;
  const unread = !reading && (previous.unread || newer);
  if (status === previous.status && updatedAt === previous.updatedAt && unread === previous.unread
      && previous.messageAt === messageAt && previous.replyAt === replyAt) return previous;
  return { ...previous, activity: Math.max(previous.activity, updated, messageAt, previous.status !== status ? now : 0),
    messageAt, replyAt, unread, status, updatedAt };
}
export function liveSignal(previous: ChatSignal | undefined, agent: Pick<Agent, "status" | "updatedAt">, reading: boolean, now = Date.now(), item?: Item): ChatSignal {
  const reply = item?.kind === "assistant" && item.text.trim() ? tailSignature(item) : undefined;
  return { ...previous, activity: Math.max(previous?.activity ?? 0, now),
    unread: reading ? false : !!previous?.unread || (reply !== undefined && reply !== previous?.tail),
    status: agent.status, updatedAt: agent.updatedAt, ...(reply !== undefined ? { tail: reply } : {}),
    replyAt: Math.max(previous?.replyAt ?? 0, reply && item ? lastMessageTime([item]) : 0),
    messageAt: Math.max(previous?.messageAt ?? 0, item ? lastMessageTime([item]) : 0) };
}

// Only a fingerprint is kept locally, not message text or attachments.
export function tailSignature(item: Item | undefined): string {
  if (!item) return "empty";
  const fields = item.kind === "tool" ? [item.status, item.output] : item.kind === "subagent" ? [item.status, item.summary, item.activity] : "text" in item ? [item.text] : [];
  const text = JSON.stringify(fields);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${item.id}:${item.kind}:${hash >>> 0}`;
}
export function sampleSignal(previous: ChatSignal | undefined, agent: Pick<Agent, "status" | "updatedAt">, item: Item | undefined, reading: boolean, { now = Date.now(), messageAt = item ? lastMessageTime([item]) : 0, trackUnread = true } = {}): ChatSignal {
  const base = previous ?? observeSignal(undefined, agent, false, now);
  const latest = Math.max(base.messageAt ?? 0, messageAt);
  if (!trackUnread) return base.messageAt === latest ? base : { ...base, messageAt: latest };
  const reply = item?.kind === "assistant" && item.text.trim() ? item : undefined;
  const tail = reply ? tailSignature(reply) : base.tail ?? "empty";
  const changed = !!reply && base.tail !== undefined && base.tail !== tail;
  const replyAt = Math.max(base.replyAt ?? 0, reply ? lastMessageTime([reply]) : 0);
  return { ...base, tail, replyAt, messageAt: latest, activity: Math.max(base.activity, Date.parse(item?.at ?? "") || 0, changed ? now : 0), unread: reading ? false : base.unread || changed };
}
