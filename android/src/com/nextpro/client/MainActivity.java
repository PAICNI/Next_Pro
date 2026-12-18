package com.nextpro.client;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.net.VpnService;
import android.os.Build;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.WindowInsets;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.ServerSocket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class MainActivity extends Activity {
    static { System.loadLibrary("nextpro"); }
    private static final int PICK = 21;
    private static final int VPN = 22;
    private volatile CountDownLatch pending;
    private volatile Uri picked;
    private volatile boolean allowed;
    private WebView web;
    private String origin;
    private String token;
    private String keyAlias = "nextpro-panel-credentials";
    private final SecureRandom random = new SecureRandom();
    private native int runNode(String[] argv);

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(13, 17, 27));
        getWindow().setNavigationBarColor(Color.rgb(13, 17, 27));
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        web = new WebView(this);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        web.setBackgroundColor(Color.rgb(13, 17, 27));
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.getUrl().toString().startsWith(origin + "/");
            }
        });
        FrameLayout content = new FrameLayout(this);
        content.setBackgroundColor(Color.rgb(13, 17, 27));
        content.addView(web);
        content.setOnApplyWindowInsetsListener((view, insets) -> {
            // Keep the WebView below the status bar even in edge-to-edge windows.
            int top = insets.getSystemWindowInsetTop();
            if (Build.VERSION.SDK_INT >= 30) {
                top = insets.getInsets(WindowInsets.Type.statusBars() | WindowInsets.Type.displayCutout()).top;
            }
            view.setPadding(0, top, 0, 0);
            return insets;
        });
        setContentView(content);
        new Thread(this::startApplication, "nextpro-runtime").start();
    }

    private void startApplication() {
        try {
            byte[] bytes = new byte[32];
            random.nextBytes(bytes);
            token = Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
            int port;
            try (ServerSocket socket = new ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))) {
                port = socket.getLocalPort();
            }
            origin = "http://127.0.0.1:" + port;
            File runtime = new File(getCodeCacheDir(), "runtime");
            File state = new File(getFilesDir(), "state");
            runtime.mkdirs();
            state.mkdirs();
            copyAssets("runtime", runtime);
            int exit = runNode(new String[]{"next-pro", new File(runtime, "android/bootstrap.cjs").getPath(),
                state.getPath(), getApplicationInfo().nativeLibraryDir, Integer.toString(port), token});
            if (!isFinishing()) showError("Next Pro 内核服务已退出 (" + exit + ")");
        } catch (Exception error) {
            showError("Next Pro 启动失败");
        }
    }

    private void copyAssets(String name, File destination) throws Exception {
        String[] children = getAssets().list(name);
        if (children != null && children.length > 0) {
            destination.mkdirs();
            for (String child : children) copyAssets(name + "/" + child, new File(destination, child));
        } else {
            try (InputStream input = getAssets().open(name); FileOutputStream output = new FileOutputStream(destination)) {
                byte[] buffer = new byte[8192];
                for (int n; (n = input.read(buffer)) >= 0;) output.write(buffer, 0, n);
            }
        }
    }

    private void showError(String message) {
        runOnUiThread(() -> {
            TextView error = new TextView(this);
            error.setText(message);
            error.setPadding(30, 30, 30, 30);
            setContentView(error);
        });
    }

    public String invokeLocal(String operation, String payload) {
        JSONObject reply = new JSONObject();
        try {
            JSONObject input = new JSONObject(payload);
            Object value;
            switch (operation) {
                case "ready":
                    runOnUiThread(() -> web.loadUrl(origin + "/#" + token));
                    value = true;
                    break;
                case "encrypt": value = encrypt(input.getString("text")); break;
                case "decrypt": value = decrypt(input.getString("text")); break;
                case "pick": value = chooseFile(input.getBoolean("save")); break;
                case "readDocument":
                    try (InputStream stream = getContentResolver().openInputStream(Uri.parse(input.getString("uri")))) {
                        if (stream == null) throw new IllegalStateException("无法读取备份文件");
                        byte[] buffer = new byte[8192];
                        int size = 0;
                        try (FileOutputStream output = new FileOutputStream(input.getString("path"))) {
                            for (int n; (n = stream.read(buffer)) >= 0;) {
                                size += n;
                                if (size > 262144) throw new IllegalStateException("备份文件过大");
                                output.write(buffer, 0, n);
                            }
                        }
                    }
                    value = true;
                    break;
                case "writeDocument":
                    try (java.io.OutputStream output = getContentResolver().openOutputStream(Uri.parse(input.getString("uri")), "wt")) {
                        if (output == null) throw new IllegalStateException("无法写入备份文件");
                        output.write(Files.readAllBytes(new File(input.getString("path")).toPath()));
                    }
                    value = true;
                    break;
                case "openTun": value = openTun(); break;
                case "tunActive": value = TunnelService.isActive(); break;
                case "closeTun":
                    TunnelService.close();
                    stopService(new Intent(this, TunnelService.class));
                    value = true;
                    break;
                default: throw new IllegalArgumentException("无效的 Android 请求");
            }
            reply.put("data", value == null ? JSONObject.NULL : value);
        } catch (Exception error) {
            try { reply.put("error", error.getMessage() == null ? "Android 操作失败" : error.getMessage()); }
            catch (Exception ignored) { return "{\"error\":\"Android 操作失败\"}"; }
        }
        return reply.toString();
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(keyAlias)) return (SecretKey) store.getKey(keyAlias, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return generator.generateKey();
    }

    private String encrypt(String text) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] data = cipher.doFinal(text.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        return Base64.encodeToString(ByteBuffer.allocate(iv.length + data.length).put(iv).put(data).array(), Base64.NO_WRAP);
    }

    private String decrypt(String text) throws Exception {
        ByteBuffer buffer = ByteBuffer.wrap(Base64.decode(text, Base64.NO_WRAP));
        byte[] iv = new byte[12];
        buffer.get(iv);
        byte[] data = new byte[buffer.remaining()];
        buffer.get(data);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
        return new String(cipher.doFinal(data), StandardCharsets.UTF_8);
    }

    private String chooseFile(boolean save) throws Exception {
        picked = null;
        pending = new CountDownLatch(1);
        Intent intent = new Intent(save ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(save ? "application/octet-stream" : "*/*");
        if (save) intent.putExtra(Intent.EXTRA_TITLE, "Next-Pro-settings.nextpro");
        runOnUiThread(() -> {
            try { startActivityForResult(intent, PICK); }
            catch (Exception error) { pending.countDown(); }
        });
        if (!pending.await(120, TimeUnit.SECONDS)) return null;
        return picked == null ? null : picked.toString();
    }

    private int openTun() throws Exception {
        Intent request = VpnService.prepare(this);
        if (request != null) {
            allowed = false;
            pending = new CountDownLatch(1);
            runOnUiThread(() -> startActivityForResult(request, VPN));
            if (!pending.await(120, TimeUnit.SECONDS) || !allowed) throw new IllegalStateException("未获得 Android VPN 权限");
        }
        TunnelService.prepare();
        startForegroundService(new Intent(this, TunnelService.class));
        return TunnelService.awaitDescriptor();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK) picked = result == RESULT_OK && data != null ? data.getData() : null;
        if (request == VPN) allowed = result == RESULT_OK;
        if ((request == PICK || request == VPN) && pending != null) pending.countDown();
    }

    @Override public void onBackPressed() {
        if (web != null) web.evaluateJavascript("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))", null);
    }
}
