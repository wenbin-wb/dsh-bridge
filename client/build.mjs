// dsh-bridge 客户端打包：client/index.js → client/client.js
import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(sourceDir, '..');
const outputPath = resolve(packageRoot, 'client/client.js');

/**
 * 构建客户端 bundle 文本（不落盘）。
 *
 * 供 build.mjs 命令行入口与同步性测试共用，确保“测试里怎么比对”和
 * “实际打包”永远是同一份实现，避免两套构建逻辑漂移。
 */
export async function buildClientBundle({ minify = process.env.NODE_ENV === 'production' } = {}) {
  // loaderId 必须与 package.json 的 name 一致（DSH 用它来验证 bundle 注册）
  const loaderId = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).name;

  const result = await build({
    entryPoints: [resolve(sourceDir, 'index.js')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome100'],
    external: ['react', 'react/jsx-runtime'],
    write: false,
    minify,
    legalComments: 'none',
  });

  const bundled = result.outputFiles?.[0]?.text;
  if (!bundled) throw new Error('esbuild did not produce a client bundle');

  return `window.__ModuleLoader__.load({
  id: ${JSON.stringify(loaderId)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");
${bundled}
    return module.exports;
  }
});
`;
}

export async function writeClientBundle(options = {}) {
  const wrapped = await buildClientBundle(options);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, wrapped, 'utf8');
  return outputPath;
}

const isCli = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isCli) {
  const written = await writeClientBundle();
  console.log(`Wrote ${written}`);
}
