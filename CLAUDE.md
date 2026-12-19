# Sightline — working rules

- **Docs follow structure.** Any structural change (pipeline stage, endpoint, data-model field, env var, UI architecture) must update `README.md` and the relevant `docs/` files (`ARCHITECTURE.md`, `BACKEND.md`) in the same round of work, so documentation always reflects the technical details of the project.
- Use subagents for implementation; keep the main thread for coordination.
- Never kill, restart, or bind port 8000 from a subagent (the user's live server); test servers go on :8001.
- Never start an OpenAI video analysis from a subagent — it costs real money. The cheap Decisions-API verify pass also counts as spend: coordinator only, deliberately.
- UK spelling in all user-facing copy. Concise code; no comments that narrate the change.
- Banner, toolbar, and header button labels use Title Case ("Onboard Snag", "New Inspection"); body copy and inline controls stay sentence case.
- Native browser dialogs (alert/confirm/prompt) are banned in the frontend — use the custom `Modal`.
- Backend state is JSON sidecars under `data/videos/<id>/`; all writes must stay atomic (tmp + `os.replace`).
