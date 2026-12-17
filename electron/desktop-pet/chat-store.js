import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, serializeStorage } from "../storage/atomic-file.js";

const MAX_PERSISTED_PET_MESSAGES = 500;

export function createDesktopPetChatStore(dataDirectory) {
  const pathFor = () => join(dataDirectory(), "security", "desktop-pet-chat.json");
  return {
    async load() {
      try {
        const value = JSON.parse(await readFile(pathFor(), "utf8"));
        if (value?.version !== 1 || !Array.isArray(value.messages)) throw new Error("Invalid desktop chat history");
        return value;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    save(snapshot) {
      const path = pathFor();
      const messages = Array.isArray(snapshot?.messages) && snapshot.messages.length > MAX_PERSISTED_PET_MESSAGES
        ? snapshot.messages.slice(-MAX_PERSISTED_PET_MESSAGES)
        : snapshot?.messages;
      const data = JSON.stringify({ version: 1, ...snapshot, ...(messages ? { messages } : {}) });
      return serializeStorage(path, () => atomicWriteFile(path, data));
    },
  };
}
