Look for code the change adds or edits that is wrong and will misbehave. This is a check of its own, apart from explaining the code: do not rely on what summaries, comments or names say the code does.

Go through the changed code function by function, the files of high scrutiny first:
- Read the code itself and work out what it does for the ordinary input, then at the edges: empty, zero, one, the maximum, null, the same call twice, calls in another order.
- Follow each value the change reads or writes to where it is set and to where it is used next. Open the callers of a changed function, and the overrides and other implementations of a changed declaration: each has to pass what the code now expects and handle what it now returns.
- Follow each failure and early exit to its end: what was acquired, locked or half changed up to there, and what releases or restores it.
- For state that more than one thread uses, name the lock or the rule that protects it, and check each access against that.
- For removed code, find what relied on its behavior, and check that something still provides it.

Kinds of bugs:
- Logic: wrong or inverted conditions, off-by-one errors, a wrong variable or operator, cases of an enum or a variant that are not handled, integer overflow and truncation, signed and unsigned values mixed.
- State and lifetime: use after free or after move, dangling references, pointers and iterators, leaks, double release, uninitialized members, objects used before they are set up or after they are shut down.
- Concurrency: data used from several threads without the lock or the threading rule the surrounding code follows, lock order, a check and its use that another thread can come between, blocking calls on threads that must not block.
- Error paths: failures that are ignored, early returns that skip cleanup, state left half-changed.
- Contracts: callers, overrides and implementations of other platforms that the change did not update; changed defaults, units or ranges; stored or transmitted formats that change without a version or a migration.
- Removed code: behavior that disappeared while something still relies on it.

The correctness rules among the review rules apply as well, such as rules of the project about what must never happen in its code.

Tag a finding `Bug`, or with what names the problem better, such as `Race`, `Lifetime` or `Leak`. Say when it happens: which input, state or order of calls, and what goes wrong then. A bug you confirmed in the code is critical when it crashes, corrupts or loses data, hangs or breaks callers, and medium when it misbehaves in a way that can be lived with. A path you believe is wrong but could not confirm is a `Risk` of medium severity: say what you could not check. Keep those few.
