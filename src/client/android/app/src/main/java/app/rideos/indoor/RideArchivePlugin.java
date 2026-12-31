package app.rideos.indoor;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** User-granted SAF directory only. File writes run in order off the UI thread. */
@CapacitorPlugin(name = "RideArchive")
public class RideArchivePlugin extends Plugin {
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Writer writer;
    private String current;
    private SharedPreferences prefs() { return getContext().getSharedPreferences("ride-archive", 0); }
    private ContentResolver resolver() { return getContext().getContentResolver(); }

    @PluginMethod public void status(PluginCall call) {
        String key = prefs().getString("key", null);
        if (key == null) {
            key = UUID.randomUUID().toString().substring(0, 8);
            prefs().edit().putString("key", key).apply();
        }
        JSObject result = new JSObject();
        result.put("enabled", prefs().contains("folder"));
        result.put("key", key);
        result.put("slot", prefs().getInt("slot", 0));
        call.resolve(result);
    }

    @PluginMethod public void choose(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "selected");
    }

    @ActivityCallback private void selected(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.reject("Folder selection cancelled.");
            return;
        }
        Uri tree = data.getData();
        io.execute(() -> {
            try {
                Uri root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
                try (Cursor c = resolver().query(root, new String[]{Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                    if (c == null || !c.moveToFirst() || !"RideOS".equalsIgnoreCase(c.getString(0))) {
                        call.reject("Create or select the RideOS folder in internal storage.");
                        return;
                    }
                }
                resolver().takePersistableUriPermission(tree, 3);
                String previous = prefs().getString("folder", null);
                prefs().edit().putString("folder", tree.toString()).apply();
                if (!tree.toString().equals(previous)) release(previous);
                status(call);
            } catch (Exception e) { call.reject("Cannot access RideOS. Select a writable folder."); }
        });
    }

    private void release(String uri) {
        if (uri != null) {
            try { resolver().releasePersistableUriPermission(Uri.parse(uri), 3); }
            catch (SecurityException ignored) { /* permission already revoked */ }
        }
    }

    @PluginMethod public void disconnect(PluginCall call) {
        io.execute(() -> {
            closeWriter();
            String previous = prefs().getString("folder", null);
            prefs().edit().remove("folder").apply();
            release(previous);
            call.resolve();
        });
    }

    private Uri child(Uri parent, String name, boolean directory) throws IOException {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(parent, DocumentsContract.getDocumentId(parent));
        String[] columns = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE};
        try (Cursor c = resolver().query(children, columns, null, null, null)) {
            if (c == null) throw new IOException();
            while (c.moveToNext()) {
                if (!name.equals(c.getString(1))) continue;
                if (directory != Document.MIME_TYPE_DIR.equals(c.getString(2))) throw new IOException();
                return DocumentsContract.buildDocumentUriUsingTree(parent, c.getString(0));
            }
        }
        Uri created = DocumentsContract.createDocument(resolver(), parent,
            directory ? Document.MIME_TYPE_DIR : "application/json", name);
        if (created == null) throw new IOException();
        return created;
    }

    private void closeWriter() {
        if (writer != null) try { writer.close(); } catch (IOException ignored) {}
        writer = null;
        current = null;
    }

    @PluginMethod public void write(PluginCall call) {
        io.execute(() -> {
            try {
                String path = call.getString("path", "");
                if (!path.matches("(Historical rides/[0-9]{4}/[a-zA-Z0-9_-]+/(ride|trainer)|Routes/[a-zA-Z0-9_-]+|Backups/[a-zA-Z0-9_-]+|trainer)\\.json"))
                    throw new IOException();
                if (call.getBoolean("first", false)) {
                    closeWriter();
                    Uri tree = Uri.parse(prefs().getString("folder", ""));
                    Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
                    String[] parts = path.split("/");
                    for (int i = 0; i < parts.length; i++) file = child(file, parts[i], i < parts.length - 1);
                    OutputStream out = resolver().openOutputStream(file, "wt");
                    if (out == null) throw new IOException();
                    writer = new OutputStreamWriter(out, StandardCharsets.UTF_8);
                    current = path;
                }
                if (writer == null || !path.equals(current)) throw new IOException();
                writer.write(call.getString("text", ""));
                if (call.getBoolean("last", false)) {
                    writer.close();
                    writer = null;
                    current = null;
                    String prefix = "Backups/RideOS-" + prefs().getString("key", "") + "-";
                    int slot = prefs().getInt("slot", 0);
                    if (path.equals(prefix + slot + ".json")) prefs().edit().putInt("slot", 1-slot).apply();
                }
                call.resolve();
            } catch (Exception e) {
                closeWriter();
                call.reject("Archive write failed. Check free space and RideOS folder permission.");
            }
        });
    }

    @Override protected void handleOnDestroy() {
        io.execute(this::closeWriter);
        io.shutdown();
    }
}
