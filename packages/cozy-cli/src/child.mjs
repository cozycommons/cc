import {spawn} from 'node:child_process';

const KEEP = 32 * 1024 * 1024;

// Runs a program without a shell. What it prints is kept, and shown as it comes when `show` says where.
export const run = (command, args, {cwd, env, show = {}} = {}) => new Promise((resolve) => {
  const child = spawn(command, args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
  const kept = {stdout: '', stderr: ''};
  for (const name of ['stdout', 'stderr']) {
    child[name].setEncoding('utf8');
    child[name].on('data', (text) => {
      if (kept[name].length < KEEP) kept[name] += text;
      show[name]?.write(text);
    });
  }
  child.once('error', (error) => resolve({status: null, missing: error.code === 'ENOENT', ...kept}));
  child.once('close', (status) => resolve({status, missing: false, ...kept}));
});
