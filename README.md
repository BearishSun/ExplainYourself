# ExplainYourself

An AI-assisted code review helper tool for VS Code. Before you commit, Claude or Codex explains your uncommitted changes, and you stage each change once you understand and accept it.

![ExplainYourself](docs/screenshot.png)

- **Changes grouped for reading.** The agent sorts the change set into categories, each with what the code did before and what it does now. Categories go from the easiest to review to the hardest, with tests last, and each lists its API first, then the code from the bottom up: simple functions before the ones that call them.
- **Summaries next to the code.** Each relevant region of code is a section with a summary, shown in the panel and above the code in VS Code's own diff editor. Long methods get a short note above each part.
- **Review findings.** Each category and section lists what a careful reviewer would push back on: bugs, hacks, duplication, layering problems, outdated documentation, performance traps, and breaks of your `CLAUDE.md` / `AGENTS.md` conventions. Each finding has a severity, shown as a green, orange or red icon. The rules are editable.
- **Read less.** **Focus mode** lists what needs a human first in each category: public API and architecture, critical and medium findings, and code an agent asks you to read. An agent that did not write the code checks the rest again in passes, one kind of problem at a time: correctness, architecture, performance, documentation, code style, and passes of your own. A deep check with one reviewer agent per area of your code base is there for when you want a second pair of eyes.
- **Commit from the review.** The review agent writes the commit message in the style of your history. One commit goes to every submodule with staged changes, the first line records how much you reviewed, and files left unstaged are listed so none is missed.
- **Fast staging with undo.** Stage a section, a category, a hunk or selected lines with one click or `Ctrl+Alt+S`. `Ctrl+Alt+Z` undoes any of them.
- **Nothing slips through.** A progress grid shows what is reviewed and staged. The agent is asked to cover any changed lines its review missed, and changes still without a section are listed separately.
- **Context from the session that wrote the code.** Pick the Claude Code or Codex session that made the changes, ranked by how much of the uncommitted code it wrote, and the review agent continues from a fork of it, so it knows why the code changed.
- **Perforce too.** Review a pending changelist the same way: marking a change as reviewed takes the place of staging it.

## Requirements

- VS Code 1.90 or later.
- The [Claude Code](https://claude.com/claude-code) CLI and a Claude account, the Codex app or CLI signed in to Codex, or both. The status bar entry installs the CLI and signs in if needed.

## Usage

1. Open **ExplainYourself** in the activity bar. It uses the workspace's git repository.
2. Click **Generate review**. The agent reads all changes from HEAD to the working tree, including untracked files.
3. Open a category, then click a section to see its code in the diff.
4. Stage what you accept: **Stage** on a section, **Stage all** on a category, the **Stage hunk** buttons in the diff, or `Ctrl+Alt+S` for the selected lines.
5. After you edit the code, **Update review** re-reviews only the sections your edits touch, and any new code.
6. To read only the API and what the agents flag, turn on **Focus mode** above the categories and read the **High importance** sections of each. **Stage all** on the category accepts the implementation behind it.
7. **Commit…** opens the commit window with a suggested message.

For a Perforce workspace, click **Open Perforce Changelist…** in the panel (or **Change…** next to the repository name) and pick a pending changelist. Everything works as above; **Reviewed** replaces **Stage**. For a changelist with shelved files, each new review asks whether to review only the changes made since shelving, or the whole changelist.

| Key | Action |
| --- | --- |
| `Ctrl+Alt+S` | Stage the selected lines, or the hunk under the cursor. Unstages in the HEAD ↔ index diff. |
| `Ctrl+Alt+Z` / `Ctrl+Alt+Y` | Undo / redo the last stage or unstage. |
| `Ctrl+Alt+O` | Jump to the related section, such as a method's declaration and its definition. |

The gear in the panel's title bar opens the settings: the model and effort level of Claude and Codex, when the passes and the deep check run, and display options. The review rules, the passes and the reviewer agents are edited there too; those are stored in the `.explainyourself` folder of the repository. A review runs in the agent of the session it continues, with that agent's model.

A coding session can start a review of its own changes, fix what it finds and update it: install the `explain-yourself` skill from the settings, then ask Claude Code or Codex to "perform a review, apply meaningful fixes, then update the review". The review shows in VS Code as usual.

The [guide](docs/GUIDE.md) describes every feature in detail: review rules, submodules, how sections follow later edits, where the context comes from, all settings, development and publishing.

## Building from source

```bash
npm install
npm run package
code --install-extension explain-yourself-<version>.vsix
```

## License

[MIT](LICENSE)
