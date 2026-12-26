# Local Live2D avatars

1. Place your licensed Cubism SDK for Web Core script at `public/live2dcubismcore.min.js` before building. The script is ignored by Git. A production build includes it, so check distribution terms before sharing a build.
2. ZIP a single Cubism export with its .model3.json, .moc3 and PNG textures. Keep the exported folder structure. Use relative paths inside the model folder. Selected files may total up to 128 MiB uncompressed.
3. Choose the ZIP under Avatar. Ciel stores the selected file locally and restores it on restart.

The Cubism 4 adapter drives ParamEyeLOpen, ParamEyeROpen, ParamEyeBallX/Y, ParamAngleX/Y and ParamMouthOpenY. The rig must implement these parameters. It skips exported motions, physics and sounds. Analysed speech drives mouth opening. Other speech uses the existing talking animation.

PNG, JPEG and WebP use a flat preview with whole-image motion. Importing a picture does not create a Cubism rig.

## Desktop smoke test

With Core installed, load a trusted compatible rig. Check blinking, gaze above and below the face, mouth opening during speech and closing on silence. Drag the character, resize the window, restart, then switch to a picture and a VRM. An invalid ZIP should leave the current character visible.
