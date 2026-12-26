import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const limit = 200;
const sourceExtensions = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);
const ignoredDirectories = new Set(['.git', '.expo', '.next', 'android', 'ios', 'node_modules', 'dist', 'build', 'coverage']);
const ignoredFiles = new Set(['package-lock.json']);

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return ignoredDirectories.has(entry.name) ? [] : walk(path.join(directory, entry.name));
    const filePath = path.join(directory, entry.name);
    return ignoredFiles.has(entry.name) || !sourceExtensions.has(path.extname(entry.name)) ? [] : [filePath];
  });
}

const oversized = walk(root).map((filePath) => ({
  filePath,
  lines: fs.readFileSync(filePath, 'utf8').split(/\r?\n/).length - 1,
})).filter(({ lines }) => lines > limit).sort((a, b) => b.lines - a.lines);

if (oversized.length === 0) {
  console.log(`Source-file size check passed: no source file exceeds ${limit} lines.`);
  process.exit(0);
}

console.log(`Source files exceeding the ${limit}-line default (${oversized.length}):`);
for (const { filePath, lines } of oversized) console.log(`${String(lines).padStart(5)} ${path.relative(root, filePath)}`);
console.log('\nThese are review targets, not automatic deletion candidates. Split by responsibility and document cohesive exceptions.');
if (process.argv.includes('--check')) process.exitCode = 1;
