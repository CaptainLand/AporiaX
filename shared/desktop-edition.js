// The local distribution supplies its own module at build time, never via an environment switch.
export { localEdition, desktopAppId } from "./edition-config.js";
export const isAccountProvider = provider => [provider?.id, provider?.kind, provider?.source]
  .some(value => value === "aporia-cloud" || value === "chatgpt-personal");
