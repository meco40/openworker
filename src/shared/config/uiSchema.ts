import { View } from '@/shared/domain/types';

export const ALLOWED_UI_DEFAULT_VIEWS = Object.freeze(Object.values(View));
export const ALLOWED_UI_DENSITIES = Object.freeze(['comfortable', 'compact'] as const);
export const ALLOWED_UI_TIME_FORMATS = Object.freeze(['12h', '24h'] as const);

function isAllowedUiDefaultView(value: string): boolean {
  return ALLOWED_UI_DEFAULT_VIEWS.includes(value as View);
}

export function resolveViewFromConfig(value: unknown): View {
  const candidate = typeof value === 'string' ? value.trim() : '';
  if (candidate && isAllowedUiDefaultView(candidate)) {
    return candidate as View;
  }
  return View.DASHBOARD;
}
