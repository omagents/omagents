---
name: agents-python-tools
description: "Use when choosing between the persistent OmAgents base Python environment and an isolated project overlay, or when an explicit Python-library workflow needs project dependencies. Not for surgical Office structure or formatting edits that officecli supports."
---

# Agent Python Environments

| Dependency role | Environment | Management CLI |
|---|---|---|
| Tool used by the agent to complete a task | `~/.venvs/omagents` (persistent base) | `base-venv.js` |
| Dependency declared or required by the current project | `<project-root>/.omagents/venv` (project overlay) | `project-venv.js` |

If both roles apply, manage both environments independently. Project build, test, release, and CI configuration must still declare the project's complete dependencies. Never install agent-only tools into system Python, a project environment, or `pipx`; never treat the base as a source of undeclared project dependencies.

## Base environment

Use the deterministic CLI; it wraps `ensureBaseEnvironment`, creates a missing base, reuses a healthy one, and installs only missing core packages. Do not manually construct or reconstruct the venv.

```bash
# Create or reuse the base; print status and its absolute interpreter
node <omagents-core>/hooks/base-venv.js ensure

# Print only the absolute base interpreter (safe for command substitution)
node <omagents-core>/hooks/base-venv.js python

# Install an agent-only tool, then run with the base interpreter
node <omagents-core>/hooks/base-venv.js pip -- install <agent-tool>
node <omagents-core>/hooks/base-venv.js run -- -c "import <agent_tool>"
node <omagents-core>/hooks/base-venv.js run -- script.py
```

The CLI uses the absolute base interpreter and removes inherited `OMAGENTS_PROJECT_ONLY`; base `pip` and `run` therefore never operate in project-only mode. Use `<base-venv>/bin/<script>` on macOS/Linux or `<base-venv>/Scripts/<script>.exe` on Windows for base console scripts. Prefer the CLI or `<python>` over an activated environment.

Only `jinja2` is provisioned automatically. Other agent tools are installed on-demand after their import/probe fails. The base persists across sessions; do not delete or recreate a broken environment automatically—report the failure and repair it only with explicit confirmation.

## Project overlay

Create the overlay only when a project dependency is needed. An existing project `.venv` is left untouched.

```bash
node <omagents-core>/hooks/project-venv.js ensure --root <project-root>
node <omagents-core>/hooks/project-venv.js python --root <project-root>
node <omagents-core>/hooks/project-venv.js pip --root <project-root> -- install -r requirements.txt
node <omagents-core>/hooks/project-venv.js pip --root <project-root> -- install -e .
node <omagents-core>/hooks/project-venv.js run --root <project-root> -- script.py
```

**Do not run pip directly in a project overlay.** `project-venv.js pip` sets `OMAGENTS_PROJECT_ONLY=1`, disabling base imports so pip installs every declared dependency locally even when base already contains it. Normal `project-venv.js run` removes that variable and enables base imports with project packages taking precedence.

The overlay shares Python imports, not console scripts. Project and base Python `majorMinor` versions must match, especially for native extensions. Neither environment is automatically deleted.
