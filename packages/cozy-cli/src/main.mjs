import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {COMMANDS} from './commands.mjs';
import {CliError, EXIT, redact} from './result.mjs';

const REPO = new URL('../../../', import.meta.url);
const repo = (path) => fileURLToPath(new URL(path, REPO));
const PATHS = {
  web: repo('projects/commons/web/'),
  slo: repo('projects/commons/web/e2e/arcade-kids-slo.mjs'),
  tester: repo('scripts/cozy-tester.py'),
  bench: repo('../arcade-games/sdk/bench/run.mjs'),
  fridge: 'fridge',
  python: 'python3',
};

const flagsOf = ({options = {}}) => Object.entries(options).map(([name, {type}]) => `[--${name}${type === 'string' ? ' <value>' : ''}]`);
const usageOf = (name) => ['cozy perf', name, ...COMMANDS[name].takes, COMMANDS[name].optional, ...flagsOf(COMMANDS[name])].filter(Boolean).join(' ');
const usage = () => [
  'Usage: cozy perf <command> [--json]', '',
  ...Object.entries(COMMANDS).map(([name, {takes, optional, about}]) => `  ${[name, ...takes, optional].filter(Boolean).join(' ').padEnd(24)}  ${about}`), '',
  'cozy perf <command> --help lists its options.',
  'An API is --api or COZY_PERF_URL, with a token in COZY_PERF_TOKEN or a --token-file. A token is never an argument.', '',
  'Exit status: 0 pass, 1 fail, 2 invalid use or measurement, 3 inconclusive, 4 sign-in refused.',
];

function parse(name, args) {
  const command = COMMANDS[name];
  if (command.raw) {
    if (args.length < command.takes.length) throw new CliError('INVALID', `Usage: ${usageOf(name)}`);
    return {rest: args[0] === '--' ? args.slice(1) : args};
  }
  let parsed;
  try {
    parsed = parseArgs({args, options: command.options, allowPositionals: true});
  } catch (error) {
    throw new CliError('INVALID', error.message.split('. ')[0], {hint: `Usage: ${usageOf(name)}`});
  }
  const count = parsed.positionals.length;
  if (count < command.takes.length || count > command.takes.length + (command.optional ? 1 : 0)) throw new CliError('INVALID', `Usage: ${usageOf(name)}`);
  return parsed;
}

export async function main(argv, given = {}) {
  const {out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd(), fetch = globalThis.fetch} = given;
  const end = argv.indexOf('--');
  const mine = end < 0 ? argv : argv.slice(0, end);
  const json = mine.includes('--json');
  const [area, name, ...args] = [...mine.filter((arg) => arg !== '--json'), ...(end < 0 ? [] : argv.slice(end))];
  const known = area === 'perf' && Object.hasOwn(COMMANDS, name ?? '');
  const deps = {
    out, err, env, cwd, fetch, json, paths: {...PATHS, ...given.paths},
    note: (text) => err.write(`${text}…\n`),
    async dispatch([other, ...rest]) {
      const {verdict = 'PASS', data = {}, text = []} = await COMMANDS[other].run(parse(other, rest), deps);
      return {verdict, data, text};
    },
  };
  const finish = (verdict, body, text) => {
    const code = EXIT[verdict];
    if (json) out.write(`${JSON.stringify({command: known ? `perf ${name}` : null, verdict, exit_code: code, ...body}, null, 2)}\n`);
    else if (text.length) (body.error ? err : out).write(`${text.join('\n')}\n`);
    return code;
  };

  try {
    const help = args.includes('--help') || args.includes('-h');
    if (known && help && !COMMANDS[name].raw) return finish('PASS', {usage: usageOf(name)}, [usageOf(name), COMMANDS[name].about]);
    if (!known) {
      const asked = !area || [area, name].some((word) => ['--help', '-h', 'help'].includes(word)) || (area === 'perf' && !name);
      if (asked) return finish(area ? 'PASS' : 'INVALID', {usage: usage()}, usage());
      throw new CliError('INVALID', `Unknown command: ${redact([area, name].filter(Boolean).join(' '))}`, {hint: 'cozy perf --help lists the commands.'});
    }
    const {verdict, data, text} = await deps.dispatch([name, ...args]);
    return finish(verdict, data, [...text, ...(verdict === 'PASS' ? [] : [verdict])]);
  } catch (error) {
    const {verdict, message, hint, data} = error instanceof CliError ? error : new CliError('INCONCLUSIVE', `Something broke: ${redact(error?.message)}`);
    return finish(verdict, {...data, error: message, ...(hint ? {hint} : {})}, [`${verdict}: ${message}`, ...(hint ? [hint] : [])]);
  }
}
