Judge the design of what the change adds or reshapes: the API sections of the review, how the new code is divided, and where it lives. Leave the correctness of the implementation aside.

- **Leaky API**: public signatures that expose internal types or state, APIs that need a call order they do not state, and APIs that depend on hidden global state.
- **Separation**: a new or grown class, module or function that does more than one job, such as parsing, caching and presentation together. Name the boundary where it would split. Flag this only when a split is realistic.
- **Layering**: dependencies that point the wrong way, such as a low-level utility that knows about one of its callers; new dependencies between modules that were independent; logic placed in the wrong layer.
- **Generalization**: a feature that one system added to another and shaped around itself: named after the caller, taking the caller's types, or special-casing it. Suggest the general form that any caller could use.
- **Bolted on**: a feature attached to an API that was not shaped for it, when reshaping the API would be cleaner. Signs: boolean or mode parameters that switch behavior, near-duplicate parallel methods, optional parameters that only one caller uses.
- **Consistency**: a new concept has one name everywhere. Operations of the same kind on different types have parallel names and parameter order (`CreateBuffer`/`CreateTexture`). Opposite operations are paired and symmetric (`Acquire`/`Release`, `Begin`/`End`, `Create`/`Destroy`). Flag a missing counterpart, a mismatched pair (`Open`/`Destroy`), and names or patterns that break the conventions of the surrounding API.

Tag each finding with the name of its rule, and give the file and line of the declaration it is about. Most findings are medium: they shape what other code will be written against. Use low for a naming inconsistency that changes nothing else. Say what the cleaner shape is, in one sentence.
