package cl.tecnologicachile.muxterm;

import android.Manifest;
import android.app.Activity;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * muxterm in a WebView, with the hands-free service underneath.
 *
 * The WebView is only the screen. Everything that has to survive the screen
 * going off — the media session, the recording, the upload — lives in
 * HandsFreeService, which the page feeds through a small bridge: the auth
 * token and which terminal is open in modo conversación.
 */
public class MainActivity extends Activity {

    // The full name: the short one needs the VPN's search domain, which the
    // WebView does not always apply (ERR_NAME_NOT_RESOLVED while the rest of
    // the phone resolves it).
    private static final String DEFAULT_URL = "https://muxterm-gquiero.tecnologicachile.local:3002/workspace";
    private static final int REQ_PERMS = 7;

    private AwakeWebView web;
    private Downloads files;
    private android.net.Uri home;
    private TextView fallback;
    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.BLACK);

        // A WebView has no address bar, so a page that fails to load needs a
        // way back that is not killing the app. Hidden until that happens.
        fallback = new TextView(this);
        fallback.setTextColor(0xFFDDDDDD);
        fallback.setBackgroundColor(0xFF111111);
        fallback.setTextSize(14);
        fallback.setPadding(32, 24, 32, 24);
        fallback.setGravity(android.view.Gravity.CENTER);
        fallback.setVisibility(android.view.View.GONE);
        fallback.setOnClickListener(new android.view.View.OnClickListener() {
            @Override public void onClick(android.view.View v) { if (web != null) web.reload(); }
        });
        root.addView(fallback);

        web = new AwakeWebView(this);
        root.addView(web, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // the page keeps its token in localStorage
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // A link asking for a new tab goes through onCreateWindow; without
        // this it loads over muxterm.
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        files = new Downloads(this);
        // The only downloads that get here are plain links to muxterm (the APK,
        // the CA): the browser knows what to do with them.
        web.setDownloadListener(new android.webkit.DownloadListener() {
            @Override public void onDownloadStart(String url, String ua, String cd, String mime, long len) { openOutside(url); }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, android.webkit.WebResourceRequest r) {
                if (!r.isForMainFrame() || isHome(r.getUrl())) return false;
                openOutside(r.getUrl().toString());
                return true;
            }
            @Override public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                fallback.setVisibility(android.view.View.GONE);
                files.abortAll();
            }
            @Override public void onReceivedError(WebView v, int code, String desc, String failingUrl) {
                if (failingUrl != null && failingUrl.equals(v.getUrl())) showFallback(desc);
            }
            @Override public void onReceivedSslError(WebView v, android.webkit.SslErrorHandler h, android.net.http.SslError err) {
                h.cancel();
                showFallback("certificado no válido (" + err.getPrimaryError() + ")");
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView v, boolean dialog, boolean userGesture, android.os.Message result) {
                if (!userGesture) return false;
                // The address is only known once something tries to load it:
                // a throwaway view catches it and the phone's browser opens it.
                final WebView probe = new WebView(MainActivity.this);
                probe.setWebViewClient(new WebViewClient() {
                    private boolean done = false;
                    private void go(String url) {
                        if (done || url == null || url.startsWith("about:")) return;
                        done = true;
                        probe.stopLoading();
                        openOutside(url);
                        ui.post(new Runnable() { @Override public void run() { probe.destroy(); } });
                    }
                    @Override public boolean shouldOverrideUrlLoading(WebView w, android.webkit.WebResourceRequest r) {
                        go(r.getUrl().toString());
                        return true;
                    }
                    @Override public void onPageStarted(WebView w, String url, android.graphics.Bitmap icon) { go(url); }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(probe);
                result.sendToTarget();
                return true;
            }
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                // Grant on the spot — deferring it is one of the ways the page
                // ends up seeing a denial. The page inside the app normally
                // records natively instead, so this is a fallback.
                boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
                if (mic) request.grant(request.getResources()); else request.deny();
                if (!mic) android.widget.Toast.makeText(MainActivity.this, "Sin permiso de micrófono", android.widget.Toast.LENGTH_SHORT).show();
            }
        });
        web.addJavascriptInterface(new Bridge(), "muxtermNative");

        SharedPreferences p = getSharedPreferences(HandsFreeService.PREFS, MODE_PRIVATE);
        String url = p.getString("url", DEFAULT_URL);
        if (getIntent() != null && getIntent().getData() != null) {
            url = getIntent().getData().toString();
            p.edit().putString("url", url).apply();
        }
        home = android.net.Uri.parse(url);
        web.loadUrl(url);

        askPermissionsThenStart();
        ui.post(refresh);
    }

    private void askPermissionsThenStart() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
            need.add("android.permission.POST_NOTIFICATIONS");
        if (need.isEmpty()) HandsFreeService.start(this);
        else requestPermissions(need.toArray(new String[0]), REQ_PERMS);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code != REQ_PERMS) return;
        boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (mic) HandsFreeService.start(this);
        else android.widget.Toast.makeText(this, "Sin permiso de micrófono: el manos libres no puede grabar", android.widget.Toast.LENGTH_LONG).show();
    }

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            String st = HandsFreeService.status;
            // Let the page paint the recording state on its own mic button, the
            // way it does when it records itself in a browser.
            if (web != null) {
                web.evaluateJavascript("window.muxtermNativeState&&window.muxtermNativeState({recording:"
                        + HandsFreeService.recordingNow + ",status:" + org.json.JSONObject.quote(st == null ? "detenido" : st)
                        + ",pending:" + Pending.readyCount(MainActivity.this) + "})", null);
            }
            ui.postDelayed(this, 1000);
        }
    };

    /** How long the page is kept running once out of sight. */
    private static final long AWAKE_MS = 60 * 60 * 1000L;

    /**
     * A WebView that does not hear its window went away.
     *
     * The engine freezes a hidden page after a minute, whatever this process
     * does: it stops answering muxterm, which drops it, and coming back means
     * connecting again. Not told, it keeps running. The page is told instead
     * (tellPage), since it does act on being hidden: which device sizes a
     * terminal, what counts as seen.
     */
    private static final class AwakeWebView extends WebView {
        private boolean hiddenFromIt = false;
        AwakeWebView(android.content.Context c) { super(c); }
        @Override protected void onWindowVisibilityChanged(int v) {
            hiddenFromIt = v != VISIBLE;
            if (v == VISIBLE) super.onWindowVisibilityChanged(v);
        }
        /** Long enough out of sight: let it sleep. */
        void rest() { if (hiddenFromIt) super.onWindowVisibilityChanged(GONE); }
    }

    private final Runnable rest = new Runnable() {
        @Override public void run() { if (web != null) web.rest(); }
    };

    private void tellPage(boolean hidden) {
        if (web == null) return;
        web.evaluateJavascript("(function(h){var d=document;"
                + "if(h){Object.defineProperty(d,'visibilityState',{configurable:true,get:function(){return 'hidden'}});"
                + "Object.defineProperty(d,'hidden',{configurable:true,get:function(){return true}});}"
                + "else{delete d.visibilityState;delete d.hidden;}"
                + "d.dispatchEvent(new Event('visibilitychange'));})(" + hidden + ")", null);
    }

    @Override
    protected void onStop() {
        super.onStop();
        tellPage(true);
        ui.removeCallbacks(rest);
        ui.postDelayed(rest, AWAKE_MS);
    }

    @Override
    protected void onStart() {
        super.onStart();
        ui.removeCallbacks(rest);
        tellPage(false);
    }

    /** muxterm itself. Nothing else loads in here: it would get the bridge. */
    private boolean isHome(android.net.Uri u) {
        return home != null && "https".equals(u.getScheme())
                && u.getAuthority() != null && u.getAuthority().equalsIgnoreCase(home.getAuthority());
    }

    private void openOutside(String url) {
        android.net.Uri u = android.net.Uri.parse(url);
        String sc = u.getScheme() == null ? "" : u.getScheme().toLowerCase(java.util.Locale.ROOT);
        if (!sc.equals("http") && !sc.equals("https") && !sc.equals("mailto") && !sc.equals("tel")) return;
        try {
            startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, u)
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception e) {
            android.widget.Toast.makeText(this, "No hay una app para abrir este enlace", android.widget.Toast.LENGTH_SHORT).show();
        }
    }

    private void showFallback(String why) {
        fallback.setText("No se pudo cargar muxterm" + (why == null || why.isEmpty() ? "" : ": " + why) + "\n\nToca para reintentar");
        fallback.setVisibility(android.view.View.VISIBLE);
    }

    /** What the page hands us. Kept to the minimum the service needs. */
    private final class Bridge {
        /** Start or stop a native dictation from the page's mic button. */
        @JavascriptInterface
        public void dictate() {
            android.content.Intent i = new android.content.Intent(MainActivity.this, HandsFreeService.class)
                    .setAction(HandsFreeService.ACTION_TOGGLE);
            startService(i);
        }

        /** "Claude finished" from the page: a WebView has no Notification API. */
        @JavascriptInterface
        public void notify(String title, String body) {
            try {
                android.app.NotificationManager nm = (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (Build.VERSION.SDK_INT >= 26) {
                    nm.createNotificationChannel(new android.app.NotificationChannel("avisos", "Avisos de Claude", android.app.NotificationManager.IMPORTANCE_DEFAULT));
                }
                android.content.Intent open = new android.content.Intent(MainActivity.this, MainActivity.class)
                        .setFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP);
                android.app.PendingIntent pi = android.app.PendingIntent.getActivity(MainActivity.this, 2, open, android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
                android.app.Notification n = new android.app.Notification.Builder(MainActivity.this, "avisos")
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle(title == null ? "muxterm" : title)
                        .setContentText(body == null ? "" : body)
                        .setStyle(new android.app.Notification.BigTextStyle().bigText(body == null ? "" : body))
                        .setContentIntent(pi)
                        .setAutoCancel(true)
                        .build();
                nm.notify((int) (System.currentTimeMillis() % 100000), n);
            } catch (Exception e) { /* a missed notice is not worth a crash */ }
        }

        /** Dictations kept without a connection, already transcribed, for review. */
        @JavascriptInterface
        public String pendingList() {
            return Pending.ready(MainActivity.this).toString();
        }

        /** Sent from the page, or turned down there: either way it is done. */
        @JavascriptInterface
        public void resolvePending(String id) {
            Pending.remove(MainActivity.this, id);
            // Only to refresh its notice: a stopped service stays stopped.
            if (HandsFreeService.status == null) return;
            try {
                startService(new android.content.Intent(MainActivity.this, HandsFreeService.class)
                        .setAction(HandsFreeService.ACTION_PENDING));
            } catch (Exception ignored) { }
        }

        /** A file from the page, in base64 pieces. See Downloads. */
        @JavascriptInterface
        public String saveBegin(String name, String mime) { return files.begin(name, mime); }
        @JavascriptInterface
        public boolean saveChunk(String id, String b64) { return files.chunk(id, b64); }
        @JavascriptInterface
        public boolean saveEnd(String id, boolean open) { return files.end(id, open); }
        @JavascriptInterface
        public void saveAbort(String id) { files.abort(id); }

        @JavascriptInterface
        public void setContext(String token, String terminalId, String origin) {
            SharedPreferences.Editor e = getSharedPreferences(HandsFreeService.PREFS, MODE_PRIVATE).edit();
            if (token != null && !token.isEmpty()) e.putString("token", token);
            if (terminalId != null) e.putString("terminalId", terminalId);
            if (origin != null && !origin.isEmpty()) e.putString("baseUrl", origin);
            e.apply();
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacks(refresh);
        ui.removeCallbacks(rest);
        // The service outlives the activity on purpose: closing the screen
        // must not end hands-free. "Detener" in the notification does that.
        super.onDestroy();
    }
}
