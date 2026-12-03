#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// If full vite CLI is installed in node_modules/.bin/vite, delegate directly
const viteBin = path.join(ROOT, 'node_modules', '.bin', 'vite');
if (fs.existsSync(viteBin)) {
  const res = spawnSync(viteBin, ['build'], { cwd: ROOT, stdio: 'inherit' });
  process.exit(res.status ?? 0);
}

// Parse vite.config.ts settings (base, publicDir, outDir, assetsDir)
const viteConfigSrc = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
const baseMatch = viteConfigSrc.match(/base\s*:\s*['"]([^'"]+)['"]/);
const BASE = baseMatch ? baseMatch[1] : './';
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');
const ASSETS_SUBDIR = 'assets';
const DIST_ASSETS = path.join(DIST_DIR, ASSETS_SUBDIR);

const THREE_PKG_DIR = path.join(ROOT, 'node_modules', 'three');
const THREE_MIN_SRC = path.join(THREE_PKG_DIR, 'build', 'three.module.min.js');
const THREE_JSM_DIR = path.join(THREE_PKG_DIR, 'examples', 'jsm');
const SRC_DIR = path.join(ROOT, 'src');

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function shortHash(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
}

function toPosixRel(fromFile, toFile) {
  let rel = path.posix.relative(
    path.dirname(fromFile).split(path.sep).join('/'),
    toFile.split(path.sep).join('/')
  );
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

function resolveLocalFile(fromFile, spec) {
  const baseTarget = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    baseTarget,
    baseTarget + '.ts',
    baseTarget + '.js',
    baseTarget.replace(/\.js$/, '.ts'),
    path.join(baseTarget, 'index.ts'),
    path.join(baseTarget, 'index.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  throw new Error(`Cannot resolve import "${spec}" from ${fromFile}`);
}

function getOutputFileForSource(absSrcFile) {
  if (absSrcFile === THREE_MIN_SRC) {
    return path.join(DIST_ASSETS, 'vendor', 'three.module.min.js');
  }
  if (absSrcFile.startsWith(THREE_JSM_DIR + path.sep)) {
    const rel = path.relative(THREE_JSM_DIR, absSrcFile);
    return path.join(DIST_ASSETS, 'vendor', 'jsm', rel);
  }
  if (absSrcFile.startsWith(SRC_DIR + path.sep)) {
    const rel = path.relative(SRC_DIR, absSrcFile).replace(/\.ts$/, '.js');
    return path.join(DIST_ASSETS, 'app', rel);
  }
  throw new Error(`Unexpected module path outside src/ and three/: ${absSrcFile}`);
}

const visited = new Set();
const cssBundles = [];

function processModule(absSrcFile) {
  if (visited.has(absSrcFile)) return;
  visited.add(absSrcFile);

  const outFile = getOutputFileForSource(absSrcFile);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  if (absSrcFile === THREE_MIN_SRC) {
    fs.copyFileSync(THREE_MIN_SRC, outFile);
    return;
  }

  const rawCode = fs.readFileSync(absSrcFile, 'utf8');
  const isTs = absSrcFile.endsWith('.ts');

  // First transpile TypeScript -> ES2022 JS so type-only imports are cleanly erased
  const jsCode = isTs
    ? ts.transpileModule(rawCode, {
        fileName: absSrcFile,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          isolatedModules: true,
          importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
        },
      }).outputText
    : rawCode;

  const sf = ts.createSourceFile(outFile, jsCode, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const childDeps = [];

  function resolveAndRewriteSpecifier(spec) {
    if (spec.endsWith('.css')) {
      const cssFile = path.resolve(path.dirname(absSrcFile), spec);
      if (fs.existsSync(cssFile) && !cssBundles.includes(cssFile)) {
        cssBundles.push(cssFile);
      }
      return null; // Strip CSS import from JS
    }
    let targetSrc;
    if (spec === 'three') {
      targetSrc = THREE_MIN_SRC;
    } else if (spec.startsWith('three/addons/')) {
      const sub = spec.slice('three/addons/'.length);
      targetSrc = resolveLocalFile(path.join(THREE_JSM_DIR, '_virtual.js'), './' + sub);
    } else if (spec.startsWith('three/examples/jsm/')) {
      const sub = spec.slice('three/examples/jsm/'.length);
      targetSrc = resolveLocalFile(path.join(THREE_JSM_DIR, '_virtual.js'), './' + sub);
    } else if (spec.startsWith('./') || spec.startsWith('../')) {
      targetSrc = resolveLocalFile(absSrcFile, spec);
    } else {
      throw new Error(`Unsupported bare module specifier "${spec}" in ${absSrcFile}`);
    }
    childDeps.push(targetSrc);
    const targetOut = getOutputFileForSource(targetSrc);
    return toPosixRel(outFile, targetOut);
  }

  const transformer = (context) => {
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const rewritten = resolveAndRewriteSpecifier(node.moduleSpecifier.text);
        if (rewritten === null) {
          return undefined;
        }
        return ts.factory.updateImportDeclaration(
          node,
          node.modifiers,
          node.importClause,
          ts.factory.createStringLiteral(rewritten),
          node.attributes
        );
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const rewritten = resolveAndRewriteSpecifier(node.moduleSpecifier.text);
        if (rewritten === null) {
          return undefined;
        }
        return ts.factory.updateExportDeclaration(
          node,
          node.modifiers,
          node.isTypeOnly,
          node.exportClause,
          ts.factory.createStringLiteral(rewritten),
          node.attributes
        );
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const rewritten = resolveAndRewriteSpecifier(node.arguments[0].text);
        if (rewritten !== null) {
          return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, [
            ts.factory.createStringLiteral(rewritten),
          ]);
        }
      }
      return ts.visitEachChild(node, visit, context);
    };
    return (rootNode) => ts.visitNode(rootNode, visit);
  };

  const result = ts.transform(sf, [transformer]);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed, removeComments: true });
  const printed = printer.printFile(result.transformed[0]);
  result.dispose();

  fs.writeFileSync(outFile, printed, 'utf8');

  for (const dep of childDeps) {
    processModule(dep);
  }
}

console.log(`Building production bundle (base: "${BASE}")...`);
fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_ASSETS, { recursive: true });

// 1. Copy public/ -> dist/
copyDirRecursive(PUBLIC_DIR, DIST_DIR);

// 2. Process entry module src/main.ts and all transitive dependencies
const entryTs = path.join(SRC_DIR, 'main.ts');
processModule(entryTs);

// 3. Also check index.html for CSS links + rewrite entry HTML cleanly
let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const htmlCssMatch = html.match(/<link[^>]+href=["']\/?src\/style\.css["'][^>]*>/i);
const defaultStylePath = path.join(SRC_DIR, 'style.css');
if (fs.existsSync(defaultStylePath) && !cssBundles.includes(defaultStylePath)) {
  cssBundles.unshift(defaultStylePath);
}

let combinedCss = '';
for (const cssFile of cssBundles) {
  combinedCss += fs.readFileSync(cssFile, 'utf8') + '\n';
}
const cssHash = shortHash(combinedCss);
const cssFileName = `style-${cssHash}.css`;
fs.writeFileSync(path.join(DIST_ASSETS, cssFileName), combinedCss, 'utf8');

const normBase = BASE.endsWith('/') ? BASE : BASE + '/';
const cssHref = `${normBase}${ASSETS_SUBDIR}/${cssFileName}`;
const entryScriptSrc = `${normBase}${ASSETS_SUBDIR}/app/main.js`;
const preloadThreeHref = `${normBase}${ASSETS_SUBDIR}/vendor/three.module.min.js`;

if (htmlCssMatch) {
  html = html.replace(htmlCssMatch[0], `<link rel="stylesheet" href="${cssHref}" />`);
} else {
  html = html.replace('</head>', `  <link rel="stylesheet" href="${cssHref}" />\n  </head>`);
}

html = html.replace(
  /<script[^>]+src=["']\/?src\/main\.ts["'][^>]*><\/script>/i,
  `<link rel="modulepreload" href="${preloadThreeHref}" />\n    <script type="module" src="${entryScriptSrc}"></script>`
);

fs.writeFileSync(path.join(DIST_DIR, 'index.html'), html, 'utf8');
// Add .nojekyll for GitHub Pages clean static asset serving
fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '', 'utf8');

console.log(`Build complete! Processed ${visited.size} ES modules into dist/.`);
