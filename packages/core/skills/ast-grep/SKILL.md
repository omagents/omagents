---
name: ast-grep
description: "Use when syntax-tree code search or reviewed structural rewriting requires an installed ast-grep (sg) CLI; fall back to grep for search only."
---

# ast-grep: Structural Search and Rewrite

Use ast-grep only when syntax structure matters: matching calls with particular arguments, finding syntactic blocks, or rewriting an AST pattern. Use ordinary text search for literals and LSP/codegraph for definitions, references, and symbol semantics.

## Installed-tool probe

Probe the actual installed binary and inspect its identity:

```bash
command -v sg
sg --version
```

Proceed only when `sg --version` succeeds **and identifies ast-grep**. A successful command alone is insufficient: some systems provide an unrelated `sg` executable. Do not substitute `npx`, download a package, or infer installation from a lockfile. If ast-grep is absent or `sg` names another tool, use grep for search only or ask the user to install ast-grep; do not perform a would-be structural rewrite with regex.

## Structural search

```bash
sg run --pattern 'console.log($$$)' --lang javascript <paths...>
sg run --pattern 'def $NAME($$$):' --lang python <paths...>
sg run --pattern 'if ($COND) { return $VAL }' --lang typescript <paths...>
```

Use `--lang` when extension detection is ambiguous. `$NAME` binds one AST node and `$$$` matches a variable sequence; confirm pattern syntax against `sg run --help` on the installed version. Inspect matches before treating them as semantic references—structural matching does not resolve symbols.

## Previewed rewrite

Always run the rewrite without an apply flag first and review the complete diff:

```bash
# Preview only
sg run --pattern 'console.log($$$)' --rewrite 'logger.info($$$)' --lang javascript <paths...>

# Apply only after reviewing the preview and confirming the change is authorized
sg run --pattern 'console.log($$$)' --rewrite 'logger.info($$$)' --lang javascript --update-all <paths...>
```

After applying, inspect the source diff and run focused tests plus the relevant project test/lint checks. Do not rewrite generated files, dependencies, or unrelated matches merely because they share the pattern.

## Search-only grep fallback

```bash
grep -RIn --include='*.js' --include='*.ts' 'console\.log(' <paths...>
grep -RIn --include='*.py' 'def .*(' <paths...>
```

Grep can match comments and strings and cannot establish AST equivalence. It is a discovery fallback, never a structural rewrite fallback.

## Scope guard

- Need a definition, references, rename, or type-aware answer → use native LSP or codegraph first.
- Need a syntax-shaped match or rewrite → use the probed ast-grep binary.
- Need only literal text, or ast-grep is unavailable → use grep for search and stop before rewriting.
