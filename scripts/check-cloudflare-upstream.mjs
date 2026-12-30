// Compare two resolutions of the same adapter fixture. Download declarations into a
// temporary prefix so a new major can be evaluated without touching the workspace.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { loadContract, memberStatuses } from './cloudflare-contract.mjs';

// An overload can change while the driver remains in the same compatibility category.
function signatures({ checker, source, drivers }) {
  const references = new Map();
  for (const driver of drivers) {
    // Both Surface<Reference, Driver> and Options<Reference, Driver> put the native type first.
    const node = driver.valueDeclaration.type.typeArguments?.[0];
    if (!node) throw new Error('No Cloudflare reference type for ' + driver.name);
    references.set(node.getText(source), checker.getTypeFromTypeNode(node));
  }
  // Method signatures often refer to a named type without expanding its fields.
  for (const name of [
    'ExportedHandler', 'CloudflareAccessContext', 'Tracing', 'Span',
    'D1Result', 'D1Meta',
    'R2Range', 'R2Conditional', 'R2HTTPMetadata', 'R2Checksums', 'R2StringChecksums',
    'KVNamespacePutOptions', 'KVNamespaceGetWithMetadataResult',
    'QueueSendOptions', 'QueueSendBatchOptions', 'QueueRetryOptions',
    'DurableObjectListOptions', 'DurableObjectAbortOptions',
    'VectorizeQueryOptions', 'VectorizeVector', 'AiWebSearchRequest',
  ]) {
    const symbol = checker.resolveName(name, source, ts.SymbolFlags.Type, false);
    if (symbol) references.set(name, checker.getDeclaredTypeOfSymbol(symbol));
  }
  const result = new Map();
  for (const [name, type] of references) {
    // getProperties() only includes members shared by every union variant.
    if (type.isUnion()) {
      result.set(name, checker.typeToString(type, source,
        ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias));
      continue;
    }
    for (const member of type.getProperties()) {
      const info = checker.getTypeOfSymbolAtLocation(member, source);
      const optional = member.flags & ts.SymbolFlags.Optional ? 'optional ' : '';
      const readonly = member.declarations?.some((d) =>
        ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly);
      const key = name + '.' + member.name;
      const modifiers = (readonly ? 'readonly ' : '') + optional;
      // Optional handlers include undefined, and their alias can hide a changed signature.
      const calls = checker.getNonNullableType(info).getCallSignatures();
      if (calls.length) {
        // Keep null and undefined outside the call signature so they cannot be
        // mistaken for return types. Sort them independently of declaration order.
        const alternatives = info.isUnion() ? info.types
          .filter((part) => part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
          .map((part) => checker.typeToString(part)).sort().join(' | ') : '';
        // Only list the affected overloads. A full KV method may span several screens.
        calls.forEach((call, index) => {
          const signature = checker.signatureToString(call, source, ts.TypeFormatFlags.NoTruncation);
          const suffix = calls.length > 1 ? ' (overload ' + (index + 1) + ')' : '';
          const property = alternatives ? '{ ' + signature + ' } | ' + alternatives : signature;
          result.set(key + suffix, modifiers + property);
        });
      } else {
        result.set(key, modifiers + checker.typeToString(info, source, ts.TypeFormatFlags.NoTruncation));
      }
    }
  }
  return result;
}

function statuses(contract) {
  const result = new Map();
  for (const [driver, members] of memberStatuses(contract)) {
    for (const [member, status] of members) result.set(driver + ' · ' + member, status);
  }
  return result;
}

function diff(before, after) {
  const lines = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (before.get(key) === after.get(key)) continue;
    if (before.has(key)) lines.push('- ' + key + ': ' + before.get(key));
    if (after.has(key)) lines.push('+ ' + key + ': ' + after.get(key));
  }
  return lines;
}

// Keep untrusted declarations inside code fences, including multiline diagnostics.
function section(title, lines) {
  if (!lines.length) return '';
  const content = lines.map((line) => line.replaceAll('`', 'ˋ').replace(/[\r\n]+/g, ' ')).join('\n');
  return '### ' + title + '\n\n```diff\n' + content + '\n```';
}

export function compareContracts(pinned, latest, runUrl) {
  if (pinned.diagnostics) throw new Error(pinned.diagnostics.join('\n'));
  const changes = latest.diagnostics
    ? section('The published types no longer compile with the fixture', latest.diagnostics)
    : [
        section('Cloudflare declarations', diff(signatures(pinned), signatures(latest))),
        section('Adapter compatibility', diff(statuses(pinned), statuses(latest))),
      ].filter(Boolean).join('\n\n');
  if (!changes) return '';

  // Leave room for GitHub's issue body limit and any maintainer notes. Retain the
  // full diff's identity even when the last changed member falls outside the preview.
  const preview = changes.length > 48000
    ? changes.slice(0, 48000).split('\n').slice(0, -1).join('\n') +
      '\n```\n\nPreview truncated. Full diff SHA-256 `' + createHash('sha256').update(changes).digest('hex') + '`.'
    : changes;
  return [
    'Review changes to `@cloudflare/workers-types` from `' + pinned.version + '` (locked) to `' +
      latest.version + '` (published).',
    'Run `pnpm check:cloudflare-upstream` to compare with the latest release. ' +
      'Check affected adapters before updating the dependency or the reviewed type map.',
    ...(runUrl ? ['[Comparison run](' + runUrl + ')'] : []),
    '<!-- contract-diff -->',
    preview,
  ].join('\n\n') + '\n';
}

// npm is a batch file on Windows. Only constant arguments go through cmd.exe.
// Keep the temporary path in cwd even when it contains spaces or shell metacharacters.
export function installCommand(platform) {
  const args = [
    'install', '--prefix', '.', '--ignore-scripts', '--no-save', '--no-package-lock',
    '--no-fund', '--no-audit', '--prefer-online', '--registry=https://registry.npmjs.org/',
    '@cloudflare/workers-types@latest',
  ];
  if (platform === 'win32') return ['cmd.exe', ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')]];
  return ['npm', args];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Usage: pnpm check:cloudflare-upstream [report.md]');
  const pinned = loadContract();
  if (pinned.diagnostics) throw new Error(pinned.diagnostics.join('\n'));
  const dir = mkdtempSync(join(tmpdir(), 'workers-types-'));
  try {
    const [command, args] = installCommand(process.platform);
    execFileSync(command, args, { cwd: dir, stdio: 'inherit' });
    const latest = loadContract(join(dir, 'node_modules/@cloudflare/workers-types'));
    const report = compareContracts(pinned, latest, process.env.CONTRACT_RUN_URL);
    if (output) writeFileSync(output, report);
    console.log(report || 'No contract changes between ' + pinned.version + ' and ' + latest.version + '.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
