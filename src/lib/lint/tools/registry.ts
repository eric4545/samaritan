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

/** A pair's closers default to the programs of the profile that declared it. */
function withCloseBinaries(
  pairs: ActionPair[] | undefined,
  binaries: string[],
): ActionPair[] {
  return (pairs ?? []).map((p) =>
    p.closeBinaries ? p : { ...p, closeBinaries: binaries },
  );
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
    // First match wins: the later profile's (a team's) entries come first.
    resources: [...(b.resources ?? []), ...(a.resources ?? [])],
    scopeOptions: [...(a.scopeOptions ?? []), ...(b.scopeOptions ?? [])],
    kindAliases: { ...(a.kindAliases ?? {}), ...(b.kindAliases ?? {}) },
    secretReads: [...(a.secretReads ?? []), ...(b.secretReads ?? [])],
    hidesInput: [...(a.hidesInput ?? []), ...(b.hidesInput ?? [])],
    showsContent: [...(a.showsContent ?? []), ...(b.showsContent ?? [])],
    // First match wins: the later profile's (a team's) entries come first.
    outcomes: [
      ...(b.outcomes ?? []).map((o) => ({ ...o, family: o.family ?? b.id })),
      ...(a.outcomes ?? []).map((o) => ({ ...o, family: o.family ?? a.id })),
    ],
    knownOptions: [...(b.knownOptions ?? []), ...(a.knownOptions ?? [])],
    globalOptions: unique([
      ...(a.globalOptions ?? []),
      ...(b.globalOptions ?? []),
    ]),
    pairs: [
      ...withCloseBinaries(a.pairs, a.binaries),
      ...withCloseBinaries(b.pairs, b.binaries),
    ],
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

  constructor(private readonly profiles: readonly ToolProfile[]) {
    for (const profile of profiles) {
      for (const binary of profile.binaries) {
        const known = this.byBinary.get(binary);
        this.byBinary.set(
          binary,
          known ? mergeProfiles(known, profile) : profile,
        );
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

  /** A state change whose result a later read should show (`flow/read-back`). */
  needsReadBack(cmd: NormalizedCommand): boolean {
    return (
      this.isMutating(cmd) &&
      !anyVerbMatches(this.profile(cmd.executable)?.readBackExempt, cmd)
    );
  }

  /** What the command acts on, as its text says; undefined when unknown. */
  resourceKey(cmd: NormalizedCommand): ResourceKey | undefined {
    return resourceKeyOf(cmd, this.profile(cmd.executable));
  }

  /** An invocation that prints a secret's value. */
  isSecretRead(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.secretReads, cmd);
  }

  /** Consumes its input without printing it (`sha256sum`, `grep -q`). */
  hidesInput(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.hidesInput, cmd);
  }

  /** Prints the content of the files it names (`cat`, `head`, `grep`). */
  showsContent(cmd: NormalizedCommand): boolean {
    return anyVerbMatches(this.profile(cmd.executable)?.showsContent, cmd);
  }

  /**
   * The status `cmd` leaves its resource in, with the other statuses of its
   * family; undefined when no `outcomes` entry matches.
   */
  outcomeOf(cmd: NormalizedCommand): Outcome | undefined {
    const profile = this.profile(cmd.executable);
    const outcomes = profile?.outcomes ?? [];
    const familyOf = (o: { family?: string }) => o.family ?? profile?.id ?? '';
    const entry = outcomes.find((o) => verbMatches(o.verb, cmd));
    if (!entry) return undefined;
    const family = familyOf(entry);
    const own = new Set(entry.tokens);
    const others = unique(
      outcomes
        .filter((o) => familyOf(o) === family)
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
        closeBinaries: pair.closeBinaries ?? profile?.binaries ?? [],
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

  /** Both programs are described by the same (merged) profile. */
  sameTool(a: NormalizedCommand, b: NormalizedCommand): boolean {
    const profile = this.profile(a.executable);
    return profile !== undefined && profile === this.profile(b.executable);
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
