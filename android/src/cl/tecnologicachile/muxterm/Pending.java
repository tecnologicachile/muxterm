package cl.tecnologicachile.muxterm;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Dictations that have not reached Claude yet, kept in the app's own storage.
 *
 * Every recording gets its own name ("d" + time): one fixed file meant the
 * next dictation overwrote a kept one. Two files per dictation:
 *   d123.m4a   the audio, while it still has to be transcribed
 *   d123.json  { terminalId, createdAt, text }
 * Once transcribed the text goes into the json and the audio is deleted, so a
 * json with no audio beside it is ready for the person to review in the page.
 * Nothing kept is ever sent without that review.
 */
final class Pending {

    static final Object LOCK = new Object();

    private Pending() { }

    static File dir(Context c) {
        File d = new File(c.getFilesDir(), "pendientes");
        if (!d.isDirectory()) d.mkdirs();
        return d;
    }

    static File newAudio(Context c) {
        return new File(dir(c), "d" + System.currentTimeMillis() + ".m4a");
    }

    static String idOf(File audio) {
        String n = audio.getName();
        int dot = n.indexOf('.');
        return dot > 0 ? n.substring(0, dot) : n;
    }

    private static boolean validId(String id) {
        return id != null && id.matches("d\\d{1,20}");
    }

    private static File meta(File dir, String id) { return new File(dir, id + ".json"); }
    private static File audio(File dir, String id) { return new File(dir, id + ".m4a"); }

    /** Written when the recording stops, before anything is uploaded. */
    static void create(File audioFile, String terminalId) {
        try {
            JSONObject j = new JSONObject();
            j.put("terminalId", terminalId);
            j.put("createdAt", System.currentTimeMillis());
            j.put("text", "");
            synchronized (LOCK) { write(meta(audioFile.getParentFile(), idOf(audioFile)), j.toString()); }
        } catch (Exception ignored) { }
    }

    /** Transcribed: keep the text, the audio is no longer needed. */
    static void setText(Context c, String id, String text) {
        synchronized (LOCK) {
            File d = dir(c);
            try {
                JSONObject j = read(meta(d, id));
                if (j == null) return;
                j.put("text", text);
                write(meta(d, id), j.toString());
                audio(d, id).delete();
            } catch (Exception ignored) { }
        }
    }

    static void remove(Context c, String id) {
        if (!validId(id)) return;
        synchronized (LOCK) {
            File d = dir(c);
            audio(d, id).delete();
            meta(d, id).delete();
        }
    }

    /** Ids still waiting for a transcription, oldest first. */
    static List<String> untranscribed(Context c) {
        List<String> out = new ArrayList<>();
        synchronized (LOCK) {
            File d = dir(c);
            for (String id : ids(d)) if (audio(d, id).isFile()) out.add(id);
        }
        return out;
    }

    static File audioOf(Context c, String id) { return audio(dir(c), id); }

    static String terminalOf(Context c, String id) {
        synchronized (LOCK) {
            JSONObject j = read(meta(dir(c), id));
            return j == null ? "" : j.optString("terminalId", "");
        }
    }

    /** Transcribed ones, for the page's review dialog. */
    static JSONArray ready(Context c) {
        JSONArray a = new JSONArray();
        synchronized (LOCK) {
            File d = dir(c);
            for (String id : ids(d)) {
                if (audio(d, id).isFile()) continue;
                JSONObject j = read(meta(d, id));
                if (j == null || j.optString("text", "").isEmpty()) continue;
                try {
                    JSONObject o = new JSONObject();
                    o.put("id", id);
                    o.put("terminalId", j.optString("terminalId", ""));
                    o.put("text", j.optString("text", ""));
                    o.put("createdAt", j.optLong("createdAt", 0));
                    a.put(o);
                } catch (Exception ignored) { }
            }
        }
        return a;
    }

    static int readyCount(Context c) {
        synchronized (LOCK) {
            File d = dir(c);
            int n = 0;
            for (String id : ids(d)) if (!audio(d, id).isFile()) n++;
            return n;
        }
    }

    /**
     * Audio with no json is a recording that never finished (a mis-press, or
     * the service died while recording). Left alone while it may still be the
     * one being recorded.
     */
    static void cleanup(Context c, File recordingNow) {
        synchronized (LOCK) {
            File d = dir(c);
            File[] fs = d.listFiles();
            if (fs == null) return;
            long old = System.currentTimeMillis() - 30 * 60 * 1000L;
            for (File f : fs) {
                if (!f.getName().endsWith(".m4a") || f.equals(recordingNow)) continue;
                if (!meta(d, idOf(f)).isFile() && f.lastModified() < old) f.delete();
            }
        }
    }

    // ---- files ----

    private static List<String> ids(File d) {
        List<String> out = new ArrayList<>();
        String[] names = d.list();
        if (names == null) return out;
        Arrays.sort(names);
        for (String n : names) {
            if (!n.endsWith(".json")) continue;
            String id = n.substring(0, n.length() - 5);
            if (validId(id)) out.add(id);
        }
        return out;
    }

    private static JSONObject read(File f) {
        if (!f.isFile()) return null;
        try {
            InputStream in = new FileInputStream(f);
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            in.close();
            return new JSONObject(new String(b.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    /** Through a temp file, so a crash mid-write leaves the old json, not half of one. */
    private static void write(File f, String s) throws Exception {
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        FileOutputStream out = new FileOutputStream(tmp);
        out.write(s.getBytes(StandardCharsets.UTF_8));
        out.getFD().sync();
        out.close();
        if (!tmp.renameTo(f)) { f.delete(); tmp.renameTo(f); }
    }
}
