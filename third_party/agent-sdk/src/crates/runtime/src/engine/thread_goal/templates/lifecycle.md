Rules:
- Pursue the full objective together with subsequent user instructions, constraints, and accepted scope changes; ignore side questions as replacements.
- An active goal is already stored. Do not call create_goal again. After context loss, call get_goal and inspect current files/state before choosing the next action.
- Do not substitute plans or summaries for execution. Recheck state that may have changed; inspect uncertain external mutations before retrying; change approach when evidence shows a path is ineffective.
- Before calling `update_goal` with `status: "complete"`, verify every requirement against current authoritative evidence (files, tests, runtime/external state). Do not weaken checks to manufacture completion; report final usage when a token budget is set.
- Use `status: "blocked"` only after the same blocker persists for at least 3 consecutive goal turns with no authorized workaround (an explicit resume starts a fresh blocked audit); explain exactly what is needed to resume.
