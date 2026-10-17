# superlite guide

`superlite` (alias `sl`) sends one verb to the superlite editor that shows this terminal and prints the answer. `superlite --help` lists all verbs available now, plugin verbs included. `superlite <verb> --help` shows one verb in full. The Verbs section at the end lists the verbs meant for agents.

Exit codes: 0: success, text answers go to stdout; 1: the verb failed, the reason goes to stderr; 2: usage error; 3: superlite is not reachable. Exit 3 or "command not found" means the terminal is outside superlite or no superlite window shows it: continue the task without superlite. `superlite ping` checks the connection.

Paths are relative to your current directory. In a remote session, paths are on the remote machine.

Each superlite terminal is a card. A card `<target>` is one of: `@N`: a card id (`ping`, `card new` and `whoami` print it); `@this`: this card; `@parent`: the card that created this card; a name: a registered agent name, or else a tmux session name.

Worker flow: `card new --cwd <dir> --name <name> -- <agent command>` starts a worker. `card read <name>` shows its screen. `card send <name> -- <text>` types to it when its agent waits for input or when the user asks you to.
