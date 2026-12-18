// Agent options for the e2e scripts: the CLIs (CLAUDE_PATH or claude on PATH, CODEX_PATH or the newest Codex CLI
// found), and a model, which also picks the agent for new reviews.
const { agentForModel } = require('../out/core/agent.js');
const { findCodex } = require('../out/core/codex.js');

module.exports.agentPaths = async () => ({ claude: process.env.CLAUDE_PATH || 'claude', codex: await findCodex(process.env.CODEX_PATH) });

/** `models` and `newAgent` that run `model` in its agent. Reviewer agents run only when REVIEWERS says so, as in e2e-reviewers.js. */
module.exports.agentModels = (model) => {
	const agent = agentForModel(model);
	return { models: { [agent]: model }, newAgent: agent, reviewers: process.env.REVIEWERS || 'off' };
};
