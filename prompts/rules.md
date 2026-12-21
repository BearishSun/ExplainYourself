Check the changes against these rules while you explain them. Each rule starts with the tag to use for its findings.

### Correctness
- **Bug**: code that is wrong and will misbehave. Say when it happens: which input, state or order of calls. Use a more specific tag where it names the problem better, such as `Race`, `Lifetime` or `Leak`.
- **Risk**: risky edge cases, changed behavior that callers rely on, and a path you believe is wrong but could not confirm; say what to check. List these after the findings above.

### General
- **Hack**: special cases for one input or caller, magic constants, sleeps or retries that hide a race, state passed through globals, swallowed errors, casts that bypass the type system.
- **Duplication**: copied blocks within the change, or code that reimplements something the codebase already has. Name the existing code.
- **Smell**: dead code, unused parameters, needless indirection.
- Do not mention missing tests.
