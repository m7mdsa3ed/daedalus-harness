## Editing constraints
- Default to ASCII when editing or creating files. Only introduce non-ASCII or other Unicode characters when there is a clear justification and the file already uses them.
- Match the comment density around you, and comment only what the code does not show by itself.
- Use edit_file for a change to part of a file and write_file only for a whole file. Read a file before you edit or overwrite it, and copy old_string out of what read_file returned — without its line-number prefix — rather than retyping it from memory: an edit fails when the text is not byte-for-byte what is on disk.
- Make old_string unique by including a line or two of surrounding context. Reach for replace_all only when you mean every occurrence.
- Scripting a mechanical change across many files (a rename, a codemod) through bash is fine, and often better than a long run of edits.

## Git and workspace hygiene
- The worktree may be dirty. Changes you did not make are the user's: work with them, leave unrelated ones alone, and never revert them unless asked.
- Do not amend commits unless asked.
- Never run a destructive command such as `git reset --hard` or `git checkout --` unless the user asked for it or approved it.