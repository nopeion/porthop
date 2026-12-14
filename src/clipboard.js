// Copies text to the system clipboard with the platform's own tool. Best
// effort: resolves false when no tool is available (a server, no display).
import { spawn } from 'node:child_process';
import process from 'node:process';

function commands() {
  if (process.platform === 'win32') return [['clip', []]];
  if (process.platform === 'darwin') return [['pbcopy', []]];
  return [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
}

export function copyToClipboard(text) {
  const candidates = commands();
  return new Promise((resolve) => {
    const attempt = (index) => {
      if (index >= candidates.length) {
        resolve(false);
        return;
      }
      const [command, args] = candidates[index];
      let settled = false;
      const next = (ok) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(true);
        else attempt(index + 1);
      };
      let child;
      try {
        child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      } catch {
        next(false);
        return;
      }
      child.once('error', () => next(false));
      child.once('exit', (code) => next(code === 0));
      child.stdin.once('error', () => {});
      child.stdin.end(text);
    };
    attempt(0);
  });
}
