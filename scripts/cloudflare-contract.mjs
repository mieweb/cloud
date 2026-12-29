// Resolve the same fixture with either the installed Workers types or an isolated candidate.
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';

export function loadContract(typesRoot = 'node_modules/@cloudflare/workers-types') {
  const file = resolve('packages/cloud-adapters/contract/cloudflare.ts');
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  if (config.error) throw new Error(config.error.messageText);
  const { options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const { version } = JSON.parse(readFileSync(resolve(typesRoot, 'package.json'), 'utf8'));
  const declarations = resolve(typesRoot, 'index.d.ts');
  // Explicitly replace the ambient package so the two versions cannot merge.
  options.types = options.types.filter((name) => name !== '@cloudflare/workers-types');
  const program = ts.createProgram([file, declarations], options);
  if (!program.getSourceFile(declarations)) {
    return { version, diagnostics: ['Missing @cloudflare/workers-types/index.d.ts'] };
  }
  const diagnostics = [...errors, ...ts.getPreEmitDiagnostics(program)];
  if (diagnostics.length) {
    // TypeScript uses forward slashes even on Windows. Keep the random install
    // directory out of file locations and paths embedded in diagnostic messages.
    const root = resolve(typesRoot).split(sep).join('/') + '/';
    const display = (text) => text.replaceAll(root, '@cloudflare/workers-types/');
    const messages = diagnostics.map((d) => {
      const message = 'TS' + d.code + ' ' + display(ts.flattenDiagnosticMessageText(d.messageText, ' '));
      if (!d.file || d.start === undefined) return message;
      const path = d.file.fileName.startsWith(root) ? display(d.file.fileName)
        : relative(process.cwd(), d.file.fileName);
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
      return path + ':' + (line + 1) + ':' + (character + 1) + ' ' + message;
    });
    return { version, diagnostics: [...new Set(messages)].sort() };
  }

  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const contract = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
    .find((symbol) => symbol.name === 'AdapterContract');
  const drivers = checker.getDeclaredTypeOfSymbol(contract).getProperties();
  if (!drivers.length) throw new Error('No adapter types to compare');
  return { version, source, checker, drivers };
}

export function memberStatuses({ drivers, checker, source }) {
  const rows = new Map();
  for (const driver of drivers) {
    const members = checker.getTypeOfSymbolAtLocation(driver, source).getProperties();
    if (!members.length) throw new Error('Empty contract for ' + driver.name);
    const statuses = new Map();
    for (const member of members) {
      const status = checker.getTypeOfSymbolAtLocation(member, source);
      if (!status.isStringLiteral()) {
        throw new Error('Unresolved contract for ' + driver.name + '.' + member.name);
      }
      statuses.set(member.name, status.value);
    }
    rows.set(driver.name, statuses);
  }
  return rows;
}
