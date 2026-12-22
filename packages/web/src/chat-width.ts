import { createContext, useContext } from "react";

export type ChatWidth = "wide" | "classic";

const storageKey = "casm.chat-width";

export function readChatWidth(storage: Pick<Storage, "getItem">): ChatWidth {
  try { return storage.getItem(storageKey) === "classic" ? "classic" : "wide"; }
  catch { return "wide"; }
}

export function writeChatWidth(storage: Pick<Storage, "setItem">, value: ChatWidth) {
  try { storage.setItem(storageKey, value); } catch { /* Private browsing or full storage. */ }
}

export const ChatWidthContext = createContext<{
  width: ChatWidth;
  change: (width: ChatWidth) => void;
} | null>(null);

export function useChatWidth() {
  const value = useContext(ChatWidthContext);
  if (!value) throw new Error("Chat width needs a provider");
  return value;
}
