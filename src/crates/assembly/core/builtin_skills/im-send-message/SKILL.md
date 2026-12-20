---
name: im-send-message
description: Deterministic ComputerUse recipe for sending a message to a specific contact in desktop IM apps (WeChat, iMessage, Slack, Lark/Feishu, Telegram) without IME/OCR/coordinate failures.
---

# Send a Message in a Desktop IM App

Use this deterministic `ComputerUse` sequence when sending a message to a contact or group in desktop IM apps (WeChat, 微信, iMessage, Slack, Lark, 飞书, Telegram).

## Rules

- **Verify user authorization before sending**: never send an external message unless the user explicitly requested sending that message to that recipient.
- Always use direct Unicode input (`app_type_text`) rather than character-by-character typing or clipboard round-trips, avoiding CJK/IME/emoji failures.
- **Verify the active chat header before sending**: inspect the observation returned after searching and selecting the contact so you never message the wrong person.
- **New contact = reset before searching**: when sending to a second contact, press `["escape"]` in `app_batch` before searching again (pressing `cmd+f`/`ctrl+f` inside an open conversation triggers in-chat find instead of contact search). Do **not** call `activate_app` in background mode (only use `activate_app` after switching to `mode: "foreground"`).

## Sequence

1. Start a background `ComputerUse` session: `{ "action": "start_control", "mode": "background" }` (switch to `"foreground"` if background delivery is unsupported or verified ineffective, unless background-only was requested).
2. Ensure the IM app is running (`{ "action": "open_app", "app_name": "<app>" }`) and inspect its state (`{ "action": "get_app_state", "app": { "name": "<app>" } }`, or `{ "pid": <pid> }` returned by `open_app`/`list_apps`).
3. Open contact search and select the target conversation with `app_batch` using top-level `steps`:
   ```json
   {
     "action": "app_batch",
     "app": { "name": "<app>" },
     "steps": [
       { "action": "app_key_chord", "keys": ["escape"] },
       { "action": "app_key_chord", "keys": ["command", "f"] },
       { "action": "app_type_text", "text": "<contact name>" },
       { "action": "app_key_chord", "keys": ["return"] }
     ]
   }
   ```
   *(On Windows/Linux, replace `["command", "f"]` with `["control", "f"]`.)*
4. **Verify** the returned after-action observation confirms `<contact name>` is the active chat header. Stop and re-check if it does not match.
5. Insert and submit the message using `app_batch`:
   ```json
   {
     "action": "app_batch",
     "app": { "name": "<app>" },
     "steps": [
       { "action": "app_type_text", "text": "<message body>" },
       { "action": "app_key_chord", "keys": ["return"] }
     ]
   }
   ```
   *(In apps where Return inserts a newline such as Slack/Lark, use `["command", "return"]` on macOS or `["control", "return"]` on Windows/Linux.)*
6. Verify the sent message appears in the final observation.
