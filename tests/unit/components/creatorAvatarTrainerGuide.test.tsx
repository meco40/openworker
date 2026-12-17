import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AvatarTrainerGuide } from '@/modules/creator/AvatarTrainerGuide';

afterEach(() => vi.unstubAllGlobals());

it('explains the portrait, static preview and manual speech test separately', () => {
  render(<AvatarTrainerGuide />);
  expect(screen.getByText(/Porträt.*erster Stelle/)).toBeVisible();
  expect(
    screen.getByText(
      /Am Porträt ausprobieren.*statischen Lächelpose.*Sprechtest anschließend selbst/,
    ),
  ).toBeVisible();
  expect(
    screen.getByLabelText<HTMLTextAreaElement>('PowerShell-Befehl für das Mundmodell').value,
  ).toContain('train-creator-mouth.ps1');
});

it('copies a motion-only workflow with the validated dataset and trainer paths', async () => {
  const writeText = vi.fn<Clipboard['writeText']>();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<AvatarTrainerGuide />);
  const command = screen.getByLabelText<HTMLTextAreaElement>(
    'PowerShell-Befehle für Bewegungen',
  ).value;
  expect(command).toContain('Creator-Bewegung.bcdataset');
  expect(command).toContain('creator-dataset.mjs extract "$paket" "$roh"');
  expect(command).toContain(
    'prepare-creator-renderer.mjs "$roh/avatar-dataset.json" "$daten" --motion-only',
  );
  expect(command).toContain(
    'node --import tsx scripts/avatar/train-donor-dynamics.mjs "$daten/motion.json" "$ordner/dynamics.json"',
  );
  expect(screen.getByText(/mindestens zwei Lernclips/)).toBeVisible();
  fireEvent.click(
    screen.getByRole('button', { name: 'PowerShell-Befehle für Bewegungen kopieren' }),
  );
  await screen.findByText(/für Bewegungen kopiert/);
  expect(writeText).toHaveBeenCalledWith(command);
});
