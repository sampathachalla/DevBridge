# Contract: Agent Ownership and Handoff

This file replaces the split in `docs/phase3/agent-workstreams.md`. If the two disagree, this file
wins.

## Ownership

| Agent | May edit | May run | May commit |
| :--- | :--- | :--- | :--- |
| **Copilot** | Everything in `DevBridge/` **except** `deployments/projects/**` and `docs/phase3/evidence/**` | Local builds and tests, only when the user asks | DevBridge, on `feature/universal_deployment` (local commits; push only when the user asks) |
| **Claude** | `Desktop/EmployeeHub/**`, `Desktop/PrepPros/**`, `DevBridge/deployments/projects/{employee-hub,preppros}/**` | Local Docker builds of its components and `infrabridge validate` | EmployeeHub and PrepPros, on `infrabridge/onboarding` |
| **Antigravity** | `Desktop/MindPros/ProsCard/**`, `Desktop/MindPros/VistorKioski/**`, `Desktop/MindPros/proDetection/**`, `DevBridge/deployments/projects/{proscard,visitor-kiosk,prodetection}/**` | Local Docker builds of its components and `infrabridge validate` | ProsCard, VistorKioski and proDetection, on `infrabridge/onboarding` |
| **Codex** | `DevBridge/docs/phase3/evidence/**` only (sanitized) | Everything on the five VMs, following `instance-runbook.md`; the CLI and API against the live control plane | Nothing |

## Rules

1. **Stay in your lane.** A change you need in a path you don't own is a `REQUEST` in the handoff
   log, sent to the owner.
2. **Keep existing work.** Before branching a product repo, run `git status`. If it shows changes
   you didn't make (EmployeeHub has 1, ProsCard has 7 as of 2026-11-28), stop and ask the user. Do
   not stash, commit or overwrite them.
3. **Codex makes no code changes.** When a script fails on a VM, Codex records `BLOCKED` with
   sanitized output, and Copilot fixes the script. Codex never edits a script to make it work.
4. **No secrets in the log.** Write `secret:<id>` instead of a value, and `<redacted>` for tokens
   and IPs that aren't already in the brief.
5. **Gates are human.** Codex starts each live gate (G1–G5) only after the user says go for that
   gate in chat.

## Handoff log

The log lives at `DevBridge/docs/phase3/handoff-log.md` and only grows. Every agent may append to
it. It is the one shared-write file.

```text
YYYY-MM-DD HH:MM | FROM → TO | TYPE | message
TYPE ∈ CONTRACT_READY | REQUEST | DONE | BLOCKED | CONFLICT | EVIDENCE
```
