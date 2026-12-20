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

Other dependencies retain their own license files in their installed packages.
