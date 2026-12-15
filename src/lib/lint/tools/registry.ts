import type { NormalizedCommand } from '../command-model';
import { type ResourceKey, resourceKeyOf } from '../resource-key';
import { BUILTIN_PROFILES } from './index';
import { anyVerbMatches, verbMatches } from './match';
import type { ActionPair, BinarySpec, ToolProfile } from './types';

/** The status an invocation leads to, and the other statuses of its family. */
export interface Outcome {
  family: string;
  tokens: string[];
  /** Tokens of the family's other entries that are not in `tokens`. */
  others: string[];
}

/** A pair as it applies to one command: who may close it. */
export interface OpenedPair {
  pair: ActionPair;
  /** Programs whose invocations can close it. */
  closeBinaries: string[];
}

/** A value an invocation sets: `--replicas` → `0`, `web` → `nginx:1.27`. */
export interface SettingValue {
  setting: string;
  value: string;
}

const unique = <T>(list: T[]): T[] => [...new Set(list)];

function mergeSpec(a?: BinarySpec, b?: BinarySpec): BinarySpec | undefined {
  if (!a) return b;
  if (!b) return a;
  // Only settings `b` gives win: an unset field must not erase `a`'s.
  const defined = Object.fromEntries(
    Object.entries(b).filter(([, v]) => v !== undefined),
  ) as BinarySpec;
  return {
    ...a,
    ...defined,
    valueOptions: unique([
      ...(a.valueOptions ?? []),
      ...(b.valueOptions ?? []),
    ]),
    booleanOptions: unique([
      ...(a.booleanOptions ?? []),
      ...(b.booleanOptions ?? []),
    ]),
    attachedValueOnly: unique([
      ...(a.attachedValueOnly ?? []),
      ...(b.attachedValueOnly ?? []),
    ]),
    subcommands: { ...(a.subcommands ?? {}), ...(b.subcommands ?? {}) },
  };
}

/**
 * Defaults that depend on the declaring profile, filled in before profiles
 * merge: a pair's closers are that profile's programs, an outcome's family is
 * that profile's id.
 */
function withDefaults(profile: ToolProfile): ToolProfile {
  return {
    ...profile,
    pairs: profile.pairs?.map((p) =>
      p.closeBinaries ? p : { ...p, closeBinaries: profile.binaries },
    ),
    outcomes: profile.outcomes?.map((o) =>
      o.family ? o : { ...o, family: profile.id },
    ),
  };
}

/** Two profiles for one program: lists add up, the later spec settings win. */
function mergeProfiles(a: ToolProfile, b: ToolProfile): ToolProfile {
  return {
    id: a.id === b.id ? a.id : `${a.id}+${b.id}`,
    binaries: unique([...a.binaries, ...b.binaries]),
    spec: mergeSpec(a.spec, b.spec),
    verbDepth: b.verbDepth ?? a.verbDepth,
    mutating: [...(a.mutating ?? []), ...(b.mutating ?? [])],
    dryRun: [...(a.dryRun ?? []), ...(b.dryRun ?? [])],
    backup: [...(a.backup ?? []), ...(b.backup ?? [])],
    deletesData: [...(a.deletesData ?? []), ...(b.deletesData ?? [])],
    resourceOptions: unique([
      ...(a.resourceOptions ?? []),
      ...(b.resourceOptions ?? []),
    ]),
    resourceOperands: b.resourceOperands ?? a.resourceOperands,
    reads: [...(a.reads ?? []), ...(b.reads ?? [])],
    readBackExempt: [...(a.readBackExempt ?? []), ...(b.readBackExempt ?? [])],
    inert: [...(a.inert ?? []), ...(b.inert ?? [])],
    // First match wins: the later profile's (a team's) entries come first.
    resources: [...(b.resources ?? []), ...(a.resources ?? [])],
    scopeOptions: [...(a.scopeOptions ?? []), ...(b.scopeOptions ?? [])],
    kindAliases: { ...(a.kindAliases ?? {}), ...(b.kindAliases ?? {}) },
    secretReads: [...(a.secretReads ?? []), ...(b.secretReads ?? [])],
    hidesInput: [...(a.hidesInput ?? []), ...(b.hidesInput ?? [])],
    prompts: [...(a.prompts ?? []), ...(b.prompts ?? [])],
    showsContent: [...(a.showsContent ?? []), ...(b.showsContent ?? [])],
    // First match wins: the later profile's (a team's) entries come first.
    outcomes: [...(b.outcomes ?? []), ...(a.outcomes ?? [])],
    knownOptions: [...(b.knownOptions ?? []), ...(a.knownOptions ?? [])],
    globalOptions: unique([
      ...(a.globalOptions ?? []),
      ...(b.globalOptions ?? []),
    ]),
    pairs: [...(a.pairs ?? []), ...(b.pairs ?? [])],
    settings: [...(a.settings ?? []), ...(b.settings ?? [])],
    output:
      a.output || b.output
        ? {
            options: unique([
              ...(a.output?.options ?? []),
              ...(b.output?.options ?? []),
            ]),
            default: b.output?.default ?? a.output?.default,
            textOptions: unique([
              ...(a.output?.textOptions ?? []),
              ...(b.output?.textOptions ?? []),
            ]),
          }
        : undefined,
  };
}

/** Option names whose value names a resource, for every program. */
const GENERIC_ID_OPTION =
  /^--(stack-name|[a-z-]*-ids?|[a-z-]*-identifier|[a-z-]*-name|[a-z-]*-arn|bucket|key)$/;

/**
 * What lint knows about programs: the built-in profiles plus a team's
 * `lint.tools`, merged per program name.
 */
export class ToolRegistry {
  private byBinary = new Map<string, ToolProfile>();
  /** The ids of the profiles that describe each program. */
  private idsByBinary = new Map<string, Set<string>>();
  private keys = new WeakMap<NormalizedCommand, ResourceKey | undefined>();

  constructor(private readonly profiles: readonly ToolProfile[]) {
    for (const declared of profiles) {
      const profile = withDefaults(declared);
      for (const binary of profile.binaries) {
        const known = this.byBinary.get(binary);
        this.byBinary.set(
          binary,
          known ? mergeProfiles(known, profile) : profile,
        );
        const ids = this.idsByBinary.get(binary) ?? new Set<string>();
        this.idsByBinary.set(binary, ids.add(profile.id));
      }
    }
  }

  /** A registry with more profiles applied on top of this one's. */
  with(profiles: readonly ToolProfile[]): ToolRegistry {
    if (profiles.length === 0) return this;
    return new ToolRegistry([...this.profiles, ...profiles]);
  }

  profile(executable: string): ToolProfile | undefined {
    return this.byBinary.get(executable);
  }

  /** Every program some profile describes. */
  binaries(): string[] {
    return [...this.byBinary.keys()];
  }

  /** How `executable`'s options parse (bound, so it can be passed around). */
  specOf = (executable: string): BinarySpec | undefined =>
    this.byBinary.get(executable)?.spec;

  isMutating(cmd: NormalizedCommand): boolean {
    const profile = this.profile(cmd.executable);
    return (
      anyVerbMatches(profile?.mutating, cmd) &&
      !anyVerbMatches(profile?.dryRun, cmd)
    );
  }

  /** An invocation that only reads state (`kubectl get`, `aws … describe-*`). */
  isRead(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.reads, cmd);
  }

  /** Prints or tests and changes nothing (`echo`, `printf`, `true`). */
  isInert(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.inert, cmd);
  }

  /** A state change whose result a later read should show (`flow/read-back`). */
  needsReadBack(cmd: NormalizedCommand): boolean {
    return (
      this.isMutating(cmd) &&
      !anyVerbMatches(this.profile(cmd.executable)?.readBackExempt, cmd)
    );
  }

  /** What the command acts on, as its text says; undefined when unknown. */
  resourceKey(cmd: NormalizedCommand): ResourceKey | undefined {
    if (this.keys.has(cmd)) return this.keys.get(cmd);
    const key = resourceKeyOf(cmd, this.profile(cmd.executable));
    this.keys.set(cmd, key);
    return key;
  }

  /** An invocation that prints a secret's value. */
  isSecretRead(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.secretReads, cmd);
  }

  /** Stops for an answer typed on the terminal (`read -p`). */
  holdsPrompt(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.prompts, cmd);
  }

  /** Consumes its input without printing it (`sha256sum`, `grep -q`). */
  hidesInput(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.hidesInput, cmd);
  }

  /**
   * Prints the content of the files it names (`cat`, `head`, `grep`), unless
   * this invocation hides it (`grep -q`, `grep -l`).
   */
  showsContent(cmd: NormalizedCommand): boolean {
    return (
      anyVerbMatches(this.profile(cmd.executable)?.showsContent, cmd) &&
      !this.hidesInput(cmd)
    );
  }

  /**
   * The status `cmd` leaves its resource in, with the other statuses of its
   * family; undefined when no `outcomes` entry matches.
   */
  outcomeOf(cmd: NormalizedCommand): Outcome | undefined {
    const outcomes = this.profile(cmd.executable)?.outcomes ?? [];
    const entry = outcomes.find((o) => verbMatches(o.verb, cmd));
    if (!entry) return undefined;
    // `withDefaults` set every family.
    const family = entry.family as string;
    const own = new Set(entry.tokens);
    const others = unique(
      outcomes
        .filter((o) => o.family === family)
        .flatMap((o) => o.tokens)
        .filter((t) => !own.has(t)),
    );
    return { family, tokens: entry.tokens, others };
  }

  /**
   * Every option `cmd` may take, when a `knownOptions` list matches it (plus
   * the profile's `globalOptions`); undefined when nothing says.
   */
  knownOptionsOf(cmd: NormalizedCommand): Set<string> | undefined {
    const profile = this.profile(cmd.executable);
    const entry = profile?.knownOptions?.find((k) => verbMatches(k.verb, cmd));
    if (!entry) return undefined;
    return new Set([...entry.options, ...(profile?.globalOptions ?? [])]);
  }

  /**
   * The set-up / undo pairs `cmd` opens; none when a matching pair is marked
   * `keep` (left in place on purpose).
   */
  pairsOpenedBy(cmd: NormalizedCommand): OpenedPair[] {
    const profile = this.profile(cmd.executable);
    const matching = (profile?.pairs ?? []).filter((p) =>
      verbMatches(p.open, cmd),
    );
    if (matching.some((p) => p.keep)) return [];
    return matching
      .filter((p) => p.close !== undefined)
      .map((pair) => ({
        pair,
        // `withDefaults` set every pair's closers.
        closeBinaries: pair.closeBinaries ?? [],
      }));
  }

  /** Does `cmd` close `opened` (whatever resource it names)? */
  closes(opened: OpenedPair, cmd: NormalizedCommand): boolean {
    return (
      opened.closeBinaries.includes(cmd.executable) &&
      opened.pair.close !== undefined &&
      verbMatches(opened.pair.close, cmd)
    );
  }

  /** The values `cmd` sets that a later step may put back. */
  settingsOf(cmd: NormalizedCommand): SettingValue[] {
    const out: SettingValue[] = [];
    for (const spec of this.profile(cmd.executable)?.settings ?? []) {
      if (!verbMatches(spec.verb, cmd)) continue;
      for (const option of cmd.options) {
        if (option.value !== undefined && spec.options?.includes(option.name))
          out.push({ setting: option.name, value: option.value });
      }
      if (spec.operandPattern !== undefined) {
        const re = new RegExp(spec.operandPattern);
        for (const word of cmd.operands) {
          const m = re.exec(word);
          if (m) out.push({ setting: m[1], value: m[2] ?? '' });
        }
      }
    }
    return out;
  }

  /** Some profile describes both programs (`cat` and `ls`: file reads). */
  sameTool(a: NormalizedCommand, b: NormalizedCommand): boolean {
    const ids = this.idsByBinary.get(a.executable);
    const other = this.idsByBinary.get(b.executable);
    return !!ids && !!other && [...ids].some((id) => other.has(id));
  }

  isBackup(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.backup, cmd);
  }

  isDataDeletion(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.deletesData, cmd);
  }

  /** How many operands name the action (`aws rds delete-db-instance`: 2). */
  verbDepth(cmd: NormalizedCommand): number {
    return this.profile(cmd.executable)?.verbDepth ?? 1;
  }

  /**
   * Resource identifiers a command names where they are written statically
   * (`--stack-name web`, `kubectl delete pvc data-0`, `s3://bucket`).
   * Placeholders (`${DB}`) count as written: two steps naming `${DB}` name
   * the same resource.
   */
  resourceIds(cmd: NormalizedCommand): string[] {
    const profile = this.profile(cmd.executable);
    const extra = new Set(profile?.resourceOptions ?? []);
    const ids = cmd.options
      .filter(
        (o) => o.value && (GENERIC_ID_OPTION.test(o.name) || extra.has(o.name)),
      )
      .map((o) => o.value as string);
    const operands = profile?.resourceOperands;
    if (operands?.index !== undefined) {
      const kind = cmd.operands[operands.index - 1];
      if (kind?.includes('/')) ids.push(kind.split('/')[1]);
      else if (cmd.operands[operands.index])
        ids.push(cmd.operands[operands.index]);
    }
    if (operands?.matches !== undefined) {
      const re = new RegExp(operands.matches);
      ids.push(...cmd.operands.filter((w) => re.test(w)));
    }
    return ids;
  }

  /** `json`, `jsonpath`, `text`, … as the command declares it, else undefined. */
  outputFormat(cmd: NormalizedCommand | undefined): string | undefined {
    if (!cmd) return undefined;
    const output = this.profile(cmd.executable)?.output;
    if (!output) return undefined;
    if (
      output.textOptions?.some((t) => cmd.options.some((o) => o.name === t))
    ) {
      return 'text';
    }
    const value = cmd.options.find((o) =>
      output.options?.includes(o.name),
    )?.value;
    if (value) {
      // `-o=json`, `jsonpath={.x}`, `custom-columns=NAME:.x` → the format name.
      return value.replace(/^=/, '').split(/[={]/)[0];
    }
    return output.default;
  }
}

/** The built-in profiles only. */
export const BUILTIN_TOOLS = new ToolRegistry(BUILTIN_PROFILES);
