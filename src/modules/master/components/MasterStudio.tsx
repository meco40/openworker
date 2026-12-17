import { useState } from 'react';
import { AvatarStudio } from '../avatar/AvatarStudio';
import { TrainingStudio } from '../training/TrainingStudio';
import type { Motion } from '../training/model';
import { Stage } from './MasterConversation';
import styles from './Master.module.css';

export default function MasterStudio({ personaId }: { personaId: string }) {
  const [train, setTrain] = useState(false);
  const [motion, setMotion] = useState<Motion>();
  return (
    <div>
      <div className={styles.studioControls}>
        <button type="button" aria-pressed={!train} onClick={() => setTrain(false)}>
          Avatar
        </button>
        <button type="button" aria-pressed={train} onClick={() => setTrain(true)}>
          3D-Bewegung trainieren
        </button>
      </div>
      {train ? (
        <div className={styles.studioArea}>
          <Stage state="idle" active personaId={personaId} motion={motion} />
          <div>
            <TrainingStudio personaId={personaId} onMotion={setMotion} />
          </div>
        </div>
      ) : (
        <AvatarStudio personaId={personaId} />
      )}
    </div>
  );
}
