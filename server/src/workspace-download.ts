/* ── Files a person takes away ──
 *
 * The viewer's routes answer what a panel can draw, so they stop at a couple of
 * megabytes. A download is the file itself: streamed as it is on disk, whatever
 * it is. A folder is a zip of what the explorer shows of it, and a revision is
 * the bytes git has for it.
 *
 * Bounded all the same: the client holds a whole answer before it can save it,
 * and a zip is put together here in memory.
 */
import { createReadStream, type Dirent } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";

import { bytesAt } from "./git.js";
import {
  DEFAULT_IGNORES,
  WorkspaceError,
  projectRoot,
  resolveInProject,
  resolveOutside,
} from "./workspace-fs.js";

const deflate = promisify(deflateRaw);

/** Bytes of one download, before a zip makes them fewer. */
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
/** Files in one zip. The format itself counts to 65535. */
const MAX_ZIP_FILES = 10_000;

export interface Download {
  name: string;
  body: ReadableStream | Buffer;
  size: number;
}

const tooLarge = () =>
  new WorkspaceError(`that is more than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB, which is too large to download`, 413);

/** Everything under a folder, by its path in it. Links are left out: one may
    lead outside the project, or back up. */
async function gather(dir: string): Promise<{ path: string; absolute: string; at: Date }[]> {
  const found: { path: string; absolute: string; at: Date }[] = [];
  let total = 0;
  const queue = [""];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const entries: Dirent[] = await readdir(join(dir, next), { withFileTypes: true });
    for (const entry of entries) {
      if (DEFAULT_IGNORES.includes(entry.name)) continue;
      const path = next === "" ? entry.name : `${next}/${entry.name}`;
      if (entry.isDirectory()) queue.push(path);
      if (!entry.isFile()) continue;
      const absolute = join(dir, path);
      const info = await stat(absolute);
      total += info.size;
      if (total > MAX_DOWNLOAD_BYTES || found.length >= MAX_ZIP_FILES) throw tooLarge();
      found.push({ path, absolute, at: info.mtime });
    }
  }
  return found;
}

/** A date as a zip has it: two 16-bit words, counted from 1980, in twos of seconds. */
function dosTime(at: Date): [number, number] {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
  const date = (Math.max(at.getFullYear() - 1980, 0) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  return [time, date];
}

async function zip(dir: string, top: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  const files = await gather(dir);
  for (const file of files) {
    const raw = await readFile(file.absolute);
    const packed = await deflate(raw);
    const name = Buffer.from(`${top}/${file.path}`, "utf8");
    const [time, date] = dosTime(file.at);
    // What a file's own header and its line in the index both say.
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0); // version needed
    facts.writeUInt16LE(0x0800, 2); // names are UTF-8
    facts.writeUInt16LE(8, 4); // deflate
    facts.writeUInt16LE(time, 6);
    facts.writeUInt16LE(date, 8);
    facts.writeUInt32LE(crc32(raw), 10);
    facts.writeUInt32LE(packed.length, 14);
    facts.writeUInt32LE(raw.length, 18);
    facts.writeUInt16LE(name.length, 22);
    parts.push(Buffer.from("PK\x03\x04", "latin1"), facts, name, packed);

    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    index.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), facts, rest, name);
    offset += 30 + name.length + packed.length;
  }
  const listed = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, listed, end]);
}

/** A file or a folder of the project, or a file as a commit had it. An absolute
    path is a file outside the project, on the terms `resolveOutside` gives. */
export async function download(projectId: string, path: string, rev?: string): Promise<Download> {
  if (rev) {
    const body = await bytesAt(projectId, path, rev);
    return { name: basename(path), body, size: body.length };
  }
  const outside = path.startsWith("/") || path.startsWith("~") || /^[a-zA-Z]:[\\/]/.test(path);
  const absolute = outside ? resolveOutside(path) : resolveInProject(await projectRoot(projectId), path);
  const info = await stat(absolute).catch(() => {
    throw new WorkspaceError("no such file or directory", 404);
  });
  const name = basename(absolute);
  if (info.isDirectory()) {
    if (outside) throw new WorkspaceError("only a folder of the project can be downloaded", 400);
    const body = await zip(absolute, name);
    return { name: `${name}.zip`, body, size: body.length };
  }
  if (!info.isFile()) throw new WorkspaceError("not a file", 400);
  if (info.size > MAX_DOWNLOAD_BYTES) throw tooLarge();
  return { name, body: Readable.toWeb(createReadStream(absolute)) as ReadableStream, size: info.size };
}
