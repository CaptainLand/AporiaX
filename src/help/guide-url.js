export const USER_GUIDE_URL = "https://captainland.github.io/AporiaX_web/";
export function userGuideUrl(section = "") {
  return USER_GUIDE_URL + "#" + (["api-key", "download"].includes(section) ? section : "guide");
}
