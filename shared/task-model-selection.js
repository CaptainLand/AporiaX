// Model IDs can be identical across Providers but use different credentials and billing.
export function taskModelChanged(previous, selected) {
  return Boolean(previous?.providerId && previous?.modelId && selected?.providerId && selected?.modelId &&
    (previous.providerId !== selected.providerId || previous.modelId !== selected.modelId));
}
