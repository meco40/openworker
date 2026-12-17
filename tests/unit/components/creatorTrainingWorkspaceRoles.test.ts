import { describe, expect, it } from 'vitest';
import { avatarLane } from '../../../src/modules/creator/avatarDatasetFormat';
import {
  groupCandidates,
  planTrainingGroup,
  type TrainingClip,
} from '../../../src/modules/creator/TrainingWorkspaceRoles';

function clip(id: number, overrides: Partial<TrainingClip> = {}): TrainingClip {
  return {
    id,
    file: new File(['video'], `aufnahme-${id}.mp4`, { type: 'video/mp4' }),
    role: 'off',
    relationship: 'unassigned',
    ...overrides,
  };
}

describe('Avatar-Training · Gruppenzuordnung', () => {
  it('ändert nur ausdrücklich ausgewählte, bisher nicht zugeordnete Personen', () => {
    const sources = [
      clip(1),
      clip(2, { relationship: 'other' }),
      clip(3, { role: 'motion-train' }),
      clip(4),
    ];
    const next = planTrainingGroup(sources, 'person', new Set([1, 2, 3]));
    expect(next[0].relationship).toBe('target');
    expect(next[1]).toBe(sources[1]);
    expect(next[2].role).toBe('motion-train');
    expect(next[3]).toBe(sources[3]);
    expect(sources[0].relationship).toBe('unassigned');
  });

  it('plant bei sechs Zielvideos genau eine unabhängige Validierung', () => {
    const sources = Array.from({ length: 6 }, (_, index) =>
      clip(index + 1, { relationship: 'target' }),
    );
    const next = planTrainingGroup(sources, 'appearance', new Set([1, 2, 3, 4, 5, 6]));
    expect(next.filter((item) => item.role === 'target-eval')).toHaveLength(1);
    expect(next.filter((item) => item.role === 'target')).toHaveLength(
      Math.min(5, avatarLane('appearance').max - 1),
    );
    expect(sources.every((item) => item.role === 'off')).toBe(true);
  });

  it('übernimmt weder fremde Personen noch bereits verwendete Clips ins Zielaussehen', () => {
    const sources = [
      clip(1, { relationship: 'other' }),
      clip(2),
      clip(3, { relationship: 'target', role: 'motion-train' }),
      clip(4, { relationship: 'target' }),
    ];
    expect(groupCandidates(sources, 'appearance')).toEqual([sources[3]]);
    const next = planTrainingGroup(sources, 'appearance', new Set([1, 2, 3, 4]));
    expect(next.slice(0, 3)).toEqual(sources.slice(0, 3));
    expect(next[3].role).toBe('target');
  });

  it('reserviert keinen Clip mit Lernausschlüssen für die Validierung', () => {
    const exclusions = [{ startUs: 1000, endUs: 2000 }];
    const sources = [clip(1), clip(2, { exclusions })];
    const next = planTrainingGroup(sources, 'motion', new Set([1, 2]));
    expect(next[0].role).toBe('motion-eval');
    expect(next[1].role).toBe('motion-train');
    expect(next[1].exclusions).toBe(exclusions);
  });

  it('erhält vorhandene Prüfclips und respektiert die Auswahl und das Paketlimit', () => {
    const maximum = avatarLane('motion').max;
    const sources = [
      clip(1, { role: 'motion-eval' }),
      ...Array.from({ length: maximum + 2 }, (_, index) => clip(index + 2)),
    ];
    const selected = new Set(sources.filter((item) => item.id !== 2).map((item) => item.id));
    const next = planTrainingGroup(sources, 'motion', selected);
    expect(next[0]).toBe(sources[0]);
    expect(next[1]).toBe(sources[1]);
    expect(next.filter((item) => item.role === 'motion-eval')).toHaveLength(1);
    expect(next.filter((item) => item.role !== 'off')).toHaveLength(maximum);
  });

  it('ändert bei abgewählter Gruppe keine Quelle', () => {
    const sources = [clip(1), clip(2), clip(3)];
    const next = planTrainingGroup(sources, 'motion', new Set());
    expect(next.every((item, index) => item === sources[index])).toBe(true);
  });
});
