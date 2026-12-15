# Public documentation

- Ground API/support claims in the package README, exported types and current
  tests. Distinguish tested combinations from inferred compatibility.
- Check transport and backend requirements against the library contracts before
  describing recovery, authentication or compatibility guarantees.
- Executable snippets come from `apps/website/recipes/` (repo root), not duplicate
  inline implementations. Preserve useful no-JavaScript setup instructions.
- After changing Playwright, refresh the compatibility guide's browser engine
  versions from the matching release notes once the browser suites pass. Recheck
  version-specific restrictions or clearly label them as historical observations.
