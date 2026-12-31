package cl.tecnologicachile.muxterm;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.widget.Toast;

import java.io.OutputStream;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Files the page hands over, written to the phone's Descargas.
 *
 * The page fetches them with its own session and holds them as blobs, which
 * nothing outside the WebView can read, so they arrive in pieces.
 */
final class Downloads {

    private static final class Item { Uri uri; OutputStream out; String name; String mime; }

    private final Activity act;
    private final Map<String, Item> open = new HashMap<>();
    private int last = 0;

    Downloads(Activity a) { act = a; }

    /** An id for the pieces that follow, or "" if it cannot be saved. */
    synchronized String begin(String name, String mime) {
        if (Build.VERSION.SDK_INT < 29) return "";
        Item it = new Item();
        try {
            it.name = clean(name);
            it.mime = mime == null || mime.isEmpty() ? "application/octet-stream" : mime.split(";")[0].trim();
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, it.name);
            // The type its extension says, not the one to open it with: when
            // they differ Android adds a second extension (notas.md.txt).
            v.put(MediaStore.MediaColumns.MIME_TYPE, byExtension(it.name));
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);
            ContentResolver cr = act.getContentResolver();
            it.uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (it.uri == null) return "";
            it.out = cr.openOutputStream(it.uri);
            if (it.out == null) { drop(it); return ""; }
        } catch (Exception e) {
            drop(it);
            return "";
        }
        String id = "d" + (++last);
        open.put(id, it);
        return id;
    }

    synchronized boolean chunk(String id, String b64) {
        Item it = open.get(id);
        if (it == null) return false;
        try {
            it.out.write(Base64.decode(b64, Base64.DEFAULT));
            return true;
        } catch (Exception e) {
            abort(id);
            return false;
        }
    }

    synchronized boolean end(String id, boolean show) {
        final Item it = open.remove(id);
        if (it == null) return false;
        try {
            it.out.close();
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.IS_PENDING, 0);
            act.getContentResolver().update(it.uri, v, null, null);
        } catch (Exception e) {
            drop(it);
            return false;
        }
        final boolean view = show;
        act.runOnUiThread(new Runnable() {
            @Override public void run() {
                // Always: from the background Android drops the launch below
                // without a word, and the notice is what is left to open it.
                notice(it);
                if (view) {
                    try {
                        act.startActivity(viewer(it));
                        return;
                    } catch (Exception e) { /* nothing on the phone opens it: it is saved all the same */ }
                }
                Toast.makeText(act, "Guardado en Descargas: " + it.name, Toast.LENGTH_LONG).show();
            }
        });
        return true;
    }

    synchronized void abort(String id) {
        Item it = open.remove(id);
        if (it != null) drop(it);
    }

    /** The page that was sending is gone: nothing will finish these. */
    synchronized void abortAll() {
        for (Item it : open.values()) drop(it);
        open.clear();
    }

    private void drop(Item it) {
        try { if (it.out != null) it.out.close(); } catch (Exception ignored) { }
        try { if (it.uri != null) act.getContentResolver().delete(it.uri, null, null); } catch (Exception ignored) { }
    }

    private static Intent viewer(Item it) {
        return new Intent(Intent.ACTION_VIEW)
                .setDataAndType(it.uri, it.mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
    }

    private void notice(Item it) {
        try {
            NotificationManager nm = (NotificationManager) act.getSystemService(Activity.NOTIFICATION_SERVICE);
            nm.createNotificationChannel(new NotificationChannel("descargas", "Descargas", NotificationManager.IMPORTANCE_LOW));
            int code = it.uri.hashCode();
            PendingIntent pi = PendingIntent.getActivity(act, code, viewer(it),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            nm.notify("descarga", code, new Notification.Builder(act, "descargas")
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle(it.name)
                    .setContentText("Guardado en Descargas. Toca para abrir")
                    .setContentIntent(pi)
                    .setAutoCancel(true)
                    .build());
        } catch (Exception e) { /* the file is there with or without a notice */ }
    }

    private static String clean(String name) {
        String n = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        while (n.startsWith(".")) n = n.substring(1);
        return n.isEmpty() ? "archivo" : n;
    }

    private static String byExtension(String name) {
        int dot = name.lastIndexOf('.');
        String m = dot < 0 ? null : MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT));
        return m == null ? "application/octet-stream" : m;
    }
}
