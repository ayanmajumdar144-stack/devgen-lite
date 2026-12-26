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
- **Helper-level Android runtime validation (Phase 5A, Xiaomi Pad 6):** **Completed and accepted** on Xiaomi Pad 6 (`23043RP34I`, Android 14 / API 34, HyperOS `OS2.0`) against verified `DEX 038` (`8,556 B`, `sha256=a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`), covering ASCII/Bengali/Unicode/emoji `set`, nonce-guarded `clear`, empty-clip `SKIPPED_CHANGED`, replacement protection, structured errors, corrupt-DEX handling and cleanup, unchanged legacy DEX hash, and all three manual UI confirmations.
- **Integrated clean-room lifecycle validation (`PD-1`–`PD-11`):** **Pending** separate physical-device approval on Xiaomi Pad 6 (not yet verified on hardware: `TouchEngine` `AMBIGUOUS_SET` recovery, no-paste-after-ambiguous-`SET`, `1x 250 ms` retry, `1,500 ms` total verification deadline, `AbortSignal` propagation through `AdbBridge`/`InspectHelper`/`DexDeployer`, structured `shell_v2` cleanup outcome matrix, and clipboard replacement during an active operation).
- **Production promotion:** **Not enabled** (`ACTIVE_CLIP_TARGET = 'legacyEmbedded'`, `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST = Object.freeze([])`, `android-helpers/dex-manifest.json` `activeTarget` remains `"legacyEmbedded"`, and `DEVGEN_LITE_CLIP_DEX_BASE64` remains the active legacy DEX).

`ClipDescription.EXTRA_IS_SENSITIVE` hides the Android 13+ system clipboard preview overlay and signals compliant IMEs, and nonce-guarded `clearPrimaryClip` reduces the persistence window without overwriting newer user clipboard entries. However, neither mechanism can guarantee removal from third-party keyboard (IME) clipboard histories or clipboard manager apps that snapshot changes immediately upon `setPrimaryClip`.

Because Android `IClipboard` does not offer an atomic compare-and-delete operation, an unavoidable TOCTOU race window exists between reading the nonce via `getPrimaryClipDescription()` and invoking `clearPrimaryClip()`. A clip copied by the user or another app inside that brief Binder IPC gap could still be cleared.
