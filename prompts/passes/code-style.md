Check the changed code against the conventions of this code base. They come from two places: the project's instructions for coding agents, listed under "Project instructions", and the code around the change. Where the two disagree, the instructions win. Judge only the lines the change adds or edits, and compare them with their neighbours before you flag them.

- **Convention**: a rule the project instructions state and the change breaks. Name the rule.
- **Naming**: names that break the patterns of the surrounding code: casing, prefixes and suffixes, abbreviations where the code spells words out. Names that no longer describe what the code does after the change, and one concept under two names.
- **Layout**: formatting, blank lines, braces and line breaks, the order of declarations and the placement of helpers, where they differ from the neighbouring code.
- **Idiom**: language features and library types used differently from the surrounding code: type deduction, casts, containers, smart pointers, memory allocation, error handling, logging.
- **Readability**: code the change left harder to read than it needs to be: deep nesting that early returns would flatten, a long condition that wants a name, negation around a comparison, unexplained numeric literals, a block repeated with small variations.

Tag each finding with the name of its rule. Findings are low; use medium for a convention whose breach changes behavior or what other code can rely on. Put repeats of one problem within a function into one finding that names the lines, and say what the code should look like.
