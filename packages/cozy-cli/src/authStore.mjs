import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {CliError} from './result.mjs';

const SERVICE = 'dev.cozycommons.cozy-cli';
const unavailable = () => new CliError('AUTH_ERROR', 'Cannot read the saved login. Unlock the keychain or run cozy auth login.');

export function authStore({home = homedir(), platform = process.platform, execute = spawnSync} = {}) {
  const dir = join(home, '.config', 'cozy');
  const file = join(dir, 'credentials.json');
  const security = (args, input) => {
    const result = execute('/usr/bin/security', args, {encoding: 'utf8', input, timeout: 5000});
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const find = id => security(['find-generic-password', '-a', id, '-s', SERVICE, '-w']);
  const forget = id => {
    if (id && platform === 'darwin') security(['delete-generic-password', '-a', id, '-s', SERVICE]);
  };
  function record() {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || (platform !== 'win32' && (stat.mode & 0o077))) throw unavailable();
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw unavailable();
    }
  }
  function previousKeychain() {
    try {
      return record()?.keychain;
    } catch {
      return null;
    }
  }
  return {
    load() {
      const data = record();
      if (!data) return null;
      if (!data.keychain) return data;
      const token = platform === 'darwin' && find(data.keychain);
      if (!token) throw unavailable();
      const {keychain: _keychain, ...details} = data;
      return {...details, token};
    },
    save({token, ...details}) {
      if (!/^czc_[\w-]{43}$/.test(token)) throw new CliError('AUTH_ERROR', 'Invalid key from the sign-in service.');
      mkdirSync(dir, {recursive: true, mode: 0o700});
      if (!lstatSync(dir).isDirectory()) throw unavailable();
      if (platform !== 'win32') chmodSync(dir, 0o700);
      const previous = previousKeychain();
      const id = randomUUID();
      const temp = join(dir, id + '.tmp');
      let saved = false;
      if (platform === 'darwin') {
        // Interactive mode keeps the key out of the process argument list.
        const result = security(['-i'], `add-generic-password -a ${id} -s ${SERVICE} -w ${token}\n`);
        saved = result !== null && find(id) === token;
        if (!saved) forget(id);
      }
      try {
        writeFileSync(temp, JSON.stringify({...details, ...(saved ? {keychain: id} : {token})}), {mode: 0o600, flag: 'wx'});
        renameSync(temp, file);
      } catch {
        if (saved) forget(id);
        throw new CliError('AUTH_ERROR', 'Could not save the CLI key. Revoke it on your account page.');
      } finally {
        rmSync(temp, {force: true});
      }
      forget(previous);
      return saved ? 'keychain' : 'file';
    },
    clear() {
      forget(previousKeychain());
      rmSync(file, {force: true});
    },
  };
}
