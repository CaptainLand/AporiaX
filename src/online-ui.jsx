import { TutorialLink } from "./help/TutorialLink.jsx";

// No sign-in service, update feed or account state in the local edition.
export { Fragment as AccountProvider } from "react";
export const useEditionProviders = records => records;
const Empty = () => null;
export { Empty as LocalAccountPanel, Empty as AccountSettings, Empty as CommunityMarketSettings,
  Empty as PersonalChatGPTPanel, Empty as AppUpdateToast, Empty as AppUpdateSidebar, Empty as updateToastKey };
export function AppUpdateControls() {
  return <TutorialLink section="download" />;
}
