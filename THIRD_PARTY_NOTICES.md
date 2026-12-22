# Third-party notices

The root [MIT license](LICENSE) covers this project's own code. It does not
replace the licenses of dependencies or third-party assets.

## Master Studio

- The German lip-sync module by Stephan Wald is adapted from [TalkingHead](https://github.com/met4citizen/TalkingHead) by Mika Suominen. The [MIT license](src/modules/master/vendor/talkinghead/LICENSE) accompanies the vendored module.
- [MediaPipe](https://github.com/google-ai-edge/mediapipe) Tasks Vision 1.4.0
  (Google, Apache-2.0) is served locally with its LICENSE and NOTICE.
  The local browser copy disables usage uploads. The sync script checks the hashes
  of the browser bundle and the [Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker)
  and [Pose Landmarker Lite](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker) models.

## Local GNM preview

The optional [Audio2Face-3D v3.0](https://huggingface.co/nvidia/Audio2Face-3D-v3.0) network and Claire data are supplied separately by NVIDIA under the NVIDIA Open Model License. See the [model card and terms](https://huggingface.co/nvidia/Audio2Face-3D-v3.0/tree/b74132732fd9a9d29b237bec193ded64c9745e91) and [GNM model sources](avatar-engine/gnm-head/README.md#modellquellen-und-grenzen). The application does not distribute these weights, the local voice models, Studio recordings or the likeness of any person. Check the terms for each model and the rights to each recording before sharing or distributing an avatar.

## Local avatar engines

The tracking and 3DGS engine in `avatar-engine/ehm-3dgs` and the GNM neck bridge require the [SMPL-X](https://smpl-x.is.tue.mpg.de/modellicense.html) and [FLAME](https://flame.is.tue.mpg.de/modellicense.html) models, including VPoser. The Max Planck Institute for Intelligent Systems licenses them for non-commercial research only. Each user must download them separately after accepting these terms. They are not part of this repository, and the MIT license does not cover them or any avatar trained with them.

The engine image fetches the StyleUNet implementation from [GUAVA](https://github.com/Pixel-Talk/GUAVA/tree/356067ad0e68521277f5b3a174944b8ea9a92874) by pinned commit and SHA-256 and installs its LICENSE under `/usr/share/licenses/guava`. [EHM-Tracker](https://github.com/Pixel-Talk/EHM-Tracker/tree/0b3e90d5df2a428d4c8a2fcf43433a99e2a99fef), [RobustVideoMatting](https://github.com/PeterL1n/RobustVideoMatting), [PyTorch3D](https://github.com/facebookresearch/pytorch3d), [gsplat](https://github.com/nerfstudio-project/gsplat) and the [GNM](https://github.com/google/GNM/tree/b475959770e04718e20ac921ddc32a434e017ba5) models keep their own licenses. See the [engine README](avatar-engine/ehm-3dgs/README.md) for versions and checksums.

Other dependencies retain their own license files in their installed packages.
