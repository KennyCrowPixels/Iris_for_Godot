# Engineering Craft & Verification Standards
1. Read `docs/ARCHITECTURE_MAP.md` before exploring unfamiliar subsystems.
2. Prefer pure, unit-testable helper functions before wiring into Tauri commands or React state.
3. Never weaken existing safety/policy invariants (e.g., `NoTools` or `ReadOnly` checks, path traversal guards, atomic file writes).
4. Zero syntax errors is not enough — add at least one focused behavioral unit test covering the exact bug fixed or feature added.
5. Respect the prompt's scope lock and branch; never switch branches unless explicitly asked.
