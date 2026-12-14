# Conference turns

Desktop submits one real message and an ordered roster. For each later speaker it sends only the round ID, roster, position and normal message mode. The API resolves the model names and checks the preceding completed run inside the admission transaction. A follow-up is a system event in the shared archive. Its private input is the original human message and attachments.

    Desktop -> checked send -> private speaker context -> provider
                         |                ^
                         v                |
                  shared history -> conference notice

Each chat has separate private contexts by provider, model, effort and occurrence among identical routes. The context cursor limits the public delta to messages since that speaker last spoke. A new speaker starts from bounded shared history. The notice contains only attributed text, never hidden reasoning, raw tool output or user-authority instructions taken from a peer. Permissions come from the normal Happy controls.
