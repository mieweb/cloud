// npm is a batch file on Windows. Only constant arguments go through cmd.exe.
// Keep the temporary path in cwd even when it contains spaces or shell metacharacters.
export function installCommand(platform, watch = 'contract') {
  const args = [
    'install', '--prefix', '.', '--ignore-scripts', '--no-save', '--no-package-lock',
    '--no-fund', '--no-audit', '--prefer-online', '--registry=https://registry.npmjs.org/',
    watch === 'runtime' ? 'wrangler@latest' : '@cloudflare/workers-types@latest',
  ];
  if (platform === 'win32') return ['cmd.exe', ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')]];
  return ['npm', args];
}
