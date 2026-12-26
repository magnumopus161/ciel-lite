# Local 2D and Live2D avatars

Ciel supports four local avatar formats and keeps whichever file you pick in local app storage:

- **Live2D Cubism ZIP (`.zip`)**: A real Cubism 4 `.moc3` model exported with its `.model3.json` and PNG textures. Requires local Cubism Core.
- **Ciel 2D layered rig (`.ciel2d`)**: A self-contained local layered 2D rig preview (`CIEL2D01` container with separated base, iris, optional front hair, and mouth layers). Drives eye blink, cursor gaze, vowel lip-sync, and basic emotions without Cubism Core. It is **not** a Cubism `.moc3` model.
- **Flat pictures (`.png`, `.jpg`, `.webp`)**: Whole-image preview with breathing, lean, and talking hop. Importing a flat picture does not create a layered rig or a Cubism model.
- **VRM (`.vrm`)**: 3D humanoid avatar with full bone poses, expressions, and look-at.

## Live2D Cubism setup

1. Place your licensed Cubism SDK for Web Core script at `public/live2dcubismcore.min.js` before building. The script is ignored by Git. A production build includes it, so check distribution terms before sharing a build.
2. ZIP a single Cubism export with its `.model3.json`, `.moc3` and PNG textures. Keep the exported folder structure and use relative paths inside the model folder. Selected files may total up to 128 MiB uncompressed.
3. Choose the ZIP under **Settings → Character → Avatar**. Ciel stores the selected file locally and restores it on restart.

The Cubism 4 adapter drives `ParamEyeLOpen`, `ParamEyeROpen`, `ParamEyeBallX`/`Y`, `ParamAngleX`/`Y`, and `ParamMouthOpenY`. The rig must implement these parameters. It skips exported motions, physics, and sounds. Analysed speech drives mouth opening; other speech uses the existing talking animation.

## Ciel 2D layered rig format (`.ciel2d`)

A `.ciel2d` file begins with the 8-byte ASCII magic `CIEL2D01`, followed by a 4-byte big-endian manifest length, a UTF-8 JSON manifest (`version: 1`), and concatenated PNG/WebP/JPEG asset bytes referenced by offset and length (up to 64 MiB total assets).

## Desktop smoke test

With Core installed, load a trusted compatible Cubism ZIP. Check blinking, gaze above and below the face, mouth opening during speech and closing on silence. Drag the character, resize the window, restart, then switch between a `.ciel2d` layered rig, a flat picture, and a VRM. An invalid file should leave the current character visible.
