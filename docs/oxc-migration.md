# Oxc migration status

This is a staged migration, not a claim of Biome parity. Biome remains the gate for its recommended lint rules, formatting and import organization until those policies have been compared and replaced. Oxlint's default correctness rules and Oxfmt are additional checks on `src` and `tests`; the formatter config was generated from Biome. `unicorn/no-new-array` is disabled because existing intentional length allocations trigger it. Oxfmt package sorting is disabled, and `data` is ignored. Other files remain covered by Biome, not Oxfmt. No equivalence of import organization or lint rule sets is asserted.

Use `bun run lint:oxc` and `bun run format:check` to run the new checks; `bun run lint` runs both after the existing Biome check. `bun run format` still uses Biome. Before removing Biome, inventory and map its effective rules, assess non-source format coverage and import assists, and compare representative diagnostics and formatter output.
