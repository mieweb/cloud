import { spawn } from 'node:child_process';

// Wait for close even on cancellation so the next step (especially Compose
// teardown) cannot run while the previous command is still starting services.
export function run(label, command, args, { signal, timeout = 120_000, ...options } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command, args, { ...options, detached: group, stdio: ['ignore', 'pipe', 'ignore'] });
    // On POSIX include children such as the docker compose CLI plugin.
    function kill(name) {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, name);
        else child.kill(name);
      } catch (error) {
        if (error.code !== 'ESRCH') reject(new Error(`Could not stop ${label}`));
      }
    }
    let escalation;
    function cancel() {
      kill('SIGTERM');
      escalation = setTimeout(() => kill('SIGKILL'), 1500);
    }
    stop.addEventListener('abort', cancel, { once: true });
    let stdout = '';
    let failure;
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.on('error', (error) => { failure = error.code; });
    child.once('close', (code, killedBy) => {
      stop.removeEventListener('abort', cancel);
      clearTimeout(escalation);
      // SDK diagnostics may include connection details. Return only the stage and status.
      if (stop.aborted) reject(new Error(`${label} ${signal?.aborted ? 'cancelled' : 'timed out'}`));
      else if (failure || code !== 0) reject(new Error(`${label} failed (${failure ?? killedBy ?? code})`));
      else resolve(stdout.trim());
    });
  });
}
