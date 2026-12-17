import { createContext, useContext } from 'react';
import type { PersonalPortrait } from '../master/avatar/personalPortrait';
import type { Corrections } from '../master/avatar/corrections';

export const CreatorScope = createContext('');
export const CreatorPortrait = createContext<
  (PersonalPortrait & { profile?: Corrections }) | undefined
>(undefined);
export const CreatorVisible = createContext(true);

export const useCreatorScope = () => useContext(CreatorScope);
export const useCreatorPortrait = () => useContext(CreatorPortrait);
export const useCreatorVisible = () => useContext(CreatorVisible);
