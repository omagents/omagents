---
name: lsp-guide
description: "Guide Pi agents to the right code intelligence tool: codegraph MCP, grep, find/ls, ast-grep, or project diagnostics. Pi has no native LSP tool."
---

# Pi Code Intelligence Guide

Choose tools from the current Pi session's actual tool catalog. Pi 1.10.0 has no native LSP tool and does not read another host's LSP configuration or feature flags. Use codegraph, built-in search, and project-native checks.

## Decision Tree

```text
What do you need?
│
├─ Definition / reference / hover / symbol / rename
│  └─ Use `mcp__codegraph__codegraph_explore`, `grep`, and `read`
│
├─ Call path / impact radius / blast radius
│  └─ Use `mcp__codegraph__codegraph_explore`
│     Supply relevant symbol/file terms and an absolute project path when required.
│
├─ Precise text or regex search
│  └─ Use built-in `grep`
│
├─ File discovery
│  └─ Use built-in `find` or `ls`
│
├─ AST pattern matching or structural rewrite
│  └─ Use the `ast-grep` skill when available; otherwise use `grep`
│
└─ Diagnostics (errors/warnings)
   └─ Run the project's typechecker, linter, or tests through `bash`
```

## Tool Selection Rules

- **No native LSP:** Pi does not expose an `lsp` tool. Do not fabricate operation names, install a language server expecting Pi to attach, or set another host's environment variables.
- **Codegraph:** preferred for architecture, symbol relationships, call paths, and change blast radius. Its Pi MCP name is `mcp__codegraph__codegraph_explore`.
- **Search:** `grep` is faster for simple text; `find` and `ls` are the right file-listing tools.
- **AST-aware changes:** use `ast-grep` for structural patterns across supported languages.
- **Project-wide diagnostics:** the project's own typechecker/linter/test command is the reliable check and often the best authoritative one.

## Language Servers

Pi does not attach language servers. If a project already ships one, drive it through `bash` only when that is the project's documented workflow; do not assume editor integration. Common server choices include TypeScript/JavaScript (`typescript`), Python (`pyright`), Rust (`rust-analyzer`), Go (`gopls`), Java (`jdtls`), C/C++ (`clangd`), C# (`csharp`), Swift (`sourcekit-lsp`), and YAML (`yaml-ls`). Their presence in this list does not prove they are installed.

## When Not to Use Codegraph

- Quick text search: use `grep`.
- File discovery: use `find` or `ls`.
- Simple single-file reads: use `read`.
- Cross-language structural patterns: use `ast-grep`.
- Large refactors: use the `refactor` skill and its verified loop queue.
- Codegraph unavailable: fall back to `grep` plus project-native diagnostics; do not stop.

## Verification Tips

- After a rename or structural edit, run the affected tests and the project's typechecker/linter.
- Prefer search for small questions; codegraph is most valuable for cross-file relationships.
- Do not edit configuration or set flags for a different host to make an LSP tool appear.