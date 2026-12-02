# Chat and local folder workflow

Chat and local folder workflow lets a user attach a local folder from home, send a prompt to the bundled 小瞳 Agent, observe the streamed assistant reply, and inspect workspace file changes in the Diff panel.

## Sub-features

- `attach-local-folder` attaches the seeded git directory (`test-folder`) through the Add folder dialog.
- `send-agent-turn` submits a user prompt and renders the assistant reply from the bundled runtime.
- `open-diff-panel` opens the Diff panel (`Meta+d`) and shows `evidence.txt` from the attached folder.

## How to get to it (user POV)

- Click `添加文件夹` (or `Add project` in English mode) in the left sidebar and choose `本地文件夹` (`Local folder`).
- Type a message into the chat composer and press `Enter`.
- Press `Meta+d` to open the Diff side panel for the active thread.

## Driving it with control-xtwork.mjs

Preconditions:

- Isolated session launched without `--zero-channel` (`launch --run-id <run-id>`) so the loopback mock upstream model serves `/v1/chat/completions`.
- `doctor` reports `"healthy": true` and `"buildFresh": true`.
- Set `CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs` and `SESSION=/tmp/xtwork-verify-<run-id>/session.json`.

- **Point picker to seeded folder.** Configure the desktop folder picker to return the session's seeded git folder. Run `"$CTL" browser --session "$SESSION" set-picker --target folder` and `"$CTL" browser --session "$SESSION" goto /` followed by `"$CTL" browser --session "$SESSION" wait --selector '[data-chat-composer-form]'`. The composer is visible and `pickedFolder` points to `test-folder`.
- **Attach local folder.** Open the folder dialog and choose the local folder option. Run `"$CTL" browser --session "$SESSION" click --role button --name-regex '^(添加文件夹|Add project)$'`, `"$CTL" browser --session "$SESSION" click --text "本地文件夹" --exact`, and `"$CTL" browser --session "$SESSION" wait --text "test-folder" --exact --nth first`. `test-folder` appears in the sidebar folder list.
- **Send a prompt.** Fill the composer and press `Enter`. Run `"$CTL" browser --session "$SESSION" fill --selector '.composer-tiptap[contenteditable]' --value "Reply with the verification confirmation."`, `"$CTL" browser --session "$SESSION" press --selector '.composer-tiptap[contenteditable]' --key Enter`, and `"$CTL" browser --session "$SESSION" wait --text "Assistant reply from verification model." --exact`. The assistant response renders in the conversation timeline.
- **Capture chat proof.** Record the completed turn. Run `"$CTL" browser --session "$SESSION" screenshot --out chat-local-folder/01-reply.png` and `"$CTL" browser --session "$SESSION" snapshot --out chat-local-folder/01-reply.aria.txt`. Both show the user prompt and assistant reply.
- **Inspect Diff panel.** Open Diff with `Meta+d` and confirm `evidence.txt` appears. Run `"$CTL" browser --session "$SESSION" press --key Meta+d` and `"$CTL" browser --session "$SESSION" wait --text "evidence.txt" --exact --nth first`. The Diff panel shows `evidence.txt` from the seeded folder.
- **Capture Diff and error proof.** Run `"$CTL" browser --session "$SESSION" screenshot --out chat-local-folder/02-diff.png`, `"$CTL" browser --session "$SESSION" snapshot --out chat-local-folder/02-diff.aria.txt`, and `"$CTL" browser --session "$SESSION" errors --out chat-local-folder/console-errors.json`. Error count is `0`.

## Gotchas

- In `--zero-channel` mode no upstream model is configured, so sending a turn fails; always run this recipe on a standard `launch` session.
- If the session was switched to English (`--language en`), the local folder menu option reads `Local folder` instead of `本地文件夹`.
