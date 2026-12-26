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

- **Source / CI build reproducibility:** **Verified** (double-build byte-for-byte identical on `main` commit `c5efcc2f91d5193ea4f7b52a66b1108fcf781a9d`, workflow run `51901644862`: `DEX 038`, `8,556 B`, `sha256=a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`).
- **Static DEX policy scan (`dexdump -d`):** **Passed** in CI.
- **Android runtime validation:** **Pending** (not yet verified on a physical Android device).
- **Xiaomi Pad 6 compatibility:** **Pending** (requires separate explicit approval).
- **Production promotion:** **Not enabled** (`activeTarget` remains `"legacyEmbedded"`, `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST` remains empty, and `DEVGEN_LITE_CLIP_DEX_BASE64` remains the active legacy DEX).

`ClipDescription.EXTRA_IS_SENSITIVE` hides the Android 13+ system clipboard preview overlay and signals compliant IMEs, and nonce-guarded `clearPrimaryClip` reduces the persistence window without overwriting newer user clipboard entries. However, neither mechanism can guarantee removal from third-party keyboard (IME) clipboard histories or clipboard manager apps that snapshot changes immediately upon `setPrimaryClip`.

Because Android `IClipboard` does not offer an atomic compare-and-delete operation, an unavoidable TOCTOU race window exists between reading the nonce via `getPrimaryClipDescription()` and invoking `clearPrimaryClip()`. A clip copied by the user or another app inside that brief Binder IPC gap could still be cleared.
