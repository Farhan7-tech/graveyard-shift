import { describe, expect, it } from "vitest";
import {
  normalizeTarPath,
  OUTPUT_TAR_LIMITS,
  readTar,
  SOURCE_TAR_LIMITS,
  TarError,
  writeTar,
  type TarErrorCode,
  type TarInputEntry,
  type TarLimits,
} from "../../src/verify/docker.js";

function file(path: string, text: string, mode = 0o644): TarInputEntry {
  return { path, type: "file", mode, data: Buffer.from(text, "utf8") };
}

function directory(path: string): TarInputEntry {
  return { path, type: "directory", mode: 0o755, data: Buffer.alloc(0) };
}

interface RawHeader {
  name: string;
  type?: string;
  size?: number;
  magic?: string;
  prefix?: string;
  badChecksum?: boolean;
}

/** A hand-made header, so hostile archives can be built that the writer would refuse to produce. */
function rawHeader(h: RawHeader): Buffer {
  const block = Buffer.alloc(512);
  block.write(h.name, 0, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${(h.size ?? 0).toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(h.type ?? "0", 156);
  block.write(h.magic ?? "ustar\0", 257);
  block.write("00", 263);
  block.write(h.prefix ?? "", 345);
  let sum = 0;
  for (const byte of block) {
    sum += byte;
  }
  const stored = h.badChecksum === true ? sum + 1 : sum;
  block.write(`${stored.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function pad(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

const END = Buffer.alloc(1024);

function rawArchive(...parts: Buffer[]): Buffer {
  return Buffer.concat([...parts, END]);
}

function codeOf(action: () => unknown): TarErrorCode {
  try {
    action();
  } catch (error) {
    if (error instanceof TarError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("expected a TarError");
}

describe("tar round trip", () => {
  it("writes and reads files, directories, modes and empty files", () => {
    const tar = writeTar([
      directory("src"),
      file("src/A.java", "class A {}\n"),
      file("run.sh", "#!/bin/sh\n", 0o755),
      file("empty.txt", ""),
      file(".mvn/jvm.config", "-Xmx1g\n"),
    ]);
    expect(tar.length % 512).toBe(0);
    const entries = readTar(tar, SOURCE_TAR_LIMITS);
    expect(entries.map((e) => [e.path, e.type])).toEqual([
      ["src", "directory"],
      ["src/A.java", "file"],
      ["run.sh", "file"],
      ["empty.txt", "file"],
      [".mvn/jvm.config", "file"],
    ]);
    expect(entries[1]?.data.toString("utf8")).toBe("class A {}\n");
    expect(entries[2]?.mode).toBe(0o755);
    expect(entries[3]?.data.length).toBe(0);
  });

  it("is deterministic", () => {
    const entries = [file("a/b.txt", "x"), file("c.txt", "y")];
    expect(writeTar(entries).equals(writeTar(entries))).toBe(true);
  });

  it("splits a long path into the ustar prefix and name", () => {
    const path = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}.txt`;
    expect(path.length).toBeGreaterThan(100);
    const [entry] = readTar(writeTar([file(path, "long")]), SOURCE_TAR_LIMITS);
    expect(entry?.path).toBe(path);
  });

  it("refuses to write a path that cannot fit a header", () => {
    expect(codeOf(() => writeTar([file(`${"d".repeat(120)}/${"e".repeat(120)}`, "x")]))).toBe("unsafe-path");
  });

  it("accepts a leading ./ and skips the archive root", () => {
    const archive = rawArchive(rawHeader({ name: "./", type: "5" }), rawHeader({ name: "./a.txt", size: 1 }), pad(Buffer.from("x")));
    expect(readTar(archive).map((e) => e.path)).toEqual(["a.txt"]);
  });
});

describe("hostile archives", () => {
  it.each([
    ["an absolute path", "/etc/passwd"],
    ["a parent segment", "a/../../b"],
    ["a leading parent segment", "../b"],
    ["a backslash", "a\\b"],
    ["a drive letter", "C:evil"],
    ["an empty segment", "a//b"],
    ["a dot segment", "a/./b"],
  ])("refuses %s", (_label, name) => {
    const archive = rawArchive(rawHeader({ name, size: 1 }), pad(Buffer.from("x")));
    expect(codeOf(() => readTar(archive, SOURCE_TAR_LIMITS))).toBe("unsafe-path");
  });

  it.each([
    ["a symbolic link", "2"],
    ["a hard link", "1"],
    ["a character device", "3"],
    ["a block device", "4"],
    ["a fifo", "6"],
    ["a pax extension header", "x"],
    ["a pax global header", "g"],
    ["a GNU long name", "L"],
  ])("refuses %s", (_label, type) => {
    const archive = rawArchive(rawHeader({ name: "link", type }));
    expect(codeOf(() => readTar(archive))).toBe("unsupported-entry");
  });

  it("refuses a bad checksum, a missing ustar marker and a directory with a size", () => {
    expect(codeOf(() => readTar(rawArchive(rawHeader({ name: "a", badChecksum: true }))))).toBe("malformed");
    expect(codeOf(() => readTar(rawArchive(rawHeader({ name: "a", magic: "\0\0\0\0\0\0" }))))).toBe("malformed");
    expect(codeOf(() => readTar(rawArchive(rawHeader({ name: "d/", type: "5", size: 5 }))))).toBe("malformed");
  });

  it("detects a truncated stream at every kind of cut", () => {
    const whole = writeTar([file("a.txt", "x".repeat(2000))]);
    for (const length of [0, 100, 512, 1000, 2600, whole.length - 1024, whole.length - 600, whole.length - 1]) {
      expect(codeOf(() => readTar(whole.subarray(0, length)))).toBe("truncated");
    }
  });

  it("requires the end marker", () => {
    const withoutEnd = Buffer.concat([rawHeader({ name: "a.txt", size: 1 }), pad(Buffer.from("x"))]);
    expect(codeOf(() => readTar(withoutEnd))).toBe("truncated");
  });

  it("refuses data after the end marker", () => {
    const archive = Buffer.concat([writeTar([file("a.txt", "x")]), rawHeader({ name: "b.txt" })]);
    expect(codeOf(() => readTar(archive))).toBe("malformed");
  });

  it("refuses duplicate paths, also by case, and a path below a file", () => {
    const one = [rawHeader({ name: "a.txt", size: 1 }), pad(Buffer.from("x"))];
    expect(codeOf(() => readTar(rawArchive(...one, ...one)))).toBe("duplicate");
    const upper = [rawHeader({ name: "A.txt", size: 1 }), pad(Buffer.from("y"))];
    expect(codeOf(() => readTar(rawArchive(...one, ...upper)))).toBe("duplicate");
    const below = [rawHeader({ name: "a.txt/b", size: 1 }), pad(Buffer.from("z"))];
    expect(codeOf(() => readTar(rawArchive(...one, ...below)))).toBe("duplicate");
  });

  it("enforces the entry, file and total size limits before reading data", () => {
    const limits: TarLimits = { maxEntries: 2, maxFileBytes: 10, maxTotalBytes: 15, strictNames: true };
    const small = (name: string): Buffer[] => [rawHeader({ name, size: 8 }), pad(Buffer.from("12345678"))];
    expect(codeOf(() => readTar(rawArchive(...small("a"), ...small("b"), ...small("c")), limits))).toBe("limit-exceeded");
    expect(codeOf(() => readTar(rawArchive(...small("a"), ...small("b")), limits))).toBe("limit-exceeded");
    expect(codeOf(() => readTar(rawArchive(rawHeader({ name: "big", size: 11 })), limits))).toBe("limit-exceeded");
    // A header that claims a huge size is refused without waiting for the data.
    expect(codeOf(() => readTar(rawArchive(rawHeader({ name: "huge", size: 0o7777777777 })), OUTPUT_TAR_LIMITS))).toBe(
      "limit-exceeded",
    );
  });

  it("applies strict names to output archives only", () => {
    const dot = rawArchive(rawHeader({ name: ".hidden", size: 1 }), pad(Buffer.from("x")));
    expect(codeOf(() => readTar(dot, OUTPUT_TAR_LIMITS))).toBe("unsafe-path");
    expect(readTar(dot, SOURCE_TAR_LIMITS)).toHaveLength(1);
    const space = rawArchive(rawHeader({ name: "a b.txt", size: 1 }), pad(Buffer.from("x")));
    expect(codeOf(() => readTar(space, OUTPUT_TAR_LIMITS))).toBe("unsafe-path");
  });

  it("refuses a name with a control character or invalid UTF-8", () => {
    const control = rawArchive(rawHeader({ name: "a\u0001b", size: 0 }));
    expect(codeOf(() => readTar(control))).toBe("unsafe-path");
    const bad = rawHeader({ name: "abc", size: 0 });
    bad.writeUInt8(0xff, 1);
    bad.write("        ", 148);
    let sum = 0;
    for (const byte of bad) {
      sum += byte;
    }
    bad.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    expect(codeOf(() => readTar(rawArchive(bad), SOURCE_TAR_LIMITS))).toBe("unsafe-path");
  });
});

describe("normalizeTarPath", () => {
  it("returns plain relative paths unchanged and refuses names that end with a slash for files", () => {
    expect(normalizeTarPath("a/b.txt", false, true)).toBe("a/b.txt");
    expect(normalizeTarPath("a/", true, true)).toBe("a");
    expect(() => normalizeTarPath("a/", false, true)).toThrow(TarError);
    expect(normalizeTarPath("./", true, true)).toBeNull();
  });

  it("refuses over-long and over-deep paths", () => {
    expect(() => normalizeTarPath("a".repeat(401), false, false)).toThrow(TarError);
    expect(() => normalizeTarPath(Array.from({ length: 30 }, () => "d").join("/"), false, false)).toThrow(TarError);
  });
});
