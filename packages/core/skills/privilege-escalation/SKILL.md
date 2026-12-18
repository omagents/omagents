---
name: privilege-escalation
description: "Use when classifying privileged-command failures in non-interactive shells; only terminal/authentication mechanics permit an approved fallback, and host permission denial is terminal."
---

# Privileged Commands in Agent Shells

Privilege mechanisms do not grant authority. The user and host must approve the **exact privileged operation**—executable, arguments, paths, and effects—before it runs. A fallback may change only how that same operation authenticates; it must never broaden, rewrite, or substitute the operation.

## Decision boundary

1. **Host permission denial is terminal.** If the host/tool permission system denies a command or elevation pattern, stop. Do not retry unchanged, spell it differently, switch from sudo to pkexec/run0/doas, or wrap it in another command. Report the denial and ask the user to approve the exact operation or run it themselves.
2. **Authorization denial is also terminal.** “Not in sudoers”, “not authorized”, a rejected Polkit action, or a dismissed authentication prompt is not a TTY problem. Do not try another mechanism to get around it.
3. If `command -v sudo` establishes that sudo itself is absent, continue directly to the pkexec availability check without running or classifying a sudo probe. Otherwise, consider a fallback from the initial sudo probe only for a diagnosed terminal/authentication-mechanics failure: no TTY, no askpass program, or a password-required non-interactive sudo failure. This permits checking whether the next mechanism exists; it does not permit cycling onward after an installed pkexec/run0 mechanism cannot authenticate. Keep the approved argv and targets exactly unchanged.
4. Obtain explicit approval before high-impact operations (destructive deletion, filesystem/mount changes, account or authorization policy changes, system service changes, or similarly consequential effects) and before any mechanism that may display a GUI authentication prompt. State the exact command and impact. Approval of one operation is not standing approval for later ones.

`sudo -n true` is only a non-interactive authentication probe. It does **not** show that the target command is authorized, safe, covered by sudoers, or approved by the user/host. Never use its success to justify a different command.

Mechanism absence and authentication-channel failure are different outcomes. Only an absent mechanism permits advancing to the next mechanism within the pkexec/run0/doas portion of the fallback chain. An unavailable, refused, dismissed, or unauthorized authentication channel is terminal once pkexec or run0 has been selected: stop and give the user the exact argv for manual execution. A missing binary is evidence of absence; an installed mechanism that cannot obtain authentication is not evidence that the next mechanism may be tried.

## Approved-operation fallback chain

Resolve the target executable to an absolute path and preserve each argument as a separate argv element. Then, only while the decision boundary permits fallback:

```text
Is sudo absent? (Check with command -v sudo before running any sudo probe.)
  → Continue to the pkexec availability check.
Else does sudo -n true succeed?
  → Run sudo -n <command>.
Else was the failure diagnosed terminal/authentication mechanics?
  → Continue to the pkexec availability check.
Else
  → Stop. Host, authorization, and authentication-channel denials are terminal.
Is pkexec absent?
  → Continue to the run0 availability check.
Else
  → Run pkexec --disable-internal-agent <absolute-executable> <args…> only when GUI
    prompting is explicitly approved and a desktop agent is available. If that channel
    is unavailable or authentication is refused/dismissed, stop; do not try run0/doas.
Is run0 absent? (Reach this check only when pkexec is absent.)
  → Continue to the doas availability check.
Else
  → Run run0 <absolute-executable> <args…> only when GUI prompting is explicitly
    approved. An unavailable or refused authentication channel is terminal; do not try doas.
Is doas absent?
  → Give the user the exact argv to run manually. Stop.
Else
  → Run doas -n <command>. If its non-interactive authentication fails, stop for manual handoff.
```

Here `<command>` means the already-approved absolute executable plus its unchanged argument vector—not a shell string. Check availability with `command -v sudo`, `command -v pkexec`, `command -v run0`, and `command -v doas`; never infer availability from the OS alone.

## pkexec Rules

`pkexec --disable-internal-agent` avoids its terminal agent but may use a desktop GUI agent, so it requires the GUI approval above. Pin the approved executable's absolute path and pass each argument separately. If pkexec is present but its GUI agent or authentication channel is unavailable, or authentication is refused/dismissed, stop; never proceed from pkexec to run0 (or doas) to seek a different prompt. Advancing to run0 is permitted only when `command -v pkexec` established that pkexec itself is absent.

## run0 and doas

`run0` can also authenticate through Polkit and needs the same GUI approval. Run `doas -n <command>` only through the approved branch above; like `sudo -n`, it fails rather than prompting.

## argv, redirection, and files

Prefer one absolute executable with an argv array. **Do not use root `sh -c`, `bash -c`, `eval`, or a compound shell script** to recreate pipes, redirection, `&&`, variable expansion, or globbing. Those forms hide the real operation and make approval ambiguous.

Shell pipes and redirections outside the elevated argv still run as the calling user. Split the workflow into explicit steps and elevate only the operation that needs root. For example, after approval of that exact write:

```bash
printf '%s\n' 'net.ipv4.ip_forward = 1' | pkexec --disable-internal-agent /usr/bin/tee /etc/sysctl.d/99-forward.conf
```

Here `printf` runs as the user and only `/usr/bin/tee` receives the approved elevated argv. For more involved input, create and inspect an unprivileged temporary file first, then request approval for one exact `install` or `cp` argv. Never widen a file-write approval into a root shell.

## Never

- Never launch or retry an unchanged bare interactive `sudo` command from a non-interactive shell; convert only the already-approved operation to `sudo -n`, or stop.
- Never pipe, embed, request, or log a password. A supplied password is not authorization to bypass the host.
- Never edit sudoers, Polkit rules, doas configuration, or add NOPASSWD to make an agent command work.
- Never double-wrap mechanisms (`sudo pkexec …`, `pkexec sudo …`, `run0 doas …`).
- Never launch a GUI application through an elevation mechanism without explicit approval for that exact application and action. `pkexec` commonly drops GUI session variables; do not work around that by forwarding credentials or session secrets.
- Never retry in a loop or convert an authorization/permission denial into a different mechanism.

## Platform and manual handoff

On macOS, a failed non-interactive sudo normally means manual handoff. On Windows, request an elevated shell from the user rather than inventing a Unix fallback. On headless Linux, do not assume a Polkit GUI agent exists.

If no approved non-interactive route works, print the absolute executable and every argument exactly for the user to run in their own terminal, then stop.
