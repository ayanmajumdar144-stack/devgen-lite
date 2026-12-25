# Android Helpers (Clean-Room `DevGenClip`)

`android-helpers/src/devgen/DevGenClip.java` is a **clean-room** MIT-licensed replacement for the embedded `devgen.DevGenClip` DEX helper. It is not a reconstruction of any previously shipped binary.

`DevGenInspect` and `DevGenPinch` are intentionally out of scope for Phase 2.

## Toolchain

Pinned in `android-helpers/dex-manifest.json` (built reproducibly in GitHub Actions `.github/workflows/dex-reproducibility.yml`):
- **JDK:** Eclipse Temurin 17 LTS (`javac --release 8 -g:none -encoding UTF-8 -Xlint:all -Werror`)
- **Android `compileSdk`:** `android-34`
- **D8:** `build-tools;35.0.0` (`d8 --release --min-api 26 --no-desugaring`)
- **Output:** Raw deterministic `classes.dex` (no ZIP/JAR container timestamps)

## Status & Privacy Limitations

The embedded `DEVGEN_LITE_CLIP_DEX_BASE64` payload in `src/touch/clipboard-helper.ts` remains the verified legacy DEX until the CI JDK 17 reproducibility workflow and Android API 26–35 emulator checks pass.

`ClipDescription.EXTRA_IS_SENSITIVE` hides the Android 13+ system clipboard preview overlay and signals compliant IMEs, and nonce-guarded `clearPrimaryClip` reduces the persistence window without overwriting newer user clipboard entries. However, neither mechanism can guarantee removal from third-party keyboard (IME) clipboard histories or clipboard manager apps that snapshot changes immediately upon `setPrimaryClip`.

Because Android `IClipboard` does not offer an atomic compare-and-delete operation, an unavoidable TOCTOU race window exists between reading the nonce via `getPrimaryClipDescription()` and invoking `clearPrimaryClip()`. A clip copied by the user or another app inside that brief Binder IPC gap could still be cleared.
