package cl.tecnologicachile.muxterm;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.KeyEvent;

import java.io.File;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hands-free dictation from a headset button, screen off.
 *
 * What the proof of concept established: a native media session that holds
 * audio focus and is actually playing receives the button where the browser
 * never did. This service keeps exactly that alive in the foreground, and on a
 * press records natively, sends the audio to muxterm's transcription endpoint
 * and drops the text into the terminal as a prompt. Nothing here goes through
 * the WebView, which would land back on the rule that blocked capture there.
 *
 * With the screen off, tones are the only feedback there is.
 */
public class HandsFreeService extends Service {

    static final String ACTION_STOP = "cl.tecnologicachile.muxterm.STOP";
    static final String ACTION_TOGGLE = "cl.tecnologicachile.muxterm.TOGGLE";
    /** The page resolved a kept dictation: refresh the notice. */
    static final String ACTION_PENDING = "cl.tecnologicachile.muxterm.PENDING";
    static final String PREFS = "muxterm";
    private static final String CHANNEL = "handsfree";
    private static final int NOTIF_ID = 1;

    /** Last status line, for the activity to show; null when not running. */
    static volatile String status = null;
    /** Mirrored into the page so its mic button can show the recording state. */
    static volatile boolean recordingNow = false;

    private MediaSession session;
    private AudioTrack track;
    private AudioFocusRequest focus;
    private MediaRecorder recorder;
    private File recFile;
    private boolean recording = false;
    private boolean busy = false;
    private long lastPress = 0;
    private long recStart = 0;
    private PowerManager.WakeLock wake;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    // Kept dictations (see Pending): retried when the network comes back, and
    // with a growing wait while muxterm stays out of reach — behind Tailscale
    // the phone can be online and the server still not answer.
    private static final long RETRY_MIN = 15000;
    private static final long RETRY_MAX = 5 * 60 * 1000L;
    private long retryDelay = RETRY_MIN;
    private ConnectivityManager.NetworkCallback netCb;
    /** Dictations whose first upload is still running; the retry leaves them alone. */
    private final Set<String> inFlight = Collections.synchronizedSet(new HashSet<String>());
    private final Runnable retryNow = new Runnable() {
        @Override public void run() { retryPending(); }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        status = "iniciando";
        createChannel();
        // Both service types from the start, while the app is still visible:
        // Android 14+ only lets a foreground service take the microphone type
        // while the app is in the foreground. Adding it later, with the screen
        // off, is refused — and a recording made without it is handed silence,
        // which Whisper then "transcribes" as subtitle credits.
        foreground("Manos libres listo — pulsa el auricular para dictar", true);

        session = new MediaSession(this, "muxterm");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public boolean onMediaButtonEvent(Intent intent) {
                KeyEvent ev = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                // Only the initial press: a held button repeats ACTION_DOWN
                // many times a second, which toggled record/stop in a chain
                // and sent Whisper a burst of unplayable millisecond files.
                if (ev != null && ev.getAction() == KeyEvent.ACTION_DOWN && ev.getRepeatCount() == 0) press(false);
                return true;
            }
            // Some stacks translate the key before it reaches us; treat those
            // the same, but they never arrive alongside the raw event.
            @Override public void onPlay()  { }
            @Override public void onPause() { }
            @Override public void onSkipToNext() { press(false); }
        });
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                        | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT)
                .setState(PlaybackState.STATE_PLAYING, 0, 1.0f)
                .build());
        session.setActive(true);

        startAudio();
        status = "listo";

        // Whatever an earlier run left: half recordings go, kept ones are retried.
        Pending.cleanup(this, null);
        try {
            netCb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) {
                    main.post(new Runnable() {
                        @Override public void run() { retryDelay = RETRY_MIN; scheduleRetry(3000); }
                    });
                }
            };
            ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).registerDefaultNetworkCallback(netCb);
        } catch (Exception e) {
            netCb = null;
        }
        scheduleRetry(4000);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // The page's own mic button, routed here: getUserMedia inside the
        // WebView is refused on this device even with the permission held,
        // and the native recorder is the path already proven to work.
        if (intent != null && ACTION_TOGGLE.equals(intent.getAction())) press(true);
        if (intent != null && ACTION_PENDING.equals(intent.getAction())) refreshPendingNotice();
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ---- the keep-alive that earns us the button ----

    private void startAudio() {
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build();
            AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
            focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attrs)
                    .setOnAudioFocusChangeListener(new AudioManager.OnAudioFocusChangeListener() {
                        @Override public void onAudioFocusChange(int change) { }
                    })
                    .build();
            am.requestAudioFocus(focus);

            int rate = 8000;
            short[] samples = new short[rate];
            for (int i = 0; i < samples.length; i++) samples[i] = (short) ((i % 2 == 0) ? 1 : -1);
            int min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            track = new AudioTrack(attrs,
                    new AudioFormat.Builder().setSampleRate(rate)
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
                    Math.max(min, samples.length * 2), AudioTrack.MODE_STATIC,
                    AudioManager.AUDIO_SESSION_ID_GENERATE);
            track.write(samples, 0, samples.length);
            track.setLoopPoints(0, samples.length, -1);
            track.play();
        } catch (Exception e) {
            status = "audio falló: " + e.getMessage();
        }
    }

    // ---- press → record → send ----

    /** One press per intent: headsets and stacks often deliver a key twice. */
    // Pressed on the screen: you see the button turn red and feel it, so the
    // start and stop tones are only noise. From the headset, with the screen
    // off, they are the only sign it heard you. Failures always sound.
    private boolean fromScreen = false;

    private void press(boolean screen) {
        long now = SystemClock.elapsedRealtime();
        if (now - lastPress < 800) return;
        lastPress = now;
        fromScreen = screen;
        toggle();
    }

    private void toggle() {
        if (busy) { tone(ToneGenerator.TONE_PROP_NACK); return; }
        if (recording) stopAndSend(); else startRecording();
    }

    private void startRecording() {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (p.getString("token", "").isEmpty() || p.getString("terminalId", "").isEmpty()) {
            // The web side has not told us where to send yet.
            status = "sin sesión: abre un panel en modo conversación";
            updateNotification("Abre un panel en modo conversación", false);
            tone(ToneGenerator.TONE_PROP_NACK);
            return;
        }
        try {
            // Android 14 wants the microphone type declared while the mic is
            // in use, on top of the media playback type we already hold.
            foreground("Grabando… pulsa de nuevo para enviar", true);
            wakeOn();
            // Its own file each time, in the app's storage (not the cache,
            // which Android may empty): it may have to wait for a connection.
            recFile = Pending.newAudio(this);
            recorder = new MediaRecorder();
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            recorder.setAudioSamplingRate(16000);
            recorder.setAudioEncodingBitRate(48000);
            recorder.setOutputFile(recFile.getAbsolutePath());
            recorder.prepare();
            recorder.start();
            recStart = SystemClock.elapsedRealtime();
            recording = true;
            recordingNow = true;
            status = "grabando";
            if (!fromScreen) tone(ToneGenerator.TONE_PROP_BEEP);
        } catch (Exception e) {
            recording = false;
            recordingNow = false;
            releaseRecorder();
            wakeOff();
            status = "no se pudo grabar: " + e.getMessage();
            foreground("No se pudo abrir el micrófono", false);
            tone(ToneGenerator.TONE_PROP_NACK);
        }
    }

    private void stopAndSend() {
        recording = false;
        recordingNow = false;
        // Under a second of audio is a mis-press, not a dictation, and the
        // container is often not even finalised yet. Drop it and say so.
        if (SystemClock.elapsedRealtime() - recStart < 1000) {
            try { recorder.stop(); } catch (Exception ignored) { }
            releaseRecorder();
            wakeOff();
            if (recFile != null) recFile.delete();
            status = "grabación demasiado corta, descartada";
            updateNotification("Demasiado corto — pulsa, habla, y vuelve a pulsar", false);
            tone(ToneGenerator.TONE_PROP_NACK);
            return;
        }
        try { recorder.stop(); } catch (Exception e) { releaseRecorder(); wakeOff(); if (recFile != null) recFile.delete(); status = "grabación vacía"; tone(ToneGenerator.TONE_PROP_NACK); foreground("Grabación vacía", false); return; }
        releaseRecorder();
        if (!fromScreen) tone(ToneGenerator.TONE_PROP_ACK);        // heard you; now working
        busy = true;
        status = "transcribiendo";
        foreground("Transcribiendo…", false);

        final SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        final String base = p.getString("baseUrl", "");
        final String token = p.getString("token", "");
        final String terminal = p.getString("terminalId", "");
        final File file = recFile;
        final String id = Pending.idOf(file);
        // Kept before the upload: if the connection drops, or the service
        // dies on the way, the recording is still here.
        inFlight.add(id);
        Pending.create(file, terminal);

        io.execute(new Runnable() {
            @Override public void run() {
                String result;
                String notice;
                int kind;
                try {
                    String text = Api.transcribe(base, token, file);
                    // Not marked ready for review yet: the page would offer
                    // it while it is being sent. If the service dies here,
                    // the audio is still there and the retry starts over.
                    try {
                        Api.send(base, token, terminal, text);
                        Pending.remove(HandsFreeService.this, id);
                        result = "Enviado: " + (text.length() > 60 ? text.substring(0, 60) + "…" : text);
                        notice = result;
                        kind = SENT;
                    } catch (Exception e) {
                        // Not sent again on its own: the first try may have
                        // landed. The page shows it for review.
                        Pending.setText(HandsFreeService.this, id, text);
                        result = "pendiente: no se pudo enviar (" + e.getMessage() + "). El texto quedó guardado: abre muxterm para revisarlo y enviarlo.";
                        notice = "No se pudo enviar: abre muxterm para revisarlo";
                        kind = KEPT_TEXT;
                    }
                } catch (Api.ServerError e) {
                    // The server answered (silence, no key): retrying gets the same.
                    Pending.remove(HandsFreeService.this, id);
                    result = "Falló: " + e.getMessage();
                    notice = result;
                    kind = FAILED;
                } catch (Api.Retryable e) {
                    result = "pendiente: no se pudo transcribir ahora (" + e.getMessage() + "). La grabación quedó guardada en el teléfono y se reintenta sola.";
                    notice = "No se pudo transcribir: grabación guardada";
                    kind = KEPT_AUDIO;
                } catch (Exception e) {
                    result = "pendiente: sin conexión. La grabación quedó guardada en el teléfono y se transcribe cuando vuelva la conexión.";
                    notice = "Sin conexión: grabación guardada";
                    kind = KEPT_AUDIO;
                }
                inFlight.remove(id);
                final String r = result;
                final String n = notice;
                final int k = kind;
                main.post(new Runnable() {
                    @Override public void run() {
                        busy = false;
                        status = r;
                        foreground(n, false);
                        // Silence means it went; a failure sounds, and "kept for
                        // later" has its own sound.
                        if (k == FAILED) tone(ToneGenerator.TONE_PROP_NACK);
                        else if (k != SENT) tone(ToneGenerator.TONE_PROP_PROMPT);
                        wakeOff();
                        if (k == KEPT_AUDIO) { retryDelay = RETRY_MIN; scheduleRetry(retryDelay); }
                        // Back to the resting message (or the pending one) after a while.
                        main.postDelayed(new Runnable() {
                            @Override public void run() { refreshPendingNotice(); }
                        }, 8000);
                    }
                });
            }
        });
    }

    private static final int SENT = 0, KEPT_AUDIO = 1, KEPT_TEXT = 2, FAILED = 3;

    private void scheduleRetry(long delay) {
        main.removeCallbacks(retryNow);
        main.postDelayed(retryNow, delay);
    }

    /**
     * Transcribes what was kept without a connection. Only transcribes: the
     * text waits for the person to see it in the page (Pending.ready).
     */
    private void retryPending() {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        final String base = p.getString("baseUrl", "");
        final String token = p.getString("token", "");
        if (base.isEmpty() || token.isEmpty()) return;
        io.execute(new Runnable() {
            @Override public void run() {
                boolean offline = false;
                int done = 0;
                String failed = null;
                for (String id : Pending.untranscribed(HandsFreeService.this)) {
                    if (inFlight.contains(id)) continue;
                    try {
                        String text = Api.transcribe(base, token, Pending.audioOf(HandsFreeService.this, id));
                        Pending.setText(HandsFreeService.this, id, text);
                        done++;
                    } catch (Api.ServerError e) {
                        Pending.remove(HandsFreeService.this, id);
                        failed = e.getMessage();
                    } catch (Exception e) {
                        offline = true;
                        break;
                    }
                }
                final boolean off = offline;
                final int got = done;
                final String fm = failed;
                main.post(new Runnable() {
                    @Override public void run() {
                        if (off) {
                            scheduleRetry(retryDelay);
                            retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
                        } else {
                            retryDelay = RETRY_MIN;
                        }
                        if (recording || busy) return;
                        if (fm != null) {
                            status = "Falló: una grabación guardada no se pudo transcribir (" + fm + ")";
                            tone(ToneGenerator.TONE_PROP_NACK);
                        }
                        // Screen off, this sound is the only sign the kept
                        // dictation is ready to review.
                        if (got > 0) tone(ToneGenerator.TONE_PROP_PROMPT);
                        refreshPendingNotice();
                    }
                });
            }
        });
    }

    /** The resting notice, or what is still kept on the phone. Main thread. */
    private void refreshPendingNotice() {
        if (recording || busy) return;
        int waiting = Pending.untranscribed(this).size();
        int ready = Pending.readyCount(this);
        if (ready > 0) {
            status = "pendiente: " + (ready == 1 ? "1 mensaje de voz guardado" : ready + " mensajes de voz guardados")
                    + " por revisar. Abre muxterm para enviarlo.";
            updateNotification(ready == 1 ? "1 mensaje de voz por revisar: abre muxterm" : ready + " mensajes de voz por revisar: abre muxterm", false);
        } else if (waiting > 0) {
            status = "pendiente: " + (waiting == 1 ? "1 grabación guardada" : waiting + " grabaciones guardadas")
                    + ", esperando conexión.";
            updateNotification(waiting == 1 ? "1 grabación guardada, esperando conexión" : waiting + " grabaciones guardadas, esperando conexión", false);
        } else if (status == null || status.startsWith("pendiente") || status.startsWith("Enviado") || status.startsWith("Falló")) {
            status = "listo";
            updateNotification("Manos libres listo — pulsa el auricular para dictar", false);
        }
    }

    private void releaseRecorder() {
        if (recorder != null) { try { recorder.release(); } catch (Exception ignored) { } recorder = null; }
    }

    // ---- plumbing ----

    private void tone(int which) {
        try { new ToneGenerator(AudioManager.STREAM_MUSIC, 90).startTone(which, 220); }
        catch (Exception ignored) { }
    }

    private void wakeOn() {
        try {
            if (wake == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "muxterm:dictado");
            }
            if (!wake.isHeld()) wake.acquire(5 * 60 * 1000L);
        } catch (Exception ignored) { }
    }

    private void wakeOff() {
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Exception ignored) { }
    }

    private void createChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Manos libres", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Dictado con el botón del auricular");
        nm.createNotificationChannel(ch);
    }

    private Notification build(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, HandsFreeService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("muxterm — manos libres")
                .setContentText(text)
                .setContentIntent(pi)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "Detener", stopPi).build())
                .build();
    }

    /** startForeground, with the service types Android 10+/14 insist on. */
    private void foreground(String text, boolean mic) {
        Notification n = build(text);
        if (Build.VERSION.SDK_INT >= 29) {
            int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
            if (mic && Build.VERSION.SDK_INT >= 30) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            startForeground(NOTIF_ID, n, type);
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    private void updateNotification(String text, boolean mic) {
        ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(NOTIF_ID, build(text));
    }

    @Override
    public void onDestroy() {
        main.removeCallbacks(retryNow);
        if (netCb != null) {
            try { ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(netCb); } catch (Exception ignored) { }
        }
        status = null;
        recordingNow = false;
        if (recording) { try { recorder.stop(); } catch (Exception ignored) { } }
        releaseRecorder();
        wakeOff();
        if (track != null) { try { track.stop(); track.release(); } catch (Exception ignored) { } }
        if (focus != null) {
            try { ((AudioManager) getSystemService(AUDIO_SERVICE)).abandonAudioFocusRequest(focus); } catch (Exception ignored) { }
        }
        if (session != null) { session.setActive(false); session.release(); }
        io.shutdownNow();
        super.onDestroy();
    }

    static void start(Context ctx) {
        Intent i = new Intent(ctx, HandsFreeService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }
}
