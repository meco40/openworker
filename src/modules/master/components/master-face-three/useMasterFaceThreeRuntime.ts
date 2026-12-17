'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AmbientLight,
  Box3,
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
  Vector3,
  WebGLRenderer,
} from 'three';
import type { BufferGeometry, Material, Skeleton } from 'three';
import type { HeadAudio } from '@met4citizen/headaudio';
import type { TalkingHead } from '@met4citizen/talkinghead';
import type { MasterAvatarAudioEvent } from '../../types';
import { toErrorMessage } from '@/shared/lib/errors';
import {
  AVATAR_BASE_Y,
  AVATAR_MODEL_URL,
  CAMERA_FOV,
  MAX_PITCH,
  MAX_ZOOM,
  MIN_PITCH,
  MIN_ZOOM,
  ROTATION_SENSITIVITY,
  ZOOM_SENSITIVITY,
  clamp,
  getAvatarFraming,
  getMoodByState,
} from './constants';
import { useAvatarProfile } from '../../avatar/useAvatarProfile';
import { OUTPUT_SAMPLE_RATE } from '../../voice/pcm/output';
import { bindPortrait } from './portrait';
import type { AvatarFraming, MasterFaceCanvasThreeProps } from './types';

type HeadAudioCtor = typeof HeadAudio;
type TalkingHeadCtor = typeof TalkingHead;

interface JawTarget {
  influences: number[];
  index: number;
}

interface AvatarRuntime {
  head: TalkingHead;
  portrait: ReturnType<typeof portraitPose> | null;
  updateExpression: Awaited<ReturnType<typeof bindPortrait>> | null;
  headAudio: HeadAudio | null;
  streamActiveTurnId: string | null;
  streamStarted: boolean;
  pcmSpeaking: boolean;
  audioReady: boolean;
  jawTargets: JawTarget[];
  blinkTargets: JawTarget[];
  smileTargets: JawTarget[];
  jawOpening: number;
  nextLookAt: number;
  elapsed: number;
}

// TalkingHead balances a standing figure against the lowest visible vertex.
// For a cropped bust that would place the chest on the floor. Keep the rig's
// original hip anchor and soften the full-body poses only while drawing it.
function portraitPose(scene: Scene) {
  const hips = scene.getObjectByName('Hips')!;
  const anchor = hips.position.clone();
  const position = anchor.clone();
  const joints = [
    ['Hips', 0],
    ['Spine', 0.04],
    ['Spine1', 0.06],
    ['Spine2', 0.08],
    ['Neck', 0.16],
    ['Head', 0.26],
  ] as const;
  const rotations = joints.map(([name, weight]) => {
    const q = scene.getObjectByName(name)!.quaternion;
    return { q, rest: q.clone(), previous: q.clone(), weight };
  });
  return {
    apply() {
      position.copy(hips.position);
      hips.position.copy(anchor);
      for (const { q, rest, previous, weight } of rotations) {
        previous.copy(q);
        q.slerp(rest, 1 - weight);
      }
    },
    restore() {
      hips.position.copy(position);
      for (const { q, previous } of rotations) q.copy(previous);
    },
  };
}

interface SceneRuntime {
  scene: Scene;
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  topY: number;
  modelHeight: number;
  eyeSpacing?: number;
  targetY: number;
  distance: number;
  active: boolean;
  fail: (error: unknown) => void;
}

function createInteraction() {
  return {
    yaw: 0,
    targetYaw: 0,
    pitch: 0,
    targetPitch: 0,
    zoom: 1,
    targetZoom: 1,
  };
}

function resizeScene(runtime: SceneRuntime, width: number, height: number, framing: AvatarFraming) {
  const safeWidth = Number.isFinite(width) ? Math.max(1, Math.round(width)) : 1;
  const safeHeight = Number.isFinite(height) ? Math.max(1, Math.round(height)) : 1;
  const aspect = safeWidth / safeHeight;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);

  if (runtime.renderer.getPixelRatio() !== pixelRatio) {
    runtime.renderer.setPixelRatio(pixelRatio);
  }

  runtime.renderer.setSize(safeWidth, safeHeight);
  runtime.camera.aspect = aspect;
  runtime.camera.updateProjectionMatrix();

  const view = getAvatarFraming(
    framing,
    aspect,
    runtime.topY,
    runtime.modelHeight,
    runtime.eyeSpacing,
  );
  runtime.targetY = view.targetY;
  runtime.distance = view.distance;
}

function collectTargets(scene: Scene, names: string[]): JawTarget[] {
  const targets: JawTarget[] = [];

  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;

    const dictionary = object.morphTargetDictionary;
    const influences = object.morphTargetInfluences;
    if (!dictionary || !influences) return;

    for (const name of names) {
      const index = dictionary[name];
      if (index !== undefined && index >= 0 && index < influences.length)
        targets.push({ influences, index });
    }
  });

  return targets;
}

function disposeScene(scene: Scene) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();

  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;

    geometries.add(object.geometry);

    if (object instanceof SkinnedMesh && object.skeleton) {
      skeletons.add(object.skeleton);
    }

    const meshMaterials = Array.isArray(object.material) ? object.material : [object.material];

    for (const material of meshMaterials) {
      if (!material || materials.has(material)) continue;
      materials.add(material);

      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });

  for (const skeleton of skeletons) skeleton.dispose();
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();

  scene.clear();
}

function safelyDispose(action: () => void) {
  try {
    action();
  } catch {
    // Cleanup must continue even when a vendor resource is already closed.
  }
}

function clearVisemes(runtime: AvatarRuntime) {
  for (const [key, target] of Object.entries(runtime.head.mtAvatar ?? {})) {
    if (key.startsWith('viseme_')) {
      target.newvalue = 0;
      target.needsUpdate = true;
    }
  }
}

function stopStream(runtime: AvatarRuntime) {
  if (runtime.streamStarted || runtime.pcmSpeaking) {
    safelyDispose(() => runtime.head.streamInterrupt?.());
    safelyDispose(() => runtime.head.streamStop?.());
  }

  runtime.streamActiveTurnId = null;
  clearVisemes(runtime);
  runtime.streamStarted = false;
  runtime.pcmSpeaking = false;
  runtime.jawOpening = 0;
}

export function useMasterFaceThreeRuntime({
  state,
  personaId,
  motion,
  amplitude = 0,
  width = 400,
  height = 520,
  outputAudioStream,
  framing = 'bust',
  active = true,
}: MasterFaceCanvasThreeProps) {
  const profile = useAvatarProfile(personaId);
  const avatarUrl = profile.url || AVATAR_MODEL_URL;
  const controls = useRef({ profile, motion });
  useEffect(() => {
    controls.current = { profile, motion };
  }, [profile, motion]);
  const containerRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  const ampRef = useRef(amplitude);
  const activeRef = useRef(active);
  const needsAnalyzer = Boolean(outputAudioStream && !outputAudioStream.currentViseme);
  const sizeRef = useRef({ width, height, framing });
  const sceneRef = useRef<SceneRuntime | null>(null);
  const runtimeRef = useRef<AvatarRuntime | null>(null);
  const interactionRef = useRef(createInteraction());

  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    stateRef.current = state;

    const runtime = runtimeRef.current;
    if (!runtime) return;

    if (state !== 'speaking' && !runtime.streamStarted) {
      if (runtime.pcmSpeaking) clearVisemes(runtime);
      runtime.pcmSpeaking = false;
    }

    if (state === 'listening') {
      runtime.nextLookAt = runtime.elapsed;
    }
  }, [state]);

  useEffect(() => {
    ampRef.current = Number.isFinite(amplitude) ? clamp(amplitude, 0, 1) : 0;
  }, [amplitude]);

  useEffect(() => {
    activeRef.current = active;

    const scene = sceneRef.current;
    if (scene) scene.active = active;

    if (!active && runtimeRef.current) {
      stopStream(runtimeRef.current);
    }
  }, [active]);

  useEffect(() => {
    sizeRef.current = { width, height, framing };

    const scene = sceneRef.current;
    if (!scene) return;

    try {
      resizeScene(scene, width, height, framing);
    } catch (error) {
      scene.fail(error);
    }
  }, [width, height, framing]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    setIsLoaded(false);
    setLoadError(null);
    interactionRef.current = createInteraction();

    const scene = new Scene();
    const camera = new PerspectiveCamera(CAMERA_FOV, 1, 0.01, 100);

    let disposed = false;
    let renderer: WebGLRenderer | null = null;
    let head: TalkingHead | null = null;
    let headAudio: HeadAudio | null = null;
    let previousUpdate: TalkingHead['opt']['update'];
    let updateInstalled = false;
    let sceneRuntime: SceneRuntime | null = null;

    let pointer: {
      id: number;
      startX: number;
      startY: number;
      baseYaw: number;
      basePitch: number;
    } | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (!activeRef.current || !renderer || pointer || event.button !== 0) return;

      pointer = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        baseYaw: interactionRef.current.targetYaw,
        basePitch: interactionRef.current.targetPitch,
      };

      try {
        renderer.domElement.setPointerCapture(event.pointerId);
      } catch {
        pointer = null;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!activeRef.current || !pointer || pointer.id !== event.pointerId) return;

      interactionRef.current.targetYaw = clamp(
        pointer.baseYaw + (event.clientX - pointer.startX) * ROTATION_SENSITIVITY,
        -0.55,
        0.55,
      );

      interactionRef.current.targetPitch = clamp(
        pointer.basePitch + (event.clientY - pointer.startY) * ROTATION_SENSITIVITY,
        MIN_PITCH,
        MAX_PITCH,
      );
    };

    const onPointerUp = (event: PointerEvent) => {
      if (pointer?.id === event.pointerId) pointer = null;
    };

    const onWheel = (event: WheelEvent) => {
      if (!activeRef.current) return;

      event.preventDefault();
      interactionRef.current.targetZoom = clamp(
        interactionRef.current.targetZoom + event.deltaY * ZOOM_SENSITIVITY,
        MIN_ZOOM,
        MAX_ZOOM,
      );
    };

    const onContextLost = (event: Event) => {
      event.preventDefault();
      fail(new Error('Die WebGL-Verbindung wurde unterbrochen.'));
    };

    const cleanup = () => {
      if (disposed) return;
      disposed = true;

      if (sceneRuntime) sceneRuntime.active = false;
      if (sceneRef.current === sceneRuntime) sceneRef.current = null;

      const runtime = runtimeRef.current;
      if (runtime && runtime.head === head) {
        runtimeRef.current = null;
        stopStream(runtime);
      }

      if (head) {
        const currentHead = head;

        if (updateInstalled) {
          safelyDispose(() => {
            currentHead.opt.update = previousUpdate;
          });
        }

        if (headAudio) {
          const currentAudio = headAudio;

          safelyDispose(() => {
            currentAudio.onvalue = () => {};
          });
          safelyDispose(() => currentHead.audioSpeechGainNode?.disconnect(currentAudio));
          safelyDispose(() => currentAudio.disconnect());
        }

        safelyDispose(() => currentHead.streamStop?.());

        const disposableHead = currentHead as TalkingHead & {
          dispose?: () => void;
          stop?: () => void;
        };

        safelyDispose(() => disposableHead.stop?.());
        safelyDispose(() => disposableHead.dispose?.());

        safelyDispose(() => {
          const context = currentHead.audioCtx;
          if (context && context.state !== 'closed') {
            void context.close().catch(() => {});
          }
        });
      }

      if (renderer) {
        const currentRenderer = renderer;
        const canvas = currentRenderer.domElement;

        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointermove', onPointerMove);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointercancel', onPointerUp);
        canvas.removeEventListener('lostpointercapture', onPointerUp);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('webglcontextlost', onContextLost);

        safelyDispose(() => disposeScene(scene));
        safelyDispose(() => currentRenderer.dispose());
        safelyDispose(() => currentRenderer.forceContextLoss());
        canvas.remove();
      }

      pointer = null;
    };

    function fail(error: unknown) {
      if (disposed) return;

      cleanup();
      setIsLoaded(false);
      setLoadError(toErrorMessage(error));
    }

    try {
      const ambientLight = new AmbientLight(0xfff8f2, 1.35);
      scene.add(ambientLight);

      const keyLight = new DirectionalLight(0xfff4e8, 2.15);
      keyLight.position.set(2.4, 3.2, 3.4);
      scene.add(keyLight);

      const fillLight = new DirectionalLight(0xc8dcff, 1.05);
      fillLight.position.set(-2.8, 1.8, 2.4);
      scene.add(fillLight);

      const rimLight = new DirectionalLight(0x9fe5ff, 0.85);
      rimLight.position.set(-0.4, 2.1, -2.6);
      scene.add(rimLight);

      renderer = new WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });

      renderer.outputColorSpace = SRGBColorSpace;
      renderer.setClearColor(0x000000, 0);

      sceneRuntime = {
        scene,
        camera,
        renderer,
        topY: AVATAR_BASE_Y + 1.7,
        modelHeight: 1.7,
        targetY: 0,
        distance: 1,
        active: activeRef.current,
        fail,
      };

      const size = sizeRef.current;
      resizeScene(sceneRuntime, size.width, size.height, size.framing);

      camera.position.set(0, sceneRuntime.targetY + 0.06, sceneRuntime.distance);
      camera.lookAt(0, sceneRuntime.targetY, 0);

      const canvas = renderer.domElement;
      canvas.style.display = 'block';
      canvas.style.touchAction = 'none';
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', onPointerUp);
      canvas.addEventListener('lostpointercapture', onPointerUp);
      canvas.addEventListener('wheel', onWheel, { passive: false });
      canvas.addEventListener('webglcontextlost', onContextLost);

      container.appendChild(canvas);
      sceneRef.current = sceneRuntime;
    } catch (error) {
      fail(error);
      return cleanup;
    }

    const loadTalkingHead = async () => {
      try {
        const { TalkingHead: TalkingHeadClass } =
          (await import('../../vendor/talkinghead/talkinghead.mjs')) as unknown as {
            TalkingHead: TalkingHeadCtor;
          };

        if (disposed || !sceneRuntime) return;

        const currentHead = new TalkingHeadClass(container, {
          avatarOnly: true,
          avatarOnlyCamera: camera,
          avatarOnlyScene: scene,
          cameraRotateEnable: false,
          cameraPanEnable: false,
          cameraZoomEnable: false,
          modelPixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          modelFPS: 30,
        });

        head = currentHead;
        // streamStart replaces a mismatched AudioContext. Bind HeadAudio to
        // the actual PCM graph, otherwise its worklet dies on the first word.
        if (needsAnalyzer && currentHead.audioCtx.sampleRate !== OUTPUT_SAMPLE_RATE) {
          currentHead.initAudioGraph(OUTPUT_SAMPLE_RATE);
        }

        await currentHead.showAvatar({
          url: avatarUrl,
          body: 'F',
          avatarMood: 'neutral',
          lipsyncLang: 'en',
          ttsLang: 'en-US',
          ttsVoice: 'en-US-Standard-F',
        });

        if (disposed) {
          safelyDispose(() => currentHead.streamStop?.());
          safelyDispose(() => disposeScene(scene));
          return;
        }

        currentHead.armature?.position?.set(0, AVATAR_BASE_Y, 0);
        currentHead.armature?.scale?.set(1, 1, 1);

        scene.updateMatrixWorld(true);

        const left = scene.getObjectByName('LeftEye');
        const right = scene.getObjectByName('RightEye');
        if (left && right) {
          sceneRuntime.eyeSpacing = left
            .getWorldPosition(new Vector3())
            .distanceTo(right.getWorldPosition(new Vector3()));
        }

        // Measure the existing model once so framing follows its actual height.
        const bounds = new Box3().setFromObject(scene, true);
        const modelHeight = bounds.max.y - bounds.min.y;

        if (
          !bounds.isEmpty() &&
          Number.isFinite(modelHeight) &&
          modelHeight > 0.5 &&
          modelHeight < 3
        ) {
          sceneRuntime.topY = bounds.max.y;
          sceneRuntime.modelHeight = modelHeight;
        }

        const portrait = avatarUrl === AVATAR_MODEL_URL;
        const updateExpression = portrait ? await bindPortrait(scene) : null;
        if (disposed) {
          safelyDispose(() => disposeScene(scene));
          return;
        }
        if (portrait) {
          // Frame the crown and shoulders, excluding the backdrop around the bust.
          sceneRuntime.topY = 1.735;
          sceneRuntime.modelHeight = 1.48;
        }
        const size = sizeRef.current;
        resizeScene(sceneRuntime, size.width, size.height, size.framing);

        const runtime: AvatarRuntime = {
          head: currentHead,
          portrait: portrait ? portraitPose(scene) : null,
          updateExpression,
          headAudio: null,
          streamActiveTurnId: null,
          streamStarted: false,
          pcmSpeaking: false,
          audioReady: !needsAnalyzer,
          jawTargets: collectTargets(scene, ['jawOpen', 'JawOpen']),
          blinkTargets: collectTargets(scene, ['eyeBlinkLeft', 'eyeBlinkRight']),
          smileTargets: collectTargets(scene, ['mouthSmileLeft', 'mouthSmileRight']),
          jawOpening: 0,
          nextLookAt: 0,
          elapsed: 0,
        };

        runtimeRef.current = runtime;
        if (!needsAnalyzer) {
          setIsLoaded(true);
          return;
        }
        // Browser speech synthesis can run without an AudioWorklet or PCM.
        // Failure of the optional analyzer must not disable the avatar.
        try {
          // The first streamAudio call would otherwise precede the asynchronous
          // worklet registration, dropping the beginning of the first word.
          const playback = new URL('../../vendor/talkinghead/playback-worklet.js', import.meta.url);
          await currentHead.audioCtx.audioWorklet.addModule(playback.href);
          if (disposed) return;
          currentHead.workletLoaded = true;
          runtime.audioReady = true;
          const { HeadAudio: HeadAudioClass } =
            (await import('@met4citizen/headaudio/modules/headaudio.mjs')) as {
              HeadAudio: HeadAudioCtor;
            };

          if (disposed) return;

          await currentHead.audioCtx.audioWorklet.addModule('/vendor/headaudio/headworklet.mjs');

          if (disposed) return;

          const analyzer = new HeadAudioClass(currentHead.audioCtx, {
            parameterData: {
              vadGateActiveDb: -42,
              vadGateInactiveDb: -58,
            },
          });

          headAudio = analyzer;
          await analyzer.loadModel('/vendor/headaudio/model-en-mixed.bin');

          if (disposed) {
            safelyDispose(() => analyzer.disconnect());
            return;
          }

          currentHead.audioSpeechGainNode?.connect(analyzer);

          analyzer.onvalue = (key, value) => {
            if (disposed || !activeRef.current || !runtime.pcmSpeaking) return;

            const target = currentHead.mtAvatar?.[key];
            if (!target) return;

            Object.assign(target, { newvalue: value, needsUpdate: true });
          };

          previousUpdate = currentHead.opt.update;
          currentHead.opt.update = (dtMs: number) => {
            if (!disposed && runtime.pcmSpeaking) analyzer.update(dtMs);
            previousUpdate?.(dtMs);
          };

          updateInstalled = true;
          runtime.headAudio = analyzer;
        } catch {
          if (headAudio) {
            const analyzer = headAudio;
            safelyDispose(() => currentHead.audioSpeechGainNode?.disconnect(analyzer));
            safelyDispose(() => analyzer.disconnect());
            headAudio = null;
          }
        } finally {
          if (!disposed) setIsLoaded(true);
        }
      } catch (error) {
        if (disposed) {
          safelyDispose(() => disposeScene(scene));
          return;
        }

        fail(error);
      }
    };

    void loadTalkingHead();

    return cleanup;
  }, [reloadKey, needsAnalyzer, avatarUrl]);

  useEffect(() => {
    const runtime = runtimeRef.current;
    if (
      !active ||
      !isLoaded ||
      !outputAudioStream ||
      outputAudioStream.currentViseme ||
      !runtime?.audioReady
    )
      return;

    const head = runtime.head;

    const preview = Boolean(outputAudioStream.subscribeAnalysis && runtime.headAudio);
    const subscribe = preview ? outputAudioStream.subscribeAnalysis! : outputAudioStream.subscribe;
    // TalkingHead routes the same PCM into two branches. Keep the analyzer
    // connected, but only the owner of the audible playback may reach speakers.
    if (preview) head.audioSpeechGainNode?.disconnect(head.audioReverbNode);
    const unsubscribe = subscribe((event: MasterAvatarAudioEvent) => {
      if (!activeRef.current || runtimeRef.current !== runtime) return;

      try {
        switch (event.type) {
          case 'start':
          case 'chunk': {
            if (
              event.type === 'start' ||
              !runtime.streamStarted ||
              runtime.streamActiveTurnId !== event.turnId
            ) {
              if (runtime.streamStarted) head.streamInterrupt?.();

              void head
                .streamStart?.({
                  sampleRate: event.sampleRate,
                  gain: 0,
                  lipsyncType: 'visemes',
                  lipsyncLang: 'en',
                  waitForAudioChunks: true,
                  mood: getMoodByState(stateRef.current),
                })
                .catch(() => {
                  if (runtime.streamActiveTurnId === event.turnId) stopStream(runtime);
                });

              runtime.streamStarted = true;
              runtime.streamActiveTurnId = event.turnId;
              runtime.pcmSpeaking = true;
              runtime.jawOpening = 0;
            }

            if (event.type === 'chunk') {
              head.streamAudio?.({ audio: event.pcm16 });
            }

            break;
          }

          case 'end':
            if (runtime.streamActiveTurnId === event.turnId) {
              head.streamNotifyEnd?.();
              runtime.streamStarted = false;

              // Queued PCM may still be playing after the final network chunk.
              runtime.pcmSpeaking = stateRef.current === 'speaking';
              if (!runtime.pcmSpeaking) clearVisemes(runtime);
            }
            break;

          case 'cancel':
          case 'error':
            if (runtime.streamActiveTurnId === event.turnId) {
              stopStream(runtime);
            }
            break;

          default:
            break;
        }
      } catch (error) {
        stopStream(runtime);
        sceneRef.current?.fail(error);
      }
    });

    return () => {
      unsubscribe();
      if (preview && head.audioCtx.state !== 'closed')
        head.audioSpeechGainNode?.connect(head.audioReverbNode);

      if (runtimeRef.current === runtime) {
        stopStream(runtime);
      }
    };
  }, [active, isLoaded, outputAudioStream, reloadKey]);

  useEffect(() => {
    const scene = sceneRef.current;
    const runtime = runtimeRef.current;

    if (!active || !isLoaded || !scene || !runtime) return;

    const skull = scene.scene.getObjectByName('Head');
    const wordTargets = new Map<string, JawTarget[]>();
    let frameId = 0;
    let previousTime: number | null = null;
    let stopped = false;

    const animate = (now: number) => {
      if (
        stopped ||
        !scene.active ||
        sceneRef.current !== scene ||
        runtimeRef.current !== runtime
      ) {
        return;
      }

      try {
        const dt = previousTime === null ? 1 / 60 : clamp((now - previousTime) / 1000, 0, 0.05);
        previousTime = now;
        runtime.elapsed += dt;

        const t = runtime.elapsed;
        const currentState = stateRef.current;
        const head = runtime.head;
        const interaction = interactionRef.current;
        const lerpRate = 1 - Math.exp(-9 * dt);

        interaction.yaw += (interaction.targetYaw - interaction.yaw) * lerpRate;
        interaction.pitch += (interaction.targetPitch - interaction.pitch) * lerpRate;
        interaction.zoom += (interaction.targetZoom - interaction.zoom) * lerpRate;

        const distance = scene.distance * interaction.zoom;
        const eyeLevelOffset = runtime.portrait ? 0 : scene.modelHeight * 0.045;
        const orbit = interaction.yaw * (runtime.portrait ? 0.38 : 1);

        scene.camera.position.set(
          Math.sin(orbit) * distance,
          scene.targetY + eyeLevelOffset + interaction.pitch * distance,
          Math.cos(orbit) * distance,
        );

        scene.camera.lookAt(0, scene.targetY, 0);

        const { profile: settings, motion: pose } = controls.current;
        const strength = settings.reducedMotion ? 0 : clamp(settings.intensity, 0, 1);
        const breathing = Math.sin(t * 1.35) * 0.002 * strength;
        head.armature?.position?.set(0, AVATAR_BASE_Y + breathing, 0);

        if (strength > 0 && t >= runtime.nextLookAt && typeof head.lookAtCamera === 'function') {
          const thinking = currentState === 'thinking';
          const listening = currentState === 'listening';

          head.lookAtCamera(thinking ? 900 : listening ? 3200 : 2400);
          runtime.nextLookAt = t + (thinking ? 5.5 : listening ? 3.8 : 4.5) + Math.random() * 1.6;
        }

        if (runtime.streamStarted || strength > 0) {
          head.animate(dt * 1000 * (runtime.streamStarted ? 1 : strength));
        }

        const wordShape =
          currentState === 'speaking' ? outputAudioStream?.currentViseme?.() : undefined;
        const fallbackSpeaking =
          currentState === 'speaking' &&
          !wordShape &&
          !runtime.pcmSpeaking &&
          !runtime.streamStarted;

        if (fallbackSpeaking) {
          const rhythm =
            0.5 + 0.28 * Math.sin(t * 21) + 0.15 * Math.sin(t * 33.7) + 0.07 * Math.sin(t * 8.3);

          const amplitudeScale = ampRef.current > 0 ? 0.055 + ampRef.current * 0.12 : 0.105;
          const target = clamp(rhythm, 0, 1) * amplitudeScale * strength;

          runtime.jawOpening += (target - runtime.jawOpening) * (1 - Math.exp(-22 * dt));
        } else if (runtime.pcmSpeaking || runtime.streamStarted) {
          runtime.jawOpening = 0;
        } else {
          runtime.jawOpening *= Math.exp(-24 * dt);
          if (runtime.jawOpening < 0.001) runtime.jawOpening = 0;
        }

        const originalRotation = pose && skull ? skull.quaternion.clone() : null;
        const changed: [JawTarget, number][] = [];
        function apply(targets: JawTarget[], weight: number) {
          if (!weight) return;
          for (const target of targets) {
            const original = target.influences[target.index] ?? 0;
            changed.push([target, original]);
            target.influences[target.index] = Math.max(original, clamp(weight, 0, 1));
          }
        }
        try {
          runtime.portrait?.apply();
          if (pose && skull) {
            skull.rotateX(clamp(pose.pitch, -0.3, 0.3) * strength);
            skull.rotateY(clamp(pose.yaw, -0.3, 0.3) * strength);
          }
          if (pose) apply(runtime.blinkTargets, pose.blink * strength);
          if (!runtime.pcmSpeaking && !runtime.streamStarted) {
            if (wordShape) {
              if (!wordTargets.has(wordShape))
                wordTargets.set(wordShape, collectTargets(scene.scene, [wordShape]));
              apply(wordTargets.get(wordShape)!, 0.65 * strength);
            }
            if (pose) apply(runtime.smileTargets, pose.smile * strength);
            if (!wordShape)
              apply(runtime.jawTargets, Math.max(runtime.jawOpening, (pose?.jaw ?? 0) * strength));
          }
          runtime.updateExpression?.(
            dt,
            currentState,
            strength,
            runtime.pcmSpeaking || currentState === 'speaking'
              ? outputAudioStream?.speechLevel?.()
              : undefined,
          );
          scene.renderer.render(scene.scene, scene.camera);
        } finally {
          runtime.portrait?.restore();
          if (originalRotation && skull) skull.quaternion.copy(originalRotation);
          for (const [target, weight] of changed) target.influences[target.index] = weight;
        }
        if (!stopped && scene.active) {
          frameId = requestAnimationFrame(animate);
        }
      } catch (error) {
        stopped = true;
        scene.fail(error);
      }
    };

    frameId = requestAnimationFrame(animate);

    return () => {
      stopped = true;
      cancelAnimationFrame(frameId);
    };
  }, [active, isLoaded, reloadKey, outputAudioStream]);

  return {
    containerRef,
    isLoaded,
    loadError,
    retry: () => setReloadKey((value) => value + 1),
  };
}
