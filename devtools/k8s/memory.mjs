// What WSL, and so Docker Desktop, may use while somebody works on this project (docs/adr/0029).
// `.wslconfig` is one file for the whole machine: there is no setting per project, so this
// changes it and puts it back, byte for byte.
//
//   pnpm k8s:memory        what is set now
//   pnpm k8s:memory on     12 GB and 6 processors; the file as it was is kept beside it
//   pnpm k8s:memory off    the file as it was
//
// WSL reads the file when it starts. Stopping WSL stops every distribution and every container
// of the machine, so that step is printed and left to the person.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG = join(homedir(), '.wslconfig');
const BACKUP = `${CONFIG}.before-oms`;
const WANTED = { memory: '12GB', processors: '6' };

// latin1: every byte is a character, so what is written back is what was read
const textOf = (path) => (existsSync(path) ? readFileSync(path, 'latin1') : '');
const write = (path, text) => writeFileSync(path, text, 'latin1');

/** The text with our settings in its section [wsl2]; every other line stays as it is. */
function withWanted(text) {
  const ours = new RegExp(`^\\s*(${Object.keys(WANTED).join('|')})\\s*=`, 'i');
  const lines = text.split(/\r?\n/).filter((line) => !ours.test(line));
  if (!lines.some((line) => /^\s*\[wsl2\]/i.test(line))) lines.unshift('[wsl2]');
  const section = lines.findIndex((line) => /^\s*\[wsl2\]/i.test(line));
  lines.splice(section + 1, 0, ...Object.entries(WANTED).map(([key, value]) => `${key}=${value}`));
  return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

function tellHowToApply() {
  console.log(`
To apply it (this stops every WSL distribution and every container of the machine):
  1. quit Docker Desktop
  2. wsl --shutdown
  3. start Docker Desktop; what it has got: docker info --format "{{.NCPU}} {{.MemTotal}}"`);
}

function on() {
  if (existsSync(BACKUP)) return console.log(`Already on: ${BACKUP} exists.`);
  write(BACKUP, textOf(CONFIG));
  write(CONFIG, withWanted(textOf(BACKUP)));
  console.log(`${CONFIG} is changed; as it was: ${BACKUP}`);
  tellHowToApply();
}

function off() {
  if (!existsSync(BACKUP)) return console.log('Already off: there is nothing to put back.');
  if (textOf(CONFIG) !== withWanted(textOf(BACKUP))) {
    console.error(
      `${CONFIG} was edited after "on": compare it with ${BACKUP}, then do it by hand.`,
    );
    process.exit(1);
  }
  write(CONFIG, textOf(BACKUP));
  rmSync(BACKUP);
  console.log(`${CONFIG} is as it was.`);
  tellHowToApply();
}

function show() {
  console.log(`${existsSync(BACKUP) ? 'on' : 'off'}. ${CONFIG}:\n${textOf(CONFIG)}`);
}

const command = { on, off, show }[process.argv[2] ?? 'show'];
if (!command) {
  console.error('usage: memory.mjs [on | off]');
  process.exit(1);
}
command();
