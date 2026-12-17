import { createContext } from 'react';
import type { View } from '@/shared/domain/types';
export const NavigateView = createContext<((view: View, studio?: 'avatar') => void) | null>(null);
