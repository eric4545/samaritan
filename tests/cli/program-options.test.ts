import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { Command } from 'commander';
import { buildProgram } from '../../src/cli/program';

/** Every command in the tree, with its path (`qrh search`). */
function allCommands(cmd: Command, path: string[] = []): [string, Command][] {
  return cmd.commands.flatMap((sub) => {
    const here = [...path, sub.name()];
    return [
      [here.join(' '), sub] as [string, Command],
      ...allCommands(sub, here),
    ];
  });
}

describe('root options never shadow a subcommand flag', () => {
  // Commander gives a flag the root ALSO declares to the root: the
  // subcommand's own `options.verbose` stayed undefined, so `validate -v`
  // printed no summary and `run -v` / `resume -v` / `qrh … -v` did nothing.
  it('no root option shares a flag with a subcommand', () => {
    const program = buildProgram();
    const rootFlags = new Set(
      program.options.flatMap((o) => [o.short, o.long].filter(Boolean)),
    );
    const clashes = allCommands(program).flatMap(([path, cmd]) =>
      cmd.options
        .flatMap((o) => [o.short, o.long])
        .filter((f): f is string => !!f && rootFlags.has(f))
        .map((f) => `${path} ${f}`),
    );
    assert.deepStrictEqual(clashes, []);
  });

  for (const name of ['validate', 'run', 'resume']) {
    it(`${name} -v reaches ${name}`, () => {
      const program = buildProgram();
      let verbose: unknown;
      const cmd = program.commands.find((c) => c.name() === name);
      assert.ok(cmd, name);
      cmd.action((...args: unknown[]) => {
        verbose = (args.at(-1) as Command).opts().verbose;
      });
      program.parse(['node', 'samaritan', name, 'op.yaml', '-v']);
      assert.strictEqual(verbose, true);
    });
  }
});
