import { contrast, PRESET_COLORS, themeTokens, validateTheme } from "../../shared/appearance.js";

const baseTokens = {
  light: ["#f3f4f6", "#eceef1", "#dde0e5", "#d7d9dd", "#6f737a", "#5e646c", "#0865ae", "#006bbb"],
  dark: ["#1a1d20", "#26282c", "#2e3034", "#505357", "#8f9297", "#b1b4b9", "#7ac3ff", "#4c9deb"],
};

export function petChatTheme(value) {
  const base = (typeof value === "object" ? value?.base : value) === "dark" ? "dark" : "light";
  let colors = PRESET_COLORS[base];
  let tokens = baseTokens[base], actionText;
  if (value?.colors) {
    try {
      const theme = validateTheme({ name: "Desktop chat", base, colors: value.colors });
      colors = theme.colors;
      const custom = themeTokens(theme);
      tokens = ["--gray-3", "--gray-5", "--gray-6", "--gray-8", "--gray-10", "--gray-11", "--accent-11", "--accent-10"].map(key => custom[key]);
      actionText = custom["--theme-accent-contrast"];
    } catch { /* Invalid custom colors never leak into style properties. */ }
  }
  const [raised, hover, border, focus, muted, secondary, link, actionHover] = tokens;
  actionText ||= contrast("#ffffff", colors.accent) >= 4.5 ? "#ffffff" : "#000000";
  return {
    scheme: base, bg: colors.background, panel: colors.panel, text: colors.text,
    raised, hover, border, focus, muted, secondary, accent: link,
    action: colors.accent, "action-hover": actionHover, "action-text": actionText,
    "action-hover-text": contrast("#ffffff", actionHover) >= 4.5 ? "#ffffff" : "#000000",
    notice: base === "dark" ? "#e8be80" : "#88601e",
  };
}
