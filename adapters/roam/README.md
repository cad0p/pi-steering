# Steering rules

The same steering rules in the pi CLI and in Pi Roam, applied to every agent tool call: a call a rule refuses never runs, and the agent is told which rule and why.

## Your rules

They are the pi CLI's, read on the machine that runs Pi Roam:

- yours, for every chat: `~/.pi/agent/steering/index.ts` or `~/.pi/agent/steering.ts` (`$PI_CODING_AGENT_DIR` in place of `~/.pi/agent` when it is set);
- a folder's own, for chats that work in it: `.pi/steering/index.ts` or `.pi/steering.ts`. They count when the pi CLI would trust the folder, and only in chats that work on this machine. Pi Roam doesn't ask: run `/trust` in `pi` in that folder to save your answer.

Without rules nothing is refused. A new chat reads the rules as they are then.

Rules that remember what happened earlier, say that a file was only read in part, remember it for each chat and each agent on its own, also after Pi Roam restarts.

In a chat that works on another machine they remember too, but a rule that reads a file itself reads it on the machine that runs Pi Roam. The same path there is another file or none, so such a rule can refuse or allow the wrong thing.

## When rules can't be read

Tool calls that could change something are refused, and the agent is told which file it was and why. Reading and searching files keeps working. Once the file is fixed, the next call runs.
