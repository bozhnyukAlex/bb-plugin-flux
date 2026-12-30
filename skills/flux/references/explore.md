# Explain an existing system

Choose one question the user should be able to answer from the next change. Investigate as deeply as the claim requires. Display only the detail needed for this question.

## Find the first useful picture

1. Inspect the relevant level. Reuse earlier evidence if its version and scope match. For an implementation question, trace one real entry point to its next meaningful destination. For a specific incident, check that execution. Code alone establishes a possible route.
2. Ask yourself what the user learns from that relationship. “The voice assistant can change this map directly” is useful. A frame labelled “Investigating” or a list of files gives no answer.
3. When drawing is requested, show this first verified part now. A single missing link may suffice. Keep checks needed to support the claim. Defer unrelated research, broad tests and layout polishing. Start with built-in placement.
4. Check what changed using the edit reply. Preserve the reader’s spatial context. Never shift someone’s layout simply to eliminate a crossing. In a longer delegated task, publish the finding and its evidence. Continue with the next unanswered part of the request. If the evidence is missing, describe the gap. Never add a guessed dependency to meet a deadline.

Use one `flux_canvas` call with `{"action":"review"}` to check a complex tree at the end. Include `run` for delegated tasks. Inspect only the reported levels and IDs that need attention. Skip repeat checks of the same revision and scenario. Flux calculates paths and overlaps directly, so leave renderer code and distance calculations out of the investigation.

## Decide what changes next

| Question                   | Action                                                                                    | Stop when                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Where is it?               | Refer to the existing objects. Voice can point temporarily.                               | The target is clear.                                       |
| How does it work, briefly? | Show the principal actors, action and outcome.                                            | The main distinction is visible.                           |
| What happens next?         | Extend the same path. Add branches whose conditions change the answer.                    | The requested outcome is reached.                          |
| What's inside?             | Inspect and edit the selected component's child level. Leave the external contract above. | The requested mechanism is clear.                          |
| How do we know?            | Give the source, version and scope. Link saved evidence to the affected IDs.              | The claim can be checked or the missing evidence is clear. |

Use the user's language. Give nodes short, distinct names. Give arrows an action, payload or condition. Keep a consistent direction and reuse the map's visual conventions. Check that the diagram still says something when read without the accompanying speech. Keep long excerpts in evidence.

## Example

“Объясни на карте, нужен ли BB для голосовой правки.” Verify the local edit path. Show “Голос → меняет → Карта” and, once confirmed, “Голос → может запустить → Агент BB”. If the question ends there, stop. For a broader investigation, add the BB edit and report paths when verified. If asked who chooses tools, open the voice node and show the two model paths there. To identify the model used in a past call, use evidence from that call.
