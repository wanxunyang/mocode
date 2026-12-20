package com.mocode.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.webkit.WebResourceResponse;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 薄壳主界面：WebView 加载桌面内嵌服务（UI/同步全在桌面侧），
 * 原生只负责三件事：配对持久化、扫码入口、断线兜底页。
 */
public class MainActivity extends Activity {
    private static final int REQ_SCAN = 1001;
    private static final int REQ_FILE = 1002;

    private WebView webView;
    private LinearLayout offlineView;
    private ValueCallback<Uri[]> fileCallback;
    private volatile String pageOrigin;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        webView = findViewById(R.id.webview);
        offlineView = findViewById(R.id.offline);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // ngrok 免费域只对「浏览器 UA（Mozilla）」出拦截提示页：主文档能带跳过头，
        // 但 CSS/JS/fetch/WS 子请求带不了头，会被换成 HTML 提示页 → 整页裸奔无样式（实测踩过）。
        // 换成非浏览器 UA 后所有请求（含 WebSocket 升级）都不触发拦截页，页面是我们自己的，无副作用。
        settings.setUserAgentString("MoCodeMobile/1.2.1 (Android; MoCode app)");
        webView.addJavascriptInterface(new Bridge(), "MoCodeNative");
        webView.setBackgroundColor(0xFFF7F7F8);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true; // 仅允许应用主动加载配对页，不把原生桥暴露给外部网页。
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String origin = uri.getScheme() + "://" + uri.getAuthority();
                String path = uri.getPath();
                if (!origin.equals(pageOrigin) || path == null) return null;
                if (!request.isForMainFrame() && path.startsWith("/api/")) return null;
                String asset = path.equals("/") ? "index.html" : path.substring(1);
                switch (asset) {
                    case "index.html": case "app.js": case "style.css":
                    case "shared/conversation.js": case "shared/conversation.css":
                        String mime = asset.endsWith(".js") ? "application/javascript" :
                                asset.endsWith(".css") ? "text/css" : "text/html";
                        try {
                            return new WebResourceResponse(mime, "UTF-8", getAssets().open(asset));
                        } catch (java.io.IOException e) {
                            runOnUiThread(MainActivity.this::showOffline);
                        }
                }
                return new WebResourceResponse("text/plain", "UTF-8", null);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // 只为主文档失败显示离线页；子资源（favicon 等）失败不打扰。
                if (request.isForMainFrame()) showOffline();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = params.createIntent();
                try {
                    startActivityForResult(intent, REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        Button retry = findViewById(R.id.retry);
        Button rescan = findViewById(R.id.rescan);
        Button paste = findViewById(R.id.paste);
        retry.setOnClickListener(v -> {
            if (Pairing.has(this)) load();
            else startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN);
        });
        rescan.setOnClickListener(v -> startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN));
        paste.setOnClickListener(v -> showPasteInput());

        handleDeepLink(getIntent());
        if (!Pairing.has(this)) {
            // 首启进开屏欢迎页，由用户主动点「扫码连接」；不自动弹相机。
            showWelcome();
        } else {
            load();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleDeepLink(intent);
    }

    private void handleDeepLink(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && "mocode".equals(data.getScheme()) && "pair".equals(data.getHost())) {
            if (Pairing.save(this, data.toString())) {
                Toast.makeText(this, R.string.app_name, Toast.LENGTH_SHORT).show();
                load();
            }
        }
    }

    private void load() {
        String url = Pairing.url(this);
        if (url.isEmpty()) {
            startActivityForResult(new Intent(this, ScanActivity.class), REQ_SCAN);
            return;
        }
        offlineView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        Uri target = Uri.parse(url);
        if (!("https".equals(target.getScheme()) || "http".equals(target.getScheme()))
                || target.getHost() == null || !"/".equals(target.getPath())) {
            showOffline();
            return;
        }
        pageOrigin = target.getScheme() + "://" + target.getAuthority();
        // 同一电脑换 token 时也重新初始化页面，而不只是触发 hashchange。
        webView.loadUrl(pageOrigin + "/?launch=" + System.nanoTime() + "#" + target.getEncodedFragment());
    }

    private void showOffline() {
        ((Button) findViewById(R.id.retry)).setText("重新连接");
        webView.setVisibility(View.GONE);
        offlineView.setVisibility(View.VISIBLE);
        TextView title = findViewById(R.id.offline_title);
        title.setText(R.string.offline_title);
        TextView hint = findViewById(R.id.offline_hint);
        hint.setText(getString(R.string.offline_hint) + "\n" + Pairing.base(this));
    }

    /** 配对页：复用离线页容器，换文案；扫码/粘贴地址两个出口，任何失败都回到这里。 */
    private void showPairing() {
        webView.setVisibility(View.GONE);
        offlineView.setVisibility(View.VISIBLE);
        TextView title = findViewById(R.id.offline_title);
        title.setText(R.string.pair_title);
        TextView hint = findViewById(R.id.offline_hint);
        hint.setText(R.string.pair_hint);
        Button retry = findViewById(R.id.retry);
        retry.setText(R.string.scan_connect);
    }

    /** 开屏欢迎页：品牌 + 一句话介绍 + 主动入口；绝不自动进扫码。 */
    private void showWelcome() {
        webView.setVisibility(View.GONE);
        offlineView.setVisibility(View.VISIBLE);
        TextView title = findViewById(R.id.offline_title);
        title.setText(R.string.welcome_title);
        TextView hint = findViewById(R.id.offline_hint);
        hint.setText(R.string.welcome_hint);
        Button retry = findViewById(R.id.retry);
        retry.setText(R.string.scan_connect);
    }

    /** 粘贴配对地址：电脑「手机接入」页可复制完整地址，免扫码。 */
    private void showPasteInput() {
        EditText input = new EditText(this);
        input.setHint(R.string.manual_hint);
        new AlertDialog.Builder(this)
                .setTitle(R.string.paste_title)
                .setView(input)
                .setPositiveButton(R.string.confirm, (dialog, which) -> {
                    if (Pairing.save(this, input.getText().toString())) {
                        load();
                    } else {
                        Toast.makeText(this, R.string.scan_invalid, Toast.LENGTH_LONG).show();
                    }
                })
                .setNegativeButton(R.string.cancel, null)
                .show();
    }

    @Override
    public void onBackPressed() {
        if (webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SCAN) {
            // 扫码取消/失败绝不退出 App：有配对回会话，无配对留在配对页。
            if (Pairing.has(this)) {
                load();
            } else {
                showPairing();
            }
        } else if (requestCode == REQ_FILE && fileCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getData() != null) results = new Uri[]{data.getData()};
                else if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                }
            }
            fileCallback.onReceiveValue(results);
            fileCallback = null;
        }
    }

    /** 页面可调用的原生能力：重新扫码 + 录音（语音输入的采集端，识别在电脑）。 */
    private final class Bridge {
        @JavascriptInterface
        public void rescan() {
            runOnUiThread(() -> {
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class), REQ_SCAN);
            });
        }

        @JavascriptInterface
        public boolean micReady() {
            return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }

        @JavascriptInterface
        public void requestMic() {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 2001));
        }

        /** 开始录 16kHz 单声道 int16 PCM（桌面 ASR 直接要的格式，不做任何编解码）。 */
        @JavascriptInterface
        public boolean startRecording() {
            if (!micReady() || recorder != null) return false;
            try {
                int min = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                AudioRecord record = new AudioRecord(MediaRecorder.AudioSource.MIC, 16000,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, 8192));
                if (record.getState() != AudioRecord.STATE_INITIALIZED) { record.release(); return false; }
                recorder = record;
                recordBuffer = new ByteArrayOutputStream();
                record.startRecording();
                recordThread = new Thread(() -> {
                    byte[] buf = new byte[4096];
                    while (recorder == record && record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                        int n = record.read(buf, 0, buf.length);
                        if (n > 0) synchronized (recordBuffer) { recordBuffer.write(buf, 0, n); }
                    }
                }, "mocode-mic");
                recordThread.start();
                return true;
            } catch (SecurityException | IllegalStateException e) {
                releaseRecorder();
                return false;
            }
        }

        /** 停止并返回整段 PCM 的 base64（页面 POST /api/transcribe）。最长 60s，防止忘关吃内存。 */
        @JavascriptInterface
        public String stopRecording() {
            AudioRecord record = recorder;
            if (record == null) return "";
            recorder = null;
            try { record.stop(); } catch (IllegalStateException ignored) { }
            try { if (recordThread != null) recordThread.join(1000); } catch (InterruptedException ignored) { }
            record.release();
            recordThread = null;
            byte[] pcm;
            synchronized (recordBuffer) { pcm = recordBuffer.toByteArray(); }
            recordBuffer = new ByteArrayOutputStream();
            int cap = 60 * 16000 * 2;
            if (pcm.length > cap) {
                byte[] tail = new byte[cap];
                System.arraycopy(pcm, pcm.length - cap, tail, 0, cap);
                pcm = tail;
            }
            return Base64.encodeToString(pcm, Base64.NO_WRAP);
        }
    }

    private volatile AudioRecord recorder;
    private Thread recordThread;
    private ByteArrayOutputStream recordBuffer = new ByteArrayOutputStream();

    private void releaseRecorder() {
        AudioRecord record = recorder;
        recorder = null;
        if (record != null) {
            try { record.stop(); } catch (IllegalStateException ignored) { }
            record.release();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        // 切后台就停录音：不留开着的麦克风；页面点麦克风结束时会拿到已录部分。
        if (recorder != null) releaseRecorder();
    }
}