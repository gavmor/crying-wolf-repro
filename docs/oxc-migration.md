# Oxc migration status

The migration is finished: Oxlint and Oxfmt are the only lint and format gates,
and Biome is gone (config, dependency, scripts and pre-commit job). This was a
deliberate cutover, not a parity claim.

What Biome covered and Oxlint/Oxfmt do not:

- Biome's `recommended` lint preset. Oxlint runs its default `correctness`
  category with `--deny-warnings`; the other Biome groups (style, complexity,
  a11y, nursery) are not reproduced rule for rule.
- The `organizeImports` source assist. Nothing sorts imports now.
- Format and lint coverage outside `src` and `tests` — JSON, Markdown and the
  repo-root config files were in Biome's `**` include set and are no longer
  checked by anything.
- `unicorn/no-new-array` stays off: existing intentional length allocations
  trip it.

Commands: `bun run lint` (Oxlint + `oxfmt --check`), `bun run format`
(Oxfmt write), `bun run check` (typecheck + lint + test).
