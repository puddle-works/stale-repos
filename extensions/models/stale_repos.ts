/**
 * @puddleworks/stale-repos — Git repos not updated recently
 *
 * List the git repos checked out directly under a folder whose remote has had no commit in the last N days, judged by the commits on the remote, not by the checkout, from a scan of the remotes that runs daily and on demand.
 *
 * Output: How many repos are stale, then one line per stale repo, oldest first: folder name, date of its newest commit on the remote (any branch) and how many days ago that was, marked when it has no origin remote and was judged by its local branches; then the repos that could not be checked, each with the reason; and when the scan ran. A scan of the remotes runs daily on a schedule and can be run by hand; the answer reads the latest scan, so it takes well under the router's 10 s.
 *
 * Out of scope:
 * - Repositories nested deeper than one level under the folder
 * - GitHub repositories with no checkout here
 * - Pulling, fetching into, archiving, deleting or otherwise changing any repository or checkout
 * - Uncommitted or unpushed work in a checkout
 * - A separate recipe pack
 *
 * Methods:
 * - `scan` reads each remote's newest commit date and stores it as `scan`.
 *   Nothing it runs writes inside a checkout: branch tips come from
 *   `git ls-remote` in the checkout, and commit dates from a shallow fetch into
 *   a throwaway bare repo that is removed afterwards.
 * - `run` (the entry point) scans a folder and judges that scan for `days`. It
 *   stores no `scan`, so it never changes what the recipe answers about.
 * - `answer` (the recipe's method) judges the latest stored scan of ~/dev
 *   against now, without touching the network.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  days: z.number().int().min(1).max(9999).default(30).describe(
    "How many days without a commit on the remote counts as not updated: a whole number from 1 to 9999.",
  ),
  folder: z.string().default("~/dev").describe(
    "The folder whose direct subfolders are checked for git repos.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** What the scan found for one repo. */
export const ScannedRepoSchema = z.object({
  name: z.string(),
  newestCommitAt: z.string().nullable(),
  judgedBy: z.enum(["remote", "local", "none"]),
  reason: z.string().optional(),
});
/** One repo in a scan: judged by its remote, its local branches, or not at all. */
export type ScannedRepo = z.infer<typeof ScannedRepoSchema>;

/** A scan of one folder. */
export const ScanSchema = z.object({
  folder: z.string(),
  scannedAt: z.string(),
  repos: z.array(ScannedRepoSchema),
});
/** A scan of one folder, as stored in the `scan` resource. */
export type Scan = z.infer<typeof ScanSchema>;

/** One row of a judged scan. */
export type Row =
  | {
    kind: "stale";
    name: string;
    newestCommitDate: string;
    daysAgo: number;
    noRemote: boolean;
  }
  | { kind: "notChecked"; name: string; reason: string }
  | { kind: "note"; text: string }
  | {
    kind: "scan";
    scannedAt: string;
    folder: string;
    checked: number;
    days: number;
  };

/**
 * One run's result. `items` are the judged rows; `heading` and `footer` are
 * the answer they render to, and `scannedAt` is when the scan ran.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(z.unknown()),
  ranAt: z.iso.datetime(),
  heading: z.string().optional(),
  footer: z.string().optional(),
  scannedAt: z.string().optional(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** What `answer` writes for the recipe: a heading, the lines it lists and a footer. */
export const AnswerSchema = z.object({
  days: z.number().int(),
  scannedAt: z.string().nullable(),
  heading: z.string(),
  items: z.array(z.object({ text: z.string() })),
  footer: z.string(),
});
/** The data the recipe renders. */
export type Answer = z.infer<typeof AnswerSchema>;

const DAY = 86_400_000;
const OLD_SCAN_MS = 36 * 3_600_000;

/** `~` and a leading `~/` expanded from `home`. */
export function expandHome(
  path: string,
  home = Deno.env.get("HOME") ?? "",
): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}/${path.slice(2)}`;
  return path;
}

function tilde(path: string, home: string): string {
  const p = path.replace(/\/+$/, "");
  if (home && p === home) return "~";
  if (home && p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
  return p;
}

/** The days a recipe's `since` means: `recently` is 30, or a whole number from 1 to 9999. */
export function parseSince(since: string): number {
  if (/^recently$/i.test(since)) return 30;
  if (/^[1-9]\d{0,3}$/.test(since)) return Number(since);
  throw new Error(
    `since must be "recently" or a whole number from 1 to 9999, not ${
      JSON.stringify(since)
    }`,
  );
}

/** Options for a scan. Tests shorten the limits. */
export interface ScanOptions {
  /** How long one remote may take. */
  perRemoteMs: number;
  /** How long the whole scan may take; repos not done by then are not checked. */
  deadlineMs: number;
  /** How many repos are checked at once. */
  concurrency: number;
  /** Where the throwaway bare repos go. */
  tmpDir?: string;
}

const DEFAULTS: ScanOptions = {
  perRemoteMs: 12_000,
  deadlineMs: 50_000,
  concurrency: 16,
};

const BATCH_SSH = "-o BatchMode=yes -o ConnectTimeout=10";

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: `ssh ${BATCH_SSH}`,
};

interface GitOut {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Run git, reading only. git starts in its own process group, and on abort
 * the whole group is killed: a helper git starts (git-remote-https waiting on
 * a credential helper, ssh) would otherwise outlive it and hold the output
 * pipes open, so the call would never end.
 */
async function git(
  args: string[],
  signal: AbortSignal,
  env: Record<string, string> = GIT_ENV,
): Promise<GitOut> {
  const failed = (stderr: string): GitOut => ({
    ok: false,
    stdout: "",
    stderr,
  });
  if (signal.aborted) return failed("aborted");
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: runs git, only to read
    child = new Deno.Command("git", {
      args,
      env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      detached: true,
    }).spawn();
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
  const kill = () => {
    try {
      Deno.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch { /* already gone */ }
    }
  };
  let onAbort = () => {};
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => {
      kill();
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const done = child.output();
  done.catch(() => {});
  try {
    const out = await Promise.race([done, aborted]);
    if (!out || signal.aborted) return failed("aborted");
    const dec = new TextDecoder();
    return {
      ok: out.success,
      stdout: dec.decode(out.stdout).trim(),
      stderr: dec.decode(out.stderr).trim(),
    };
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * git options that read a github.com https remote with gh's existing login
 * (`gh auth git-credential`) instead of the configured credential helpers,
 * which on a Mac may wait on a keychain prompt no one sees. They reset the
 * helper list for github.com only, on this command line only; no git config
 * changes. Without gh, or for any other remote, git's own helpers are used.
 */
export function credentialArgs(url: string, gh: string | null): string[] {
  if (!gh || !/^https:\/\/github\.com\//i.test(url)) return [];
  const quoted = `'${gh.replace(/'/g, `'\\''`)}'`;
  return [
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    `credential.https://github.com.helper=!${quoted} auth git-credential`,
  ];
}

let ghPath: string | null | undefined;

/** Where gh is: on PATH, or where Homebrew puts it, which a scheduled run's PATH may lack. */
function findGh(): string | null {
  if (ghPath !== undefined) return ghPath;
  const dirs = [
    ...(Deno.env.get("PATH") ?? "").split(":"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  ghPath = null;
  // Only absolute dirs: git runs gh from inside the checkout, not from here.
  for (const dir of dirs.filter((d) => d.startsWith("/"))) {
    try {
      if (Deno.statSync(`${dir}/gh`).isFile) {
        ghPath = `${dir}/gh`;
        break;
      }
    } catch { /* not here */ }
  }
  return ghPath;
}

function firstLine(text: string): string {
  const line =
    text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ??
      "git failed";
  // A user name or token written into a URL (scheme://name@host) is removed.
  return line.replace(/^fatal:\s*/, "").replace(/:\/\/[^@\/\s]+@/g, "://")
    .slice(0, 200);
}

const NEWEST = [
  "for-each-ref",
  "--sort=-committerdate",
  "--count=1",
  "--format=%(committerdate:iso-strict)",
  "refs/heads",
];

/** A URL git reads as a local path, made absolute against the checkout. */
function resolveUrl(url: string, dir: string): string {
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ||
    /^[^/]+@[^/]+:/.test(url) ||
    /^[^/.][^/]*:/.test(url);
  if (isUrl || url.startsWith("/")) return url;
  return `${dir}/${url}`;
}

async function checkRepo(
  dir: string,
  name: string,
  signal: AbortSignal,
  tmpDir: string | undefined,
): Promise<ScannedRepo> {
  const none = (reason: string): ScannedRepo => ({
    name,
    newestCommitAt: null,
    judgedBy: "none",
    reason,
  });
  const origin = await git(["-C", dir, "remote", "get-url", "origin"], signal);
  if (signal.aborted) return none("");
  if (!origin.ok || !origin.stdout) {
    const local = await git(["-C", dir, ...NEWEST], signal);
    if (signal.aborted) return none("");
    if (!local.ok) return none(firstLine(local.stderr));
    if (!local.stdout) return none("no commits");
    return {
      name,
      newestCommitAt: new Date(local.stdout).toISOString(),
      judgedBy: "local",
    };
  }
  const creds = credentialArgs(origin.stdout, findGh());
  // The checkout's own ssh command (core.sshCommand) is kept, in batch mode.
  const own = await git(
    ["-C", dir, "config", "--get", "core.sshCommand"],
    signal,
  );
  const env = own.ok && own.stdout
    ? { ...GIT_ENV, GIT_SSH_COMMAND: `${own.stdout} ${BATCH_SSH}` }
    : GIT_ENV;
  const heads = await git(
    ["-C", dir, ...creds, "ls-remote", "--heads", "origin"],
    signal,
    env,
  );
  if (signal.aborted) return none("");
  if (!heads.ok) return none(firstLine(heads.stderr));
  if (!heads.stdout) return none("the remote has no branches");
  const bare = await Deno.makeTempDir({ dir: tmpDir, prefix: "stale-repos-" });
  try {
    const init = await git(["init", "-q", "--bare", bare], signal);
    if (!init.ok) return none(firstLine(init.stderr));
    const fetched = await git(
      [
        "-C",
        bare,
        ...creds,
        "fetch",
        "-q",
        "--depth=1",
        "--filter=tree:0",
        "--no-tags",
        resolveUrl(origin.stdout, dir),
        "+refs/heads/*:refs/heads/*",
      ],
      signal,
      env,
    );
    if (signal.aborted) return none("");
    if (!fetched.ok) return none(firstLine(fetched.stderr));
    const newest = await git(["-C", bare, ...NEWEST], signal);
    if (signal.aborted) return none("");
    if (!newest.ok || !newest.stdout) {
      return none("could not read the remote's commits");
    }
    return {
      name,
      newestCommitAt: new Date(newest.stdout).toISOString(),
      judgedBy: "remote",
    };
  } finally {
    await Deno.remove(bare, { recursive: true }).catch(() => {});
  }
}

async function repoFolders(folder: string): Promise<string[]> {
  try {
    await Deno.stat(folder);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    const shown = tilde(folder, Deno.env.get("HOME") ?? "");
    throw new Error(
      `Folder ${shown} doesn't exist: pass --input folder=<path> to scan another folder.`,
    );
  }
  const names: string[] = [];
  for await (const entry of Deno.readDir(folder)) {
    if (!entry.isDirectory) continue;
    try {
      // A .git file is a linked worktree; it belongs to its main checkout.
      if ((await Deno.stat(`${folder}/${entry.name}/.git`)).isDirectory) {
        names.push(entry.name);
      }
    } catch {
      // not a git repo
    }
  }
  return names.sort();
}

/** Scan the git repos directly under `folder`, reading only. */
export async function scanFolder(
  folder: string,
  options: Partial<ScanOptions> = {},
): Promise<Scan> {
  const opts = { ...DEFAULTS, ...options };
  const names = await repoFolders(folder);
  const results: ScannedRepo[] = new Array(names.length);
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), opts.deadlineMs);
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const i = next++;
      const name = names[i];
      if (deadline.signal.aborted) {
        results[i] = {
          name,
          newestCommitAt: null,
          judgedBy: "none",
          reason: "scan deadline",
        };
        continue;
      }
      const ctl = new AbortController();
      let why = "";
      const stop = (reason: string) => {
        if (!why) why = reason;
        ctl.abort();
      };
      const timer = setTimeout(() => stop("timed out"), opts.perRemoteMs);
      const onDeadline = () => stop("scan deadline");
      deadline.signal.addEventListener("abort", onDeadline);
      try {
        const r = await checkRepo(
          `${folder}/${name}`,
          name,
          ctl.signal,
          opts.tmpDir,
        );
        results[i] = why
          ? { name, newestCommitAt: null, judgedBy: "none", reason: why }
          : r;
      } finally {
        clearTimeout(timer);
        deadline.signal.removeEventListener("abort", onDeadline);
      }
    }
  };
  try {
    await Promise.all(
      Array.from({
        length: Math.max(1, Math.min(opts.concurrency, names.length)),
      }, worker),
    );
  } finally {
    clearTimeout(deadlineTimer);
  }
  return { folder, scannedAt: new Date().toISOString(), repos: results };
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/** Judge a scan for `days` as of `now`: stale repos oldest first, then what wasn't checked. */
export function judge(
  scan: Scan,
  days: number,
  now: Date,
  home = Deno.env.get("HOME") ?? "",
): Row[] {
  const rows: Row[] = [];
  const shown = tilde(scan.folder, home);
  const nowMs = now.getTime();
  if (nowMs - Date.parse(scan.scannedAt) > OLD_SCAN_MS) {
    rows.push({
      kind: "note",
      text: `The latest scan is from ${
        when(scan.scannedAt)
      }, so this may be out of date (the daily scan may be failing).`,
    });
  }
  const checked = scan.repos.filter((r) =>
    r.judgedBy !== "none" && r.newestCommitAt
  );
  const stale = checked
    .map((r) => ({ r, t: Date.parse(r.newestCommitAt!) }))
    .filter((x) => nowMs - x.t > days * DAY)
    .sort((a, b) => a.t - b.t || a.r.name.localeCompare(b.r.name));
  for (const { r, t } of stale) {
    rows.push({
      kind: "stale",
      name: r.name,
      newestCommitDate: new Date(t).toISOString().slice(0, 10),
      daysAgo: Math.floor((nowMs - t) / DAY),
      noRemote: r.judgedBy === "local",
    });
  }
  const notChecked = scan.repos.filter((r) =>
    !(r.judgedBy !== "none" && r.newestCommitAt)
  );
  if (scan.repos.length === 0) {
    rows.push({
      kind: "note",
      text: `No git repos were found under ${shown}.`,
    });
  } else if (checked.length === 0) {
    rows.push({
      kind: "note",
      text:
        `None of the ${scan.repos.length} git repos under ${shown} could be checked.`,
    });
  } else if (stale.length === 0 && notChecked.length > 0) {
    rows.push({
      kind: "note",
      text:
        `${notChecked.length} of the ${scan.repos.length} git repos could not be checked, so they may be stale: see below.`,
    });
  }
  for (const r of notChecked) {
    rows.push({
      kind: "notChecked",
      name: r.name,
      reason: r.reason || "not checked",
    });
  }
  rows.push({
    kind: "scan",
    scannedAt: scan.scannedAt,
    folder: shown,
    checked: checked.length,
    days,
  });
  return rows;
}

/** The answer judged rows render to: a heading, one line each, and a footer. */
export function render(
  rows: Row[],
): { heading: string; lines: string[]; footer: string } {
  const scan = rows.find((r) => r.kind === "scan");
  const stale = rows.filter((r) => r.kind === "stale");
  let heading = "";
  if (scan && stale.length > 0) {
    heading =
      `${stale.length} of ${scan.checked} git repos under ${scan.folder} have had no commit on their remote in the last ${scan.days} days, oldest first:`;
  } else if (scan && scan.checked > 0) {
    heading =
      `None of the ${scan.checked} git repos checked under ${scan.folder} is stale (no commit in the last ${scan.days} days).`;
  }
  const lines: string[] = [];
  for (const r of rows) {
    if (r.kind === "note") lines.push(r.text);
    if (r.kind === "stale") {
      lines.push(
        `${r.name}: ${r.newestCommitDate}, ${r.daysAgo} days ago` +
          (r.noRemote ? " (no remote, judged by local branches)" : ""),
      );
    }
  }
  const notChecked = rows.flatMap((r) =>
    r.kind === "notChecked" ? [`${r.name} (${r.reason})`] : []
  );
  const footer = [
    notChecked.length ? `Not checked: ${notChecked.join("; ")}.` : "",
    scan ? `Scanned ${when(scan.scannedAt)}.` : "",
  ].filter((s) => s).join("\n");
  return { heading, lines, footer };
}

/**
 * What the recipe shows for `since`, from the latest stored scan. `items` is
 * empty only when the agreed empty text is true: a scan of ~/dev under 36
 * hours old that checked every repo and found none stale.
 */
export function answerData(
  scan: Scan | null,
  since: string,
  now: Date,
  home = Deno.env.get("HOME") ?? "",
): Answer {
  const days = parseSince(since);
  const dev = `${home}/dev`;
  const only = (text: string): Answer => ({
    days,
    scannedAt: scan?.scannedAt ?? null,
    heading: "",
    items: [{ text }],
    footer: "",
  });
  if (!scan) {
    return only(
      "No scan of ~/dev yet: it runs daily at 07:00, or run the @puddleworks/stale-repos-scan workflow.",
    );
  }
  if (scan.folder.replace(/\/+$/, "") !== dev) {
    return only(
      `The latest scan is of ${scan.folder}, not ~/dev: run the @puddleworks/stale-repos-scan workflow.`,
    );
  }
  const r = render(judge({ ...scan, folder: dev }, days, now, home));
  // The recipe's template is "{heading}{lines}{footer}", so the line breaks
  // around the list are here, and a lone line has none.
  return {
    days,
    scannedAt: scan.scannedAt,
    heading: r.heading ? `${r.heading}\n` : "",
    items: r.lines.map((text) => ({ text })),
    footer: r.footer ? `\n${r.footer}` : "",
  };
}

/** Scan `args.folder` and judge it for `args.days`. */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<unknown[]> {
  const scan = await scanFolder(expandHome(args.folder));
  return judge(scan, args.days, new Date());
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  logger?: {
    info: (message: string, props?: Record<string, unknown>) => void;
    warning: (message: string, props?: Record<string, unknown>) => void;
  };
}

const ScanArgsSchema = z.object({
  folder: z.string().default("~/dev").describe(
    "The folder whose direct subfolders are checked for git repos.",
  ),
});

const AnswerArgsSchema = z.object({
  since: z.string().describe(
    'How long counts as not updated: "recently" (30 days) or a whole number of days from 1 to 9999.',
  ),
});

/** The `@puddleworks/stale-repos` model: `run`, `scan` and the recipe's `answer`. */
export const model = {
  type: "@puddleworks/stale-repos",
  version: "2026.11.29.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "How many repos are stale, then one line per stale repo, oldest first, then the repos that could not be checked and when the scan ran.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    scan: {
      description:
        "The latest scan: each repo's newest commit on its remote, or why it wasn't checked.",
      schema: ScanSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    answer: {
      description:
        "The recipe's answer for one period, judged from the latest scan.",
      schema: AnswerSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "List the git repos checked out directly under a folder whose remote has had no commit in the last N days, judged by the commits on the remote, not by the checkout.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info("Checking {folder} for {days} days", {
          folder: args.folder,
          days: args.days,
        });
        const items = await behaviour.run(args, context.globalArgs);
        const rows = items as Row[];
        context.logger?.info("Found {stale} stale", {
          stale: rows.filter((r) => r.kind === "stale").length,
        });
        const { heading, footer } = render(rows);
        const scanRow = rows.find((r) => r.kind === "scan");
        const result: Result = {
          args,
          items,
          ranAt: new Date().toISOString(),
          heading,
          footer,
          ...(scanRow ? { scannedAt: scanRow.scannedAt } : {}),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
    scan: {
      description:
        "Read each remote's newest commit date for the git repos directly under a folder, changing nothing, and store it as the latest scan.",
      arguments: ScanArgsSchema,
      execute: async (
        args: z.infer<typeof ScanArgsSchema>,
        context: MethodContext,
      ) => {
        context.logger?.info("Scanning {folder}", { folder: args.folder });
        const scan = await scanFolder(expandHome(args.folder));
        const none = scan.repos.filter((r) => r.judgedBy === "none");
        context.logger?.info(
          "Scanned {total} repos, {notChecked} not checked",
          {
            total: scan.repos.length,
            notChecked: none.length,
          },
        );
        const cut = none.filter((r) => r.reason === "scan deadline").length;
        if (cut > 0) {
          context.logger?.warning(
            "The scan deadline cut off {cut} repos; they are not checked",
            { cut },
          );
        }
        const handle = await context.writeResource("scan", "scan", scan);
        return { dataHandles: [handle] };
      },
    },
    answer: {
      description:
        "Judge the latest scan of ~/dev for a period, without touching the network: the recipe's method.",
      arguments: AnswerArgsSchema,
      execute: async (
        args: z.infer<typeof AnswerArgsSchema>,
        context: MethodContext,
      ) => {
        parseSince(args.since);
        const stored = context.readResource
          ? await context.readResource("scan")
          : null;
        const parsed = ScanSchema.safeParse(stored);
        if (stored && !parsed.success) {
          context.logger?.warning(
            "The stored scan could not be read, so it is answered as no scan: {error}",
            { error: parsed.error.message },
          );
        }
        const data = answerData(
          parsed.success ? parsed.data : null,
          args.since,
          new Date(),
        );
        context.logger?.info("Answered {since} with {lines} lines", {
          since: args.since,
          lines: data.items.length,
        });
        const handle = await context.writeResource(
          "answer",
          `stale-${args.since}`,
          data,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
