# Project Development Guidelines & Agent Rules

## Git Commit Style Policy
- **NEVER use conventional commit prefixes**: Do not use `feat:`, `feat(...)`, `refactor:`, `refactor(...)`, `fix:`, `fix(...)`, `chore:`, `chore(...)`, `test:`, `docs:`, etc.
- **ALWAYS use natural human-tone English titles**: All commit messages must be written in clear, natural, human-tone English describing the actual work done (e.g., "Add water bucket clutching reflex to prevent fatal falls", "Upgrade dynamic DAG compiler to support complex crafting trees", "Fix shelter enclosure boundary verification").
- Write concise, descriptive commit descriptions when necessary, but ensure the title itself is always plain, natural English without robotic tag prefixes.

## Engineering Invariants
- **Ground-Truth Verification**: Live milestone verification requires independent observer evidence (e.g. external spectator observer NDJSON logs), not internal client assertions alone.
- **Safety Precedence**: Survival emergencies (lava, drowning, falling, explosive threats) take immediate preemptive priority over ongoing tasks.
- **Continuous Efficiency Auditing**: After every completed or failed run (not just PASS/FAIL checks), run `npx tsx scripts/audit_run.ts <run-dir>` to catch silent stalls, stationary windows, missed beds/boats, repeated crafting, excessive `no_path` churn, and wrong held tools. Lock confirmed bug classes in `tests/skills/invariants_audit.test.ts`.
- **Mandatory Post-Run Play Quality Review**: After every finished or aborted run, read `replay_summary.md` and `audit.md` in the run folder to identify suboptimal play patterns (spatial loops, lost drops, missing respawn staging, wasted swims or smelting). Before patching a single skill bug, add a *general detector* for that failure class to `src/harness/audit.ts` or `src/harness/heartbeat_watchdog.ts` so the harness catches the entire class automatically in future runs.

## Verification & Reporting Honesty
- **Do not claim "done" or "working" from unit tests alone**: When a change affects live processes, running servers, or real user interaction, verify that the running process actually loaded the new revision and confirm the expected behavior in real runtime logs/output before reporting it as done.
- **Read real config, never guess probe inputs**: Never hardcode or guess credentials, ports, paths, or flags when probing live services (e.g. read `rcon.password`, `rcon.port`, and `server-port` directly from each `runtime/server*/server.properties`). Treat unexpected `offline` / `empty` / error results as a probe bug to inspect, not as ground truth.
- **Report live vs pending instances explicitly**: Whenever a code change lands while background runs or servers are active, clearly list which live instances already run the new revision and which are still on an older revision until restarted.
