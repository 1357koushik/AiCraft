# Project Development Guidelines & Agent Rules

## Git Commit Style Policy
- **NEVER use conventional commit prefixes**: Do not use `feat:`, `feat(...)`, `refactor:`, `refactor(...)`, `fix:`, `fix(...)`, `chore:`, `chore(...)`, `test:`, `docs:`, etc.
- **ALWAYS use natural human-tone English titles**: All commit messages must be written in clear, natural, human-tone English describing the actual work done (e.g., "Add water bucket clutching reflex to prevent fatal falls", "Upgrade dynamic DAG compiler to support complex crafting trees", "Fix shelter enclosure boundary verification").
- Write concise, descriptive commit descriptions when necessary, but ensure the title itself is always plain, natural English without robotic tag prefixes.

## Engineering Invariants
- **Ground-Truth Verification**: Live milestone verification requires independent observer evidence (e.g. external spectator observer NDJSON logs), not internal client assertions alone.
- **Safety Precedence**: Survival emergencies (lava, drowning, falling, explosive threats) take immediate preemptive priority over ongoing tasks.
- **Continuous Efficiency Auditing**: After every completed or failed run (not just PASS/FAIL checks), run `npx tsx scripts/audit_run.ts <run-dir>` to catch silent stalls, stationary windows, missed beds/boats, repeated crafting, excessive `no_path` churn, and wrong held tools. Lock confirmed bug classes in `tests/skills/invariants_audit.test.ts`.
