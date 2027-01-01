import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {authStore} from './authStore.mjs';
import {AUTH} from './auth.mjs';
import {ARCADE} from './arcade.mjs';
import {COMMANDS} from './commands.mjs';
import {CliError, EXIT, redact, redactCliTokens} from './result.mjs';

const AREAS = {auth: AUTH, arcade: ARCADE, perf: COMMANDS};
const REPO = new URL('../../../', import.meta.url);
const repo = (path) => fileURLToPath(new URL(path, REPO));
const PATHS = {
  web: repo('projects/commons/web/'),
  slo: repo('projects/commons/web/e2e/arcade-kids-slo.mjs'),
  tester: repo('scripts/cozy-tester.py'),
  bench: repo('../arcade-games/sdk/bench/run.mjs'),
  release: repo('../arcade-games/sdk/release.py'),
  cd: repo('../arcade-games/sdk/cd_main.py'),
  fridge: 'fridge',
  python: 'python3',
};

const flagsOf = ({options = {}}) => Object.entries(options).map(([name, {type}]) => `[--${name}${type === 'string' ? ' <value>' : ''}]`);
const usageOf = (area, name, command = AREAS[area][name]) => ['cozy', area, name, ...command.takes, command.optional, ...flagsOf(command)].filter(Boolean).join(' ');
const usage = area => !Object.hasOwn(AREAS, area) ? [
  'Usage: cozy <auth|arcade|perf> <command> [--json]',
  ...Object.keys(AREAS).map(key => '  cozy ' + key + ' --help'),
] : [
  'Usage: cozy ' + area + ' <command> [--json]', '',
  ...Object.entries(AREAS[area]).map(([name, {takes, optional, about}]) => `  ${[name, ...takes, optional].filter(Boolean).join(' ').padEnd(24)}  ${about}`), '',
  'cozy ' + area + ' <command> --help lists its options.',
  'Use cozy auth login or --token-file. A token is never an argument.', '',
  'Exit status: 0 pass, 1 fail, 2 invalid use or measurement, 3 inconclusive, 4 sign-in refused.',
];

function parse(area, name, args) {
  const command = AREAS[area][name];
  if (command.raw) {
    if (args.length < command.takes.length) throw new CliError('INVALID', `Usage: ${usageOf(area, name)}`);
    return {rest: args[0] === '--' ? args.slice(1) : args};
  }
  let parsed;
  try {
    parsed = parseArgs({args, options: command.options, allowPositionals: true});
  } catch (error) {
    throw new CliError('INVALID', redact(error.message.split('. ')[0]), {hint: `Usage: ${usageOf(area, name)}`});
  }
  const count = parsed.positionals.length;
  if (count < command.takes.length || count > command.takes.length + (command.optional ? 1 : 0)) throw new CliError('INVALID', `Usage: ${usageOf(area, name)}`);
  return parsed;
}

export async function main(argv, given = {}) {
  const {out = process.stdout, err = process.stderr, env = process.env, cwd = process.cwd(), fetch = globalThis.fetch} = given;
  const end = argv.indexOf('--');
  const mine = end < 0 ? argv : argv.slice(0, end);
  const json = mine.includes('--json');
  const [area, name, ...args] = [...mine.filter((arg) => arg !== '--json'), ...(end < 0 ? [] : argv.slice(end))];
  const commands = Object.hasOwn(AREAS, area) && AREAS[area];
  const known = commands && Object.hasOwn(commands, name ?? '');
  const deps = {
    out, err, env, cwd, fetch, json, area, store: given.store ?? authStore({home: env.HOME || env.USERPROFILE}),
    sleep: given.sleep, run: given.run, paths: {...PATHS, ...given.paths},
    note: (text) => err.write(`${redactCliTokens(text)}…\n`),
    async dispatch([other, ...rest]) {
      const {verdict = 'PASS', data = {}, text = []} = await commands[other].run(parse(area, other, rest), deps);
      return {verdict, data, text};
    },
  };
  const finish = (verdict, body, text) => {
    const code = EXIT[verdict];
    if (json) out.write(redactCliTokens(`${JSON.stringify({command: known ? `${area} ${name}` : null, verdict, exit_code: code, ...body}, null, 2)}\n`));
    else if (text.length) (body.error ? err : out).write(redactCliTokens(`${text.join('\n')}\n`));
    return code;
  };

  try {
    const help = args.includes('--help') || args.includes('-h');
    if (known && help && !commands[name].raw) return finish('PASS', {usage: usageOf(area, name)}, [usageOf(area, name), commands[name].about]);
    if (!known) {
      const asked = !area || [area, name].some((word) => ['--help', '-h', 'help'].includes(word)) || (commands && !name);
      if (asked) return finish(area ? 'PASS' : 'INVALID', {usage: usage(area)}, usage(area));
      throw new CliError('INVALID', `Unknown command: ${redact([area, name].filter(Boolean).join(' '))}`, {hint: 'cozy --help lists the commands.'});
    }
    const {verdict, data, text} = await deps.dispatch([name, ...args]);
    return finish(verdict, data, [...text, ...(verdict === 'PASS' ? [] : [verdict])]);
  } catch (error) {
    const {verdict, message, hint, data} = error instanceof CliError ? error : new CliError('INCONCLUSIVE', `Something broke: ${redact(error?.message)}`);
    return finish(verdict, {...data, error: redact(message), ...(hint ? {hint} : {})}, [`${verdict}: ${redact(message)}`, ...(hint ? [hint] : [])]);
  }
}
