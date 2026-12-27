package com.daedalus.rust;

import android.app.Activity;
import android.content.Context;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.Selection;
import android.text.TextWatcher;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputConnectionWrapper;
import android.view.inputmethod.InputContentInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;

/**
 * An unseen text field that the soft keyboard writes into, so that composing, autocorrect and deleting by code points
 * work. What it holds is passed on to the field GPUI draws. From `gpui-mobile`'s `GpuiInputActivity`.
 */
@SuppressWarnings("AppCompatCustomView")
final class Ime extends EditText {

    private static final int[] CAPITALS = {0, InputType.TYPE_TEXT_FLAG_CAP_WORDS, InputType.TYPE_TEXT_FLAG_CAP_SENTENCES, InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS};
    private static final int[] ACTIONS = {0, 0, EditorInfo.IME_ACTION_DONE, EditorInfo.IME_ACTION_GO, EditorInfo.IME_ACTION_NEXT, EditorInfo.IME_ACTION_PREVIOUS, EditorInfo.IME_ACTION_SEARCH, EditorInfo.IME_ACTION_SEND};

    private long session;
    private int kind;
    /** The field's `TextInputConfiguration`, packed by `traits` in `gpui-mobile`'s `window.rs`. */
    private int traits;
    private int depth;
    private boolean marked;

    Ime(Activity activity) {
        super(activity);
        addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            public void afterTextChanged(Editable text) {
                // Hardware keyboards edit the widget directly, outside its InputConnection. IME mutations are
                // batched by depth below.
                if (depth == 0) {
                    depth++;
                    endEdit();
                }
            }
        });
        setAlpha(0f);
        setPadding(0, 0, 0, 0);
        activity.addContentView(this, new ViewGroup.LayoutParams(1, 1));
    }

    private InputMethodManager keyboard() {
        return (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
    }

    private void shape() {
        int type = InputType.TYPE_CLASS_TEXT;
        switch (kind) {
            case 1:
                type = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS;
                break;
            case 2:
                type = InputType.TYPE_CLASS_PHONE;
                break;
            case 3:
                type = InputType.TYPE_CLASS_NUMBER;
                break;
            case 4:
                type = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI;
                break;
            case 5:
                type = InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL;
                break;
            default:
                break;
        }
        int action = traits >> 4 & 15;
        if ((type & InputType.TYPE_MASK_CLASS) == InputType.TYPE_CLASS_TEXT) {
            // A field that is sent or searched from has a key that says so; in any other the key breaks the line.
            if (kind == 0 && action < 2) type |= InputType.TYPE_TEXT_FLAG_MULTI_LINE;
            if ((traits & 1) != 0) type |= InputType.TYPE_TEXT_FLAG_AUTO_CORRECT;
            if ((traits & 2) == 0) type |= InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
            type |= CAPITALS[traits >> 2 & 3];
        }
        setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI | ACTIONS[action]);
        setInputType(type);
    }

    /** The field now focused asks for something else. */
    void configure(int asked) {
        if (traits == asked) return;
        traits = asked;
        if (!hasFocus()) return;
        depth++;
        shape();
        depth--;
        keyboard().restartInput(this);
    }

    void raise() {
        requestFocus();
        post(() -> keyboard().showSoftInput(this, 0));
    }

    void show(int next, int asked, long session) {
        reset(session);
        kind = next;
        traits = asked;
        shape();
        requestFocus();
        // One added and focused in this same pass has not been laid out, and the keyboard does not take it as the
        // served view yet. So both are asked on its next turn, unless a hide came in first. Some keyboards ignore
        // SHOW_IMPLICIT, and the reader tapped a text field, so it is asked for outright.
        post(() -> {
            if (!hasFocus()) return;
            keyboard().restartInput(this);
            keyboard().showSoftInput(this, 0);
        });
    }

    void hide(long next) {
        reset(next);
        keyboard().hideSoftInputFromWindow(getWindowToken(), 0);
        clearFocus();
    }

    void restart(long next) {
        reset(next);
        keyboard().restartInput(this);
    }

    private void reset(long next) {
        depth++;
        getText().clear();
        marked = false;
        session = next;
        depth = 0;
    }

    private void say(int kind, String text, int start, int end) {
        MainActivity.nativeIme(session, kind, text, start, end);
    }

    private void endEdit() {
        if (--depth != 0) return;
        Editable text = getText();
        boolean composing = BaseInputConnection.getComposingSpanStart(text) >= 0;
        if (composing || marked || text.length() > 0) {
            say(composing ? 0 : 1, text.toString(), Math.max(0, Selection.getSelectionStart(text)), Math.max(0, Selection.getSelectionEnd(text)));
            marked = composing;
            if (!composing) {
                depth++;
                text.clear();
                depth--;
            }
        }
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent event) {
        if (code == KeyEvent.KEYCODE_DEL && getText().length() == 0 && !marked) {
            say(3, "", 1, 0);
            return true;
        }
        return super.onKeyDown(code, event);
    }

    @Override
    public boolean onKeyPreIme(int code, KeyEvent event) {
        if (code == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) say(4, "", 0, 0);
        return super.onKeyPreIme(code, event);
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo info) {
        InputConnection connection = super.onCreateInputConnection(info);
        if (connection == null) return null;
        // What a keyboard has of pictures of its own: GIFs, stickers, a screenshot from its clipboard.
        info.contentMimeTypes = new String[] {"image/*"};
        final long mine = session;
        return new InputConnectionWrapper(connection, false) {
            @Override
            public boolean beginBatchEdit() {
                if (mine != session) return false;
                depth++;
                return super.beginBatchEdit();
            }

            @Override
            public boolean endBatchEdit() {
                if (mine != session) return false;
                boolean result = super.endBatchEdit();
                if (depth > 0) endEdit();
                return result;
            }

            @Override
            public boolean setComposingText(CharSequence text, int cursor) {
                if (mine != session) return false;
                depth++;
                try {
                    return super.setComposingText(text, cursor);
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean setComposingRegion(int start, int end) {
                if (mine != session) return false;
                depth++;
                try {
                    return super.setComposingRegion(start, end);
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean finishComposingText() {
                if (mine != session) return false;
                depth++;
                try {
                    return super.finishComposingText();
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean commitText(CharSequence text, int cursor) {
                if (mine != session) return false;
                depth++;
                try {
                    return super.commitText(text, cursor);
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean setSelection(int start, int end) {
                if (mine != session) return false;
                depth++;
                try {
                    return super.setSelection(start, end);
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean deleteSurroundingText(int before, int after) {
                if (mine != session) return false;
                if (getText().length() == 0 && !marked) {
                    say(2, "", before, after);
                    return true;
                }
                depth++;
                try {
                    return super.deleteSurroundingText(before, after);
                } finally {
                    endEdit();
                }
            }

            @Override
            public boolean deleteSurroundingTextInCodePoints(int before, int after) {
                if (mine != session) return false;
                if (getText().length() == 0 && !marked) {
                    say(3, "", before, after);
                    return true;
                }
                depth++;
                try {
                    return super.deleteSurroundingTextInCodePoints(before, after);
                } finally {
                    endEdit();
                }
            }

            /** Said as it is: the app hears a lone line break as the Enter key. */
            private boolean enter() {
                finishComposingText();
                say(1, "\n", 1, 1);
                return true;
            }

            @Override
            public boolean sendKeyEvent(KeyEvent event) {
                if (mine != session) return false;
                if (event.getKeyCode() == KeyEvent.KEYCODE_DEL) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN) deleteSurroundingText(1, 0);
                    return true;
                }
                if (event.getKeyCode() == KeyEvent.KEYCODE_ENTER) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN) enter();
                    return true;
                }
                return super.sendKeyEvent(event);
            }

            @Override
            public boolean commitContent(InputContentInfo content, int flags, Bundle options) {
                return mine == session && Files.insert(getContext(), content, flags);
            }

            @Override
            public boolean performEditorAction(int action) {
                return mine == session && enter();
            }
        };
    }
}
