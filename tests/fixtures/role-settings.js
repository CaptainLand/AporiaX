import { defaultRoleSettings } from '../../shared/professional-roles.js';

// Tests of an opt-in preset must not depend on the shipping defaults.
export function withPresets(...ids) {
  const settings = defaultRoleSettings();
  for (const profile of settings.profiles) if (ids.includes(profile.id)) profile.enabled = true;
  return settings;
}
