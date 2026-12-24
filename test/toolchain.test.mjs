import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execPath } from 'node:process'
import { test } from 'node:test'
import ts from 'typescript'

test('Yarn exposes the TypeScript 7 CLI and the compatible TypeScript 6 API', () => {
  const compiler = JSON.parse(readFileSync('node_modules/@typescript/native/package.json', 'utf8'))
  assert.equal(compiler.name, 'typescript')
  assert.match(compiler.version, /^7\./)
  const cli = join('node_modules/@typescript/native', compiler.bin.tsc)
  const output = execFileSync(execPath, [cli, '--version'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(output.trim(), 'Version ' + compiler.version)
  assert.match(ts.version, /^6\./)
  assert.match(ts.transpileModule('const version: number = 6', {}).outputText, /version = 6/)
})

test('the npm reader dependencies supply all declarations imported by zotero-types', () => {
  // Resolve from the actual package directory. With the pnpm linker its dependencies are private.
  const reader = realpathSync('node_modules/zotero-types/types/reader')
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler }
  for (const file of ['pdf/pdfjs.d.ts', 'dom/epub/epubjs.d.ts']) {
    const from = join(reader, file)
    const imports = ts.preProcessFile(readFileSync(from, 'utf8')).importedFiles
    assert.ok(imports.length, 'no imports found in ' + file)
    for (const { fileName } of imports) {
      const { resolvedModule } = ts.resolveModuleName(fileName, from, options, ts.sys)
      assert.equal(resolvedModule?.extension, ts.Extension.Dts, fileName)
    }
  }
})
