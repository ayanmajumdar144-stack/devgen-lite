// SPDX-License-Identifier: MIT
// Clean-room implementation of devgen.DevGenClip for DevGen Lite.
// This file is an independent clean-room implementation and is not a reconstruction
// of any previously distributed precompiled binary.

package devgen;

import android.content.ClipData;
import android.content.ClipDescription;
import android.os.IBinder;
import android.os.PersistableBundle;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;

/**
 * Stateless Android clipboard helper executed via app_process under shell UID (2000).
 *
 * Modes:
 *   set <32-lowercase-hex-nonce>   Reads bounded standard Base64 UTF-8 payload from stdin,
 *                                  marks the clip sensitive, attaches the opaque nonce, and
 *                                  invokes IClipboard.setPrimaryClip using exact parameter-type
 *                                  reflection matching.
 *   clear <32-lowercase-hex-nonce> Reads clipboard description metadata only (never calls
 *                                  getPrimaryClip) and invokes clearPrimaryClip only when the
 *                                  stored nonce exactly matches.
 *
 * Privacy invariants:
 * - Zero network, filesystem, subprocess, or clipboard-text read operations.
 * - Never logs or emits clipboard content, Base64 payloads, raw exception messages, or stack traces.
 */
public final class DevGenClip {
    private static final String SHELL_PACKAGE = "com.android.shell";
    private static final String CLIP_LABEL = "devgen";
    private static final String EXTRA_IS_SENSITIVE = "android.content.extra.IS_SENSITIVE";
    private static final String EXTRA_CLIP_NONCE = "devgen.clip_nonce";

    private static final int MAX_UTF8_BYTES = 65_536;
    private static final int MAX_BASE64_RAW_BYTES = 88_000;
    private static final int NONCE_HEX_LENGTH = 32;

    private static final String TOKEN_OK = "DEVGEN_CLIP_OK";
    private static final String TOKEN_CLEAR_OK = "DEVGEN_CLIP_CLEAR_OK";
    private static final String TOKEN_CLEAR_SKIPPED_CHANGED = "DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED";
    private static final String TOKEN_CLEAR_UNSUPPORTED = "DEVGEN_CLIP_CLEAR_UNSUPPORTED";

    private static final String ERR_INVALID_ARGS = "DEVGEN_CLIP_ERR:INVALID_ARGS";
    private static final String ERR_PAYLOAD_TOO_LARGE = "DEVGEN_CLIP_ERR:PAYLOAD_TOO_LARGE";
    private static final String ERR_INVALID_BASE64 = "DEVGEN_CLIP_ERR:INVALID_BASE64";
    private static final String ERR_UNSUPPORTED_SET_SIGNATURE = "DEVGEN_CLIP_ERR:UNSUPPORTED_SET_SIGNATURE";
    private static final String ERR_SERVICE_UNAVAILABLE = "DEVGEN_CLIP_ERR:SERVICE_UNAVAILABLE";
    private static final String ERR_INVOKE_PREFIX = "DEVGEN_CLIP_ERR:INVOKE_FAILED:";

    private static final class SignatureMatch {
        final Method method;
        final int variant;

        SignatureMatch(Method method, int variant) {
            this.method = method;
            this.variant = variant;
        }
    }

    private DevGenClip() {
    }

    public static void main(String[] args) {
        int code = run(args);
        if (code != 0) {
            System.exit(code);
        }
    }

    private static int run(String[] args) {
        if (args == null || args.length != 2 || !isValidNonce(args[1])) {
            emit(ERR_INVALID_ARGS);
            return 2;
        }
        String command = args[0];
        String nonce = args[1];

        if ("set".equals(command)) {
            return handleSet(nonce);
        }
        if ("clear".equals(command)) {
            return handleClear(nonce);
        }
        emit(ERR_INVALID_ARGS);
        return 2;
    }

    private static int handleSet(String nonce) {
        byte[] b64Bytes;
        try {
            b64Bytes = readBoundedBase64Stdin(System.in);
        } catch (IllegalStateException tooLarge) {
            emit(ERR_PAYLOAD_TOO_LARGE);
            return 2;
        } catch (IOException ioError) {
            emitInvokeFailure(ioError);
            return 5;
        }

        if (b64Bytes.length == 0) {
            emit(ERR_INVALID_BASE64);
            return 2;
        }

        byte[] decoded;
        try {
            decoded = Base64.getDecoder().decode(b64Bytes);
        } catch (IllegalArgumentException badBase64) {
            emit(ERR_INVALID_BASE64);
            return 2;
        }

        if (decoded.length > MAX_UTF8_BYTES) {
            emit(ERR_PAYLOAD_TOO_LARGE);
            return 2;
        }

        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(decoded))
                    .toString();
        } catch (CharacterCodingException badUtf8) {
            emit(ERR_INVALID_BASE64);
            return 2;
        }
        ClipData clip = ClipData.newPlainText(CLIP_LABEL, text);
        PersistableBundle extras = new PersistableBundle();
        extras.putBoolean(EXTRA_IS_SENSITIVE, true);
        extras.putString(EXTRA_CLIP_NONCE, nonce);
        clip.getDescription().setExtras(extras);

        Object clipboard;
        try {
            clipboard = getClipboardService();
        } catch (Throwable err) {
            emitInvokeFailure(err);
            return 5;
        }
        if (clipboard == null) {
            emit(ERR_SERVICE_UNAVAILABLE);
            return 4;
        }

        SignatureMatch setMethod = findSetPrimaryClip(clipboard.getClass());
        if (setMethod == null) {
            emit(ERR_UNSUPPORTED_SET_SIGNATURE);
            return 3;
        }

        try {
            invokeSetPrimaryClip(clipboard, setMethod, clip);
            emit(TOKEN_OK);
            return 0;
        } catch (Throwable err) {
            emitInvokeFailure(err);
            return 5;
        }
    }

    private static int handleClear(String nonce) {
        Object clipboard;
        try {
            clipboard = getClipboardService();
        } catch (Throwable err) {
            emitInvokeFailure(err);
            return 5;
        }
        if (clipboard == null) {
            emit(ERR_SERVICE_UNAVAILABLE);
            return 4;
        }

        SignatureMatch clearMethod = findStringContextMethod(clipboard.getClass(), "clearPrimaryClip");
        if (clearMethod == null) {
            emit(TOKEN_CLEAR_UNSUPPORTED);
            return 0;
        }

        SignatureMatch descMethod = findStringContextMethod(clipboard.getClass(), "getPrimaryClipDescription");
        if (descMethod == null) {
            emit(TOKEN_CLEAR_UNSUPPORTED);
            return 0;
        }

        try {
            Object rawDesc = invokeStringContextMethod(clipboard, descMethod);
            if (!(rawDesc instanceof ClipDescription)) {
                emit(TOKEN_CLEAR_SKIPPED_CHANGED);
                return 0;
            }
            ClipDescription desc = (ClipDescription) rawDesc;
            PersistableBundle extras = desc.getExtras();
            String storedNonce = extras != null ? extras.getString(EXTRA_CLIP_NONCE) : null;
            if (!nonce.equals(storedNonce)) {
                emit(TOKEN_CLEAR_SKIPPED_CHANGED);
                return 0;
            }
            invokeStringContextMethod(clipboard, clearMethod);
            emit(TOKEN_CLEAR_OK);
            return 0;
        } catch (Throwable err) {
            emitInvokeFailure(err);
            return 5;
        }
    }

    private static Object getClipboardService() throws Exception {
        Class<?> serviceManager = Class.forName("android.os.ServiceManager");
        Method getService = serviceManager.getMethod("getService", String.class);
        Object binderObj = getService.invoke(null, "clipboard");
        if (!(binderObj instanceof IBinder)) {
            return null;
        }
        Class<?> stub = Class.forName("android.content.IClipboard$Stub");
        Method asInterface = stub.getMethod("asInterface", IBinder.class);
        return asInterface.invoke(null, binderObj);
    }

    private static SignatureMatch findSetPrimaryClip(Class<?> serviceClass) {
        Class<?>[][] candidates = new Class<?>[][] {
            new Class<?>[] { ClipData.class, String.class, String.class, int.class, int.class },
            new Class<?>[] { ClipData.class, String.class, String.class, int.class },
            new Class<?>[] { ClipData.class, String.class, int.class },
            new Class<?>[] { ClipData.class, String.class },
        };
        return findExactMethod(serviceClass, "setPrimaryClip", candidates);
    }

    private static SignatureMatch findStringContextMethod(Class<?> serviceClass, String name) {
        Class<?>[][] candidates = new Class<?>[][] {
            new Class<?>[] { String.class, String.class, int.class, int.class },
            new Class<?>[] { String.class, String.class, int.class },
            new Class<?>[] { String.class, int.class },
            new Class<?>[] { String.class },
        };
        return findExactMethod(serviceClass, name, candidates);
    }

    private static SignatureMatch findExactMethod(
            Class<?> serviceClass,
            String name,
            Class<?>[][] candidates) {
        Method[] methods = serviceClass.getMethods();
        for (int variant = 0; variant < candidates.length; variant++) {
            Class<?>[] expected = candidates[variant];
            for (Method method : methods) {
                if (name.equals(method.getName()) && Arrays.equals(method.getParameterTypes(), expected)) {
                    return new SignatureMatch(method, variant);
                }
            }
        }
        return null;
    }

    private static void invokeSetPrimaryClip(Object clipboard, SignatureMatch match, ClipData clip)
            throws Exception {
        switch (match.variant) {
            case 0:
                match.method.invoke(clipboard, clip, SHELL_PACKAGE, null, Integer.valueOf(0), Integer.valueOf(0));
                return;
            case 1:
                match.method.invoke(clipboard, clip, SHELL_PACKAGE, null, Integer.valueOf(0));
                return;
            case 2:
                match.method.invoke(clipboard, clip, SHELL_PACKAGE, Integer.valueOf(0));
                return;
            case 3:
                match.method.invoke(clipboard, clip, SHELL_PACKAGE);
                return;
            default:
                throw new IllegalStateException("Unexpected signature variant");
        }
    }

    private static Object invokeStringContextMethod(Object clipboard, SignatureMatch match)
            throws Exception {
        switch (match.variant) {
            case 0:
                return match.method.invoke(clipboard, SHELL_PACKAGE, null, Integer.valueOf(0), Integer.valueOf(0));
            case 1:
                return match.method.invoke(clipboard, SHELL_PACKAGE, null, Integer.valueOf(0));
            case 2:
                return match.method.invoke(clipboard, SHELL_PACKAGE, Integer.valueOf(0));
            case 3:
                return match.method.invoke(clipboard, SHELL_PACKAGE);
            default:
                throw new IllegalStateException("Unexpected signature variant");
        }
    }

    private static byte[] readBoundedBase64Stdin(InputStream in) throws IOException {
        ByteArrayOutputStream compact = new ByteArrayOutputStream(1024);
        byte[] buffer = new byte[4096];
        int rawTotal = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            rawTotal += read;
            if (rawTotal > MAX_BASE64_RAW_BYTES) {
                throw new IllegalStateException("stdin payload limit exceeded");
            }
            for (int i = 0; i < read; i++) {
                byte b = buffer[i];
                if (b == ' ' || b == '\t' || b == '\r' || b == '\n') {
                    continue;
                }
                compact.write(b);
            }
        }
        return compact.toByteArray();
    }

    private static boolean isValidNonce(String nonce) {
        if (nonce == null || nonce.length() != NONCE_HEX_LENGTH) {
            return false;
        }
        for (int i = 0; i < nonce.length(); i++) {
            char c = nonce.charAt(i);
            boolean isDigit = c >= '0' && c <= '9';
            boolean isLowerHex = c >= 'a' && c <= 'f';
            if (!isDigit && !isLowerHex) {
                return false;
            }
        }
        return true;
    }

    private static void emitInvokeFailure(Throwable err) {
        Throwable target = err;
        if (err instanceof InvocationTargetException) {
            Throwable cause = ((InvocationTargetException) err).getTargetException();
            if (cause != null) {
                target = cause;
            }
        }
        String rawName = target.getClass().getSimpleName();
        StringBuilder safeName = new StringBuilder();
        for (int i = 0; i < rawName.length(); i++) {
            char c = rawName.charAt(i);
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '$') {
                safeName.append(c);
            }
        }
        String label = safeName.length() > 0 ? safeName.toString() : "Throwable";
        emit(ERR_INVOKE_PREFIX + label);
    }

    private static void emit(String token) {
        System.out.println(token);
        System.out.flush();
    }
}
