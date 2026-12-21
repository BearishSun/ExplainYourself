Look for changes that make the code slower or heavier than it needs to be, where that matters. First decide for each changed function how often it runs: once at startup or load, per frame or per request, or per element inside a loop. Judge only code that runs often or works on large data, and leave cold paths alone.

- **Complexity**: quadratic or worse growth in data-dependent sizes, repeated linear searches where a lookup exists, work repeated inside a loop that could be done once.
- **Allocation and copies**: heap allocations, container growth, string building and copies of large objects on hot paths; values passed or returned by value that used to be references; temporary containers built per call.
- **Blocking and I/O**: file, network or GPU round trips inside loops; locks held across slow work or taken per element; waits on a thread that must not block.
- **Wasted work**: results that are computed and not used, caches that are bypassed, work done eagerly that most callers never need.
- **Memory**: data structures that grow without bound, and per-object overhead added to types that exist in large numbers.

Tag findings `Performance`. Say what grows or repeats, with what, and name the cheaper form. A finding is medium when the code runs often on real data, and low when the cost is small or the path is rarely hot; critical only for a regression that makes a feature unusable. Leave out micro-optimizations, and anything you cannot tie to a path that runs often.
