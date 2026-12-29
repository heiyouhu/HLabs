// Staged builds omit maps and their directives. The freshness checker applies
// the same transformation so it can compare either a staged or hot-synced tree.
export function stripSourceMapDirectives(source) {
  // Match the directive comment itself, never whatever follows it on the line:
  // a trailing `[^\r\n]*` also swallowed code placed after a block directive
  // (`/*# sourceMappingURL=x.map */ const keep = 1;`). Line comments may sit
  // after code (`const keep = 1; //# sourceMappingURL=x.map`), and block
  // directives may be inline in either position. Both leave the newline and the
  // surrounding code intact; the freshness checker applies the same function
  // to both sides, so the remaining blank line is compared consistently.
  return source.replace(
    /\/\/[@#]\s*sourceMappingURL=[^\r\n]*|\/\*[@#]\s*sourceMappingURL=[\s\S]*?\*\//g,
    ''
  );
}
