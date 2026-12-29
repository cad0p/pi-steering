# Steering rules

The same steering rules the pi CLI and bb enforce, applied to every agent tool call: a call a rule refuses never runs, and the agent is told why.

The rules are the pi CLI's: the global layer in `~/.pi/agent/steering/` (or `$PI_CODING_AGENT_DIR/steering/`) and the project layer in `<folder>/.pi/steering/` of the chat's working folder, merged as in the CLI. A conversation whose working folder has not been seen yet is refused rather than judged in some guessed folder, and the read-only tools stay usable while the rules cannot load so the cause can be read and fixed.
