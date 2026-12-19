import { View } from '@/shared/domain/types';
import { resolveViewFromConfig } from '@/shared/config/uiSchema';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveDefaultViewFromConfig(config: unknown, creatorPreview = false): View {
  if (!isObject(config)) {
    return View.DASHBOARD;
  }
  const ui = config.ui;
  if (!isObject(ui)) {
    return View.DASHBOARD;
  }
  const view = resolveViewFromConfig(ui.defaultView);
  return view === View.CREATOR && !creatorPreview ? View.DASHBOARD : view;
}

export function resolveInitialNavigation(requested: string | null, payload: unknown) {
  const data =
    isObject(payload) && payload.ok === true && isObject(payload.config) ? payload : null;
  // Only the gateway response can grant access. The nested config is user-editable.
  const creatorPreview =
    process.env.NODE_ENV === 'development' &&
    typeof location !== 'undefined' &&
    location.protocol === 'http:' &&
    location.hostname === 'betaclaw.localhost' &&
    isObject(data?.capabilities) &&
    data.capabilities.creatorPreview === true;
  const initialView =
    requested === View.MASTER || (requested === View.CREATOR && creatorPreview)
      ? requested
      : resolveDefaultViewFromConfig(data?.config, creatorPreview);
  return { initialView, creatorPreview };
}
