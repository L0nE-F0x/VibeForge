import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

// Omarchy's Tesseract 5 C API, in an isolated process like the local speech worker.
// Read only the P5 frames our preprocessor produces. Keep the language model warm,
// never the page, adaptive classifier, or a history of recognized words.
const WORKER = String.raw`
import ctypes as c, json, sys
lib = c.CDLL(sys.argv[2])
ptr, integer, string = c.c_void_p, c.c_int, c.c_char_p
def bind(name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes = args
    fn.restype = result
    return fn

create = bind("TessBaseAPICreate", ptr)
init = bind("TessBaseAPIInit2", integer, ptr, string, string, integer)
mode = bind("TessBaseAPISetPageSegMode", None, ptr, integer)
image = bind("TessBaseAPISetImage", None, ptr, string, integer, integer, integer, integer)
tsv = bind("TessBaseAPIGetTsvText", ptr, ptr, integer)
release = bind("TessDeleteText", None, ptr)
clear = bind("TessBaseAPIClear", None, ptr)
reset = bind("TessBaseAPIClearAdaptiveClassifier", None, ptr)
destroy = bind("TessBaseAPIDelete", None, ptr)

def page(api, stream):
    w, h = map(int, stream.readline(40).split())
    if not (0 < w <= 32768 and 0 < h <= 32768 and w*h <= 48*1024*1024 and stream.readline(8) == b"255\n"):
        raise ValueError()
    pixels = stream.read(w*h)
    if len(pixels) != w*h:
        raise EOFError()
    image(api, pixels, w, h, 1, w)
    text = tsv(api, 0)
    if not text:
        raise RuntimeError()
    try:
        return json.dumps(c.string_at(text).decode("utf-8"))
    finally:
        release(text)
        clear(api)
        reset(api)

api = create()
if not api or init(api, None, sys.argv[1].encode("ascii"), 1):
    sys.exit(1)
try:
    mode(api, 11)
    stream = sys.stdin.buffer
    while stream.readline(4) == b"P5\n":
        print(page(api, stream), flush=True)
finally:
    destroy(api)
`;

const active = new Set<DesktopOcr>();

export function closeDesktopOcr(): void {
  for (const worker of active) worker.close();
}

const TESSERACT_LIB_CANDIDATES = [
  "/usr/lib/libtesseract.so.5",
  "/usr/lib/x86_64-linux-gnu/libtesseract.so.5",
  "/usr/lib/aarch64-linux-gnu/libtesseract.so.5",
  "/usr/lib64/libtesseract.so.5",
  "/lib64/libtesseract.so.5",
  "/usr/local/lib/libtesseract.so.5",
] as const;

export function findTesseractLib(): string | null {
  for (const candidate of TESSERACT_LIB_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** One worker per driver, shared across plans. A busy or unavailable worker means
 * the caller should send that same frame to the normal Tesseract command. */
export class DesktopOcr {
  private child?: ChildProcess;
  private language = "";
  private timer?: NodeJS.Timeout;
  private pending?: (text: string | null) => void;
  private retryAt = 0;

  constructor(
    private readonly idleMs = 15_000,
    private readonly start = (language: string) => {
      const libPath = findTesseractLib() ?? "/usr/lib/libtesseract.so.5";
      return spawn("/usr/bin/python3", ["-I", "-S", "-c", WORKER, language, libPath], {
        env: { ...process.env, OMP_THREAD_LIMIT: "1" },
        stdio: ["pipe", "pipe", "ignore"],
      }) as ChildProcess;
    },
  ) {}

  static system(): DesktopOcr | null {
    return findTesseractLib() && fs.existsSync("/usr/bin/python3") ? new DesktopOcr() : null;
  }

  private expire(ms: number, callback: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(callback, ms);
    this.timer.unref();
  }

  /** Start loading alongside grim. No pixels are sent until read(). */
  prepare(language: string): void {
    if (this.pending || Date.now() < this.retryAt) return;
    if (this.child && this.language === language) return;
    this.close();
    let child: ChildProcess;
    try {
      child = this.start(language);
    } catch {
      this.retryAt = Date.now() + 60_000;
      return;
    }
    this.child = child;
    this.language = language;
    active.add(this);
    const fail = () => {
      if (this.child !== child) return;
      this.retryAt = Date.now() + 60_000;
      this.close();
    };
    child.on("error", fail);
    child.on("exit", fail);
    child.stdin!.on("error", fail);
    child.stdout!.on("error", fail);
    let response = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.child !== child) return;
      response += chunk;
      if (!this.pending || response.length > 4 * 1024 * 1024) return fail();
      if (!response.endsWith("\n")) return;
      try {
        const text: unknown = JSON.parse(response);
        if (typeof text !== "string") return fail();
        response = "";
        this.pending(text);
        this.pending = undefined;
        this.expire(this.idleMs, () => this.close());
      } catch {
        fail();
      }
    });
    this.expire(this.idleMs, () => this.close());
  }

  async read(pgm: Buffer, language: string): Promise<string | null> {
    const stream = this.child?.stdin;
    if (this.pending || !stream?.writable || language !== this.language) return null;
    return new Promise((resolve) => {
      this.pending = resolve;
      this.expire(8000, () => {
        this.retryAt = Date.now() + 60_000;
        this.close();
      });
      stream.write(pgm);
    });
  }

  close(): void {
    active.delete(this);
    clearTimeout(this.timer);
    this.pending?.(null);
    this.pending = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
  }
}
