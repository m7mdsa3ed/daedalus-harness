package com.daedalus.rust;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputContentInfo;
import android.webkit.MimeTypeMap;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * Files in and out, and the camera (`droid/files.rs`).
 *
 * A pick is asked under a number. Each file comes back as `files`, saying that number, the way to it, its name and its
 * type, and then the number alone says there are no more, also when the reader backed out. A pasted one is `pasted`,
 * with its name and type, and a third field when it could not be read.
 */
final class Files {

    private static final int PICK = 200;
    private static final int FOLDER = 201;
    private static final int PHOTO = 202;
    private static final int ASK_STORAGE = 204;

    private static final String SEP = "\u001f";
    private static final String ANY = "application/octet-stream";

    /** The number the app waits on. It and the next three outlive the activity, and are the main thread's. */
    private static String waiting;
    private static File photo;
    /** A download that waits for the reader to allow it, before Android 10. */
    private static String heldName;
    private static byte[] held;

    private static boolean swept;

    private Files() {}

    /** Called for each activity, before anything of it is used. */
    static void attach(Activity activity) {
        // What another app was given to look at, the last time.
        if (!swept) {
            swept = true;
            File[] old = new File(activity.getCacheDir(), "shared").listFiles();
            if (old != null) for (File one : old) one.delete();
        }
        Bridge.listen(new Bridge.Listener() {
            @Override
            public void onActivityResult(Activity activity, int request, int result, Intent data) {
                if (request >= PICK && request <= PHOTO) answered(activity.getApplicationContext(), request, result == Activity.RESULT_OK, data);
            }

            @Override
            public void onRequestPermissionsResult(Activity activity, int request, String[] permissions, int[] results) {
                boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
                if (request == ASK_STORAGE && held != null) {
                    String name = heldName;
                    byte[] bytes = held;
                    held = null;
                    if (!granted) tell(activity, "Not saved: this app may not write to the phone's storage.");
                    else if (!keep(activity, name, bytes)) tell(activity, "Couldn't save " + name);
                }
            }

            @Override
            public void onDestroy(Activity activity) {
                if (activity.isFinishing()) end();
            }
        });
    }

    // Picking.

    static String pick(Activity activity, String id, byte[] bytes) {
        Intent open = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        return ask(activity, id, () -> launch(activity, open, PICK));
    }

    static String folder(Activity activity, String id, byte[] bytes) {
        return ask(activity, id, () -> launch(activity, new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), FOLDER));
    }

    static String photo(Activity activity, String id, byte[] bytes) {
        // The camera app takes it, so this app asks for no camera of its own.
        return ask(activity, id, () -> shoot(activity));
    }

    private static String ask(Activity activity, String id, Runnable start) {
        activity.runOnUiThread(() -> {
            // One that was never answered would be waited on for good.
            end();
            waiting = id;
            start.run();
        });
        return id;
    }

    private static void launch(Activity activity, Intent intent, int request) {
        try {
            activity.startActivityForResult(intent, request);
        } catch (ActivityNotFoundException | SecurityException e) {
            Log.w("Daedalus", "nothing to pick with", e);
            tell(activity, "This phone has no app for that.");
            end();
        }
    }

    private static void shoot(Activity activity) {
        if (waiting == null) return;
        File dir = new File(activity.getCacheDir(), "camera");
        dir.mkdirs();
        photo = new File(dir, "photo.jpg");
        photo.delete();
        Uri into = shared(activity, photo);
        Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, into).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        camera.setClipData(ClipData.newRawUri("", into));
        launch(activity, camera, PHOTO);
    }

    /** No more of what was asked. */
    private static void end() {
        if (waiting != null) Bridge.send("files", waiting, null);
        waiting = null;
    }

    private static void answered(Context context, int request, boolean ok, Intent data) {
        String id = waiting;
        waiting = null;
        if (id == null) return;
        File taken = photo;
        new Thread(() -> {
            try {
                if (!ok) return;
                if (request == PHOTO) {
                    if (taken != null && taken.length() > 0) {
                        String name = "photo-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.ROOT).format(new Date()) + ".jpg";
                        give(context, id, "", name, "image/jpeg", Uri.fromFile(taken));
                        taken.delete();
                    }
                } else if (request == FOLDER) {
                    if (data == null || data.getData() == null) return;
                    Uri tree = data.getData();
                    String root = DocumentsContract.getTreeDocumentId(tree);
                    String name = nameOf(context.getContentResolver(), DocumentsContract.buildDocumentUriUsingTree(tree, root));
                    walk(context, id, tree, root, (name.isEmpty() ? "folder" : name) + "/");
                } else {
                    for (Uri uri : uris(data)) {
                        ContentResolver resolver = context.getContentResolver();
                        String name = nameOf(resolver, uri);
                        if (name.isEmpty()) name = uri.getLastPathSegment() == null ? "file" : clean(uri.getLastPathSegment());
                        give(context, id, "", name, resolver.getType(uri), uri);
                    }
                }
            } catch (RuntimeException e) {
                Log.w("Daedalus", "the pick could not be read", e);
                tell(context, "Couldn't read what was picked.");
            } finally {
                Bridge.send("files", id, null);
            }
        }).start();
    }

    private static List<Uri> uris(Intent data) {
        List<Uri> out = new ArrayList<>();
        if (data == null) return out;
        ClipData many = data.getClipData();
        if (many != null) {
            for (int i = 0; i < many.getItemCount(); i++) if (many.getItemAt(i).getUri() != null) out.add(many.getItemAt(i).getUri());
        } else if (data.getData() != null) {
            out.add(data.getData());
        }
        return out;
    }

    /** Every file under a folder of the tree. `way` leads to it from the picked one, and ends with a slash. */
    private static void walk(Context context, String id, Uri tree, String folder, String way) {
        String[] wanted = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE};
        try (Cursor inside = context.getContentResolver().query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, folder), wanted, null, null, null)) {
            while (inside != null && inside.moveToNext()) {
                String document = inside.getString(0), name = inside.getString(1), mime = inside.getString(2);
                if (Document.MIME_TYPE_DIR.equals(mime)) walk(context, id, tree, document, way + name + "/");
                else give(context, id, way + name, name, mime, DocumentsContract.buildDocumentUriUsingTree(tree, document));
            }
        }
    }

    private static void give(Context context, String id, String way, String name, String mime, Uri from) {
        byte[] bytes = read(context.getContentResolver(), from);
        if (bytes == null) tell(context, "Couldn't read " + name);
        else Bridge.send("files", String.join(SEP, id, way, name, mime == null ? ANY : mime), bytes);
    }

    private static byte[] read(ContentResolver resolver, Uri from) {
        try (InputStream in = resolver.openInputStream(from)) {
            if (in == null) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] piece = new byte[64 * 1024];
            for (int n; (n = in.read(piece)) != -1; ) out.write(piece, 0, n);
            return out.toByteArray();
        } catch (IOException | RuntimeException | OutOfMemoryError e) {
            Log.w("Daedalus", "a file could not be read", e);
            return null;
        }
    }

    private static String nameOf(ContentResolver resolver, Uri of) {
        try (Cursor found = resolver.query(of, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (found != null && found.moveToFirst() && found.getString(0) != null) return found.getString(0);
        } catch (RuntimeException e) {
            Log.w("Daedalus", "a file has no name", e);
        }
        return "";
    }

    // Pasting.

    /** The files on the clipboard. Null when it holds none, else they follow as `pasted`. */
    static String paste(Activity activity, String text, byte[] bytes) {
        ClipData clip = activity.getSystemService(ClipboardManager.class).getPrimaryClip();
        if (clip == null) return null;
        ContentResolver resolver = activity.getContentResolver();
        List<Uri> found = new ArrayList<>();
        for (int i = 0; i < clip.getItemCount(); i++) {
            ClipData.Item item = clip.getItemAt(i);
            Uri uri = item.getUri();
            if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) continue;
            // Words may bring an address along, and they are what was meant. A copied picture's words are not.
            String type = resolver.getType(uri);
            if (item.getText() == null || (type != null && type.startsWith("image/"))) found.add(uri);
        }
        if (found.isEmpty()) return null;
        new Thread(() -> {
            for (Uri uri : found) pasted(resolver, uri);
        }).start();
        return "1";
    }

    /** A picture the keyboard hands over (`Ime.java`, `commitContent`). */
    static boolean insert(Context context, InputContentInfo content, int flags) {
        if ((flags & InputConnection.INPUT_CONTENT_GRANT_READ_URI_PERMISSION) != 0) {
            try {
                content.requestPermission();
            } catch (Exception e) {
                Log.w("Daedalus", "the keyboard's picture may not be read", e);
                return false;
            }
        }
        ContentResolver resolver = context.getApplicationContext().getContentResolver();
        new Thread(() -> {
            pasted(resolver, content.getContentUri());
            content.releasePermission();
        }).start();
        return true;
    }

    private static void pasted(ContentResolver resolver, Uri from) {
        String name = nameOf(resolver, from);
        // One without an ending is named by the app, after its type.
        if (name.indexOf('.') < 0) name = "";
        String type = resolver.getType(from);
        if (type == null) type = ANY;
        byte[] bytes = read(resolver, from);
        Bridge.send("pasted", name + SEP + type + (bytes == null ? SEP + "unread" : ""), bytes);
    }

    // Saving and opening.

    /** Put among the downloads. Null when the phone would not. */
    static String download(Activity activity, String name, byte[] bytes) {
        if (Build.VERSION.SDK_INT < 29 && activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            activity.runOnUiThread(() -> {
                heldName = name;
                held = bytes;
                activity.requestPermissions(new String[] {Manifest.permission.WRITE_EXTERNAL_STORAGE}, ASK_STORAGE);
            });
            return "1";
        }
        return keep(activity, name, bytes) ? "1" : null;
    }

    private static boolean keep(Activity activity, String name, byte[] bytes) {
        String file = clean(name);
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                ContentResolver resolver = activity.getContentResolver();
                ContentValues row = new ContentValues();
                row.put(MediaStore.MediaColumns.DISPLAY_NAME, file);
                // By its ending, or Android adds one of its own.
                row.put(MediaStore.MediaColumns.MIME_TYPE, typeOf(file, ANY));
                row.put(MediaStore.MediaColumns.IS_PENDING, 1);
                Uri at = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, row);
                if (at == null) return false;
                try (OutputStream out = resolver.openOutputStream(at)) {
                    out.write(bytes);
                } catch (IOException | RuntimeException e) {
                    resolver.delete(at, null, null);
                    throw e;
                }
                row.clear();
                row.put(MediaStore.MediaColumns.IS_PENDING, 0);
                resolver.update(at, row, null, null);
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                dir.mkdirs();
                File at = new File(dir, file);
                int dot = file.lastIndexOf('.') > 0 ? file.lastIndexOf('.') : file.length();
                for (int n = 1; at.exists(); n++) at = new File(dir, file.substring(0, dot) + " (" + n + ")" + file.substring(dot));
                write(at, bytes);
                MediaScannerConnection.scanFile(activity, new String[] {at.getPath()}, null, null);
            }
        } catch (IOException | RuntimeException e) {
            Log.w("Daedalus", "not saved", e);
            return false;
        }
        tell(activity, "Saved " + file + " to Downloads");
        return true;
    }

    /** `said` is the name and the type, which may be empty. Null when no app of the phone's takes it. */
    static String open(Activity activity, String said, byte[] bytes) {
        int split = said.lastIndexOf(SEP);
        String name = clean(said.substring(0, split)), type = said.substring(split + 1);
        if (type.isEmpty() || type.equals(ANY)) type = typeOf(name, "*/*");
        File dir = new File(activity.getCacheDir(), "shared");
        dir.mkdirs();
        File copy = new File(dir, name);
        try {
            write(copy, bytes);
        } catch (IOException e) {
            Log.w("Daedalus", "nothing to hand over", e);
            return null;
        }
        Uri uri = shared(activity, copy);
        // Few apps say they open Markdown and the like, and any reader of plain text does.
        boolean words = type.startsWith("text/") || type.equals("application/json");
        for (String as : words ? new String[] {type, "text/plain"} : new String[] {type}) {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, as).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                return "1";
            } catch (ActivityNotFoundException | SecurityException e) {
                Log.w("Daedalus", "nothing opens " + as, e);
            }
        }
        return null;
    }

    private static Uri shared(Context context, File file) {
        return FileProvider.getUriForFile(context, context.getPackageName() + ".files", file);
    }

    private static void write(File file, byte[] bytes) throws IOException {
        try (OutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
    }

    /** A name that stays in the folder it is put in. */
    private static String clean(String name) {
        String file = name.replaceAll("[/\\\\\\x00]", "_");
        return file.isEmpty() || file.equals(".") || file.equals("..") ? "file" : file;
    }

    private static String typeOf(String name, String otherwise) {
        String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT));
        return type == null ? otherwise : type;
    }

    private static void tell(Context context, String words) {
        Context app = context.getApplicationContext();
        new Handler(app.getMainLooper()).post(() -> Toast.makeText(app, words, Toast.LENGTH_LONG).show());
    }
}
