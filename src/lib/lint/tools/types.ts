/**
 * Tool profiles: what lint knows about one command-line tool, as data.
 *
 * A profile is the plugin unit. Built-in profiles live next to this file
 * (one module per tool family); a team adds its own, or extends a built-in
 * one, with `lint.tools` in `samaritan.config.yaml` (and shares them through
 * `extends:` presets). Rules never name a tool's verbs or options themselves:
 * they ask the registry (`registry.ts`).
 */

/** How a program's options parse. */
export interface BinarySpec {
  /** Options that take the next word (or `=value`) as their value. */
  valueOptions?: string[];
  /** Every `--long` option takes a value unless listed in `booleanOptions`. */
  longTakesValue?: boolean;
  booleanOptions?: string[];
  /** Short options whose value can only be attached (`-psecret`). */
  attachedValueOnly?: string[];
  /** `-abc` means `-a -b -c`. */
  combineShort?: boolean;
  /** Spec that applies after the first operand (the subcommand). */
  subcommands?: Record<string, BinarySpec>;
  /** Spec for a subcommand not listed in `subcommands`. */
  subcommandDefault?: BinarySpec;
}

/**
 * Which invocations a profile entry means. A string is `{ verb }`. Every
 * condition given must hold.
 *
 * `verb`: words matched against the start of the operands, in order. In a
 * word, `*` is any text and `|` separates alternatives (`delete-*`,
 * `pvc|pv`); a lone `*` is any one word; `''` matches any invocation. A word
 * like `pvc/data-0` is matched by its part before `/` too (kubectl
 * `kind/name`).
 */
export type Verb =
  | string
  | {
      verb?: string;
      /** This option is present (and its value matches `matches`, a regex). */
      option?: string;
      matches?: string;
      /** Some operand is one of these words (case-insensitive). */
      anyOperand?: string[];
      /** The command writes its output to a file (`> file`). */
      redirect?: boolean;
      /** The command runs in the background (ends with `&`). */
      background?: boolean;
      /** This option is absent (`kubectl run` without `--rm`). */
      withoutOption?: string;
    };

/**
 * How one kind of invocation names the resource it acts on, for rules that
 * pair two commands about the same thing (`flow/read-back`). The first entry
 * whose `verb` matches is used. Indices count operands (options removed).
 */
export interface ResourceRule {
  /** Which invocations this entry reads (default: any). */
  verb?: Verb;
  /** A fixed kind (`node`, `release`, `path`). */
  kind?: string;
  /**
   * Operand index that holds the kind (`kubectl get deployment web`: 1).
   * `kind/name` there gives both. A kind with `,` (`deploy,svc`) is unknown.
   */
  kindAt?: number;
  /** Text put before the kind read at `kindAt` (`aws:` → `aws:rds`). */
  kindPrefix?: string;
  /** Operand index of the name (default: right after the kind). */
  nameAt?: number;
  /** Every operand from `nameAt` on is a name (`systemctl restart a b`). */
  nameRest?: boolean;
  /** Options whose value is a name (`--stack-name`, `--secret-id`). */
  nameOptions?: string[];
  /** Options whose name matches this regex hold a name (`-identifier$`). */
  nameOptionsMatch?: string;
  /** Operands matching this regex are names (`^s3://`). */
  nameMatches?: string;
  /**
   * The name is the variable the command's output is assigned to:
   * `TMP=$(mktemp -d)` names `$TMP`.
   */
  fromAssignment?: boolean;
  /**
   * Regex applied to each name; group 1 is the name kept
   * (`^(.+?)(?:\.service)?$` makes `nginx.service` and `nginx` one name).
   */
  namePattern?: string;
  /**
   * The name an invocation means when it gives none (`git log` reads
   * `HEAD`). Without it, no name is a listing of the whole kind.
   */
  defaultName?: string;
}

/**
 * Something one invocation sets up that a later one must undo
 * (`flow/cleanup`, `flow/hold-release`). Open and close are matched on the
 * same resource when both commands name one.
 */
export interface ActionPair {
  /** `cleanup`: temporary → remove; `hold`: pause → resume. */
  family: 'cleanup' | 'hold';
  /** Invocations of this profile's programs that open the pair. */
  open: Verb;
  /** Invocations that close it (unset only with `keep`). */
  close?: Verb;
  /** Programs that close it (default: this profile's programs). */
  closeBinaries?: string[];
  /** Left in place on purpose: an `open` matching this needs no close. */
  keep?: boolean;
}

/**
 * An invocation that sets a value a later step may put back
 * (`flow/restore-original`): `kubectl scale --replicas=0` … `--replicas=3`.
 */
export interface SettingSpec {
  verb: Verb;
  /** Options whose value is the setting (`--replicas`). */
  options?: string[];
  /** Operands `name=value`: group 1 names the setting, group 2 is its value. */
  operandPattern?: string;
}

/**
 * The status an invocation leaves its resource in, as the tool prints it
 * (`expect/verb-token`): `update-stack` → `UPDATE_COMPLETE`. Entries of one
 * `family` are compared: after an `update-stack`, an expect looking for
 * another entry's token (`CREATE_COMPLETE`) waits for a status that will
 * not come.
 */
export interface OutcomeSpec {
  /** Entries compared with each other (default: the profile's id). */
  family?: string;
  verb: Verb;
  /** Tokens, matched case-sensitively as whole words. */
  tokens: string[];
}

/**
 * The complete option list of some invocations (`cmd/unknown-option`).
 * Only invocations a list matches are checked: no list, no finding.
 */
export interface KnownOptions {
  verb: Verb;
  options: string[];
}

export interface ToolProfile {
  /** Short name, for messages and merging (`kubectl`). */
  id: string;
  /** Program names it applies to (`kubectl`, `oc`). */
  binaries: string[];
  spec?: BinarySpec;
  /** How many operands name the action (`aws rds delete-db-instance`: 2). */
  verbDepth?: number;
  /** Invocations that change state. */
  mutating?: Verb[];
  /**
   * Invocations that only preview a change (`kubectl … --dry-run=client`):
   * never mutating, whatever `mutating` says.
   */
  dryRun?: Verb[];
  /** Invocations that take a backup or snapshot. */
  backup?: Verb[];
  /** Invocations that delete data a backup should precede. */
  deletesData?: Verb[];
  /** Options whose value names a resource (`--stack-name`). */
  resourceOptions?: string[];
  /**
   * Operands that name a resource: by index (kubectl: 2, `kind name`; also
   * the name in `kind/name`), or every operand matching a regex (`^s3://`).
   */
  resourceOperands?: { index?: number; matches?: string };
  /** Invocations that only read state (`get`, `describe-*`, `status`). */
  reads?: Verb[];
  /** Mutating invocations that need no read-back (`rm` of a temp file). */
  readBackExempt?: Verb[];
  /**
   * Invocations that print or test and change nothing (`echo`, `printf`,
   * `true`, `export`): `flow/duplicate-command` looks past them when it asks
   * whether anything between two derivations changed what they read.
   */
  inert?: Verb[];
  /** How invocations name the resource they act on, first match wins. */
  resources?: ResourceRule[];
  /**
   * Options that scope a resource, one list per scope (synonyms together):
   * `[['-n', '--namespace'], ['--context']]`. Two commands given different
   * values act on different resources.
   */
  scopeOptions?: string[][];
  /** Kind spellings folded to one (`deploy` → `deployment`). */
  kindAliases?: Record<string, string>;
  /** Invocations that print a secret's value (`get-secret-value`). */
  secretReads?: Verb[];
  /**
   * Invocations that consume their input without printing it
   * (`sha256sum`, `grep -q`): a secret piped into one is not shown.
   */
  hidesInput?: Verb[];
  /**
   * Invocations that stop and wait for an answer typed on the terminal
   * (`read -p`, `terraform apply` without `-auto-approve`):
   * `shell/interactive-prompt`. Not reported when stdin is redirected or
   * piped.
   */
  prompts?: Verb[];
  /**
   * Invocations that print the content of the files they name (`cat`,
   * `head`): `shell/secret-printed` checks those names against its secret
   * path patterns. The files are the command's `resources` of kind `path`.
   */
  showsContent?: Verb[];
  /** Statuses invocations leave their resource in (`expect/verb-token`). */
  outcomes?: OutcomeSpec[];
  /** Complete option lists, per invocation (`cmd/unknown-option`). */
  knownOptions?: KnownOptions[];
  /** Options every invocation with a `knownOptions` list accepts too. */
  globalOptions?: string[];
  /** Set-up / undo pairs. */
  pairs?: ActionPair[];
  /** Invocations that set a value a later step may put back. */
  settings?: SettingSpec[];
  /** How the command declares its output format. */
  output?: {
    /** Option whose value is the format (`-o`, `--output`). */
    options?: string[];
    /** Format when no option says otherwise (`jq`: json). */
    default?: string;
    /** Options that make the output plain text (`jq -r`). */
    textOptions?: string[];
  };
}
