import type { AvatarDatasetInput, AvatarDatasetKind } from './avatarDataset';
import { avatarLane } from './avatarDatasetFormat';

export type TrainingClip = AvatarDatasetInput & {
  id: number;
  relationship: NonNullable<AvatarDatasetInput['relationship']>;
  error?: string;
};

export type TrainingGroup = AvatarDatasetKind | 'person';

export function groupCandidates(clips: readonly TrainingClip[], kind: TrainingGroup) {
  return clips.filter((clip) =>
    kind === 'person'
      ? clip.relationship === 'unassigned'
      : clip.role === 'off' && (kind === 'motion' || clip.relationship === 'target'),
  );
}

export function planTrainingGroup(
  clips: readonly TrainingClip[],
  kind: TrainingGroup,
  selected: ReadonlySet<number>,
): TrainingClip[] {
  const choices = groupCandidates(clips, kind).filter((clip) => selected.has(clip.id));
  if (kind === 'person') {
    const ids = new Set(choices.map((clip) => clip.id));
    return clips.map((clip) => (ids.has(clip.id) ? { ...clip, relationship: 'target' } : clip));
  }
  const lane = avatarLane(kind);
  const learning = clips.filter((clip) => clip.role === lane.train).length;
  const testing = clips.filter((clip) => clip.role === lane.test).length;
  const remaining = Math.max(0, lane.max - learning - testing);
  const validation =
    !testing && remaining > 0 && (learning > 0 || (choices.length > 1 && remaining > 1))
      ? choices.filter((clip) => !clip.exclusions?.length).at(-1)?.id
      : undefined;
  const capacity = Math.max(0, remaining - (testing ? 0 : 1));
  const training = new Set(
    choices
      .filter((clip) => clip.id !== validation)
      .slice(0, capacity)
      .map((clip) => clip.id),
  );
  return clips.map((clip) => {
    if (clip.id === validation) return { ...clip, role: lane.test };
    if (training.has(clip.id)) return { ...clip, role: lane.train };
    return clip;
  });
}
