import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, serializeStorage } from "../storage/atomic-file.js";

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
      const data = JSON.stringify({ version: 1, ...snapshot });
      return serializeStorage(path, () => atomicWriteFile(path, data));
    },
  };
}
