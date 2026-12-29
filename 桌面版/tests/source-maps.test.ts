import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

test('stripSourceMapDirectives removes line, legacy and block directives including CRLF', async () => {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'source-maps.mjs')).href;
  const mod = (await import(href)) as { stripSourceMapDirectives: (s: string) => string };
  const input = [
    'const a = 1;',
    '//# sourceMappingURL=a.js.map',
    '//@ sourceMappingURL=a-legacy.js.map',
    '/*# sourceMappingURL=a-inline.js.map */',
    'const b = 2; // keep code\r\n//# sourceMappingURL=crlf.map\r\nconst c = 3;',
  ].join('\n');
  const cleaned = mod.stripSourceMapDirectives(input);
  assert.equal(cleaned.includes('sourceMappingURL'), false);
  assert.equal(cleaned.includes('const a = 1;'), true);
  assert.equal(cleaned.includes('const b = 2; // keep code'), true);
  assert.equal(cleaned.includes('const c = 3;'), true);
});

test('stripSourceMapDirectives leaves code on the same line as an inline directive', async () => {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'source-maps.mjs')).href;
  const mod = (await import(href)) as { stripSourceMapDirectives: (s: string) => string };
  const shapes = [
    '/*# sourceMappingURL=leading-block.js.map */ const keep = 1;',
    'const keep = 2; /*# sourceMappingURL=trailing-block.js.map */',
    'const keep = 3; //# sourceMappingURL=trailing-line.js.map\nconst next = 4;',
    '/*@ sourceMappingURL=legacy-block.js.map */const keep = 5;',
  ];
  for (const shape of shapes) {
    const cleaned = mod.stripSourceMapDirectives(shape);
    assert.equal(cleaned.includes('sourceMappingURL'), false, `${shape} must lose its directive`);
    assert.match(cleaned, /const keep = \d;/, "code on the directive's line must survive");
    if (shape.includes('const next = 4;')) {
      assert.equal(cleaned.includes('const next = 4;'), true, 'the following line must survive');
    }
  }
});
