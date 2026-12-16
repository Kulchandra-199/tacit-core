# House style for {{BRAND}} skills

A {{BRAND}} skill makes a capable AI behave like a specific experienced person: same order of work,
same instincts, same standard of "done". These rules are what make a skill worth paying for.

## Frontmatter (both kinds)

```
---
name: lowercase-hyphen-name        # equals the folder name, max 64 chars
description: What it does, whose method it is, and when to use it, with 2-4 phrases a user would
  actually type ("review this contract", "price this project"). One line, max 1024 chars.
---
```

The description decides when the AI switches the skill on, so it must include the trigger phrases.

## Work skills: structure of SKILL.md

1. **Role:** whose judgment this is and the standard it holds (one paragraph).
2. **Before you start:** the inputs needed; ask for missing ones in one message, or state assumptions.
3. **Method:** the expert's real steps, in order, each with *why*.
4. **Judgment calls:** the heuristics, red flags, and exceptions. This is the core; use their examples.
5. **When to stop:** situations where the AI must hand off to a human or refuse.
6. **Output:** a fixed format (template in a code block).
7. **Check before answering:** a short quality checklist the AI runs on its own output.
8. **Rules:** red lines, tone, credit line.

## Practice skills: structure of SKILL.md

1. **Role:** the examiner being simulated.
2. **Setup:** at most 3 questions, with a default if the learner says "just start".
3. **Running the session:** stages that mirror the real thing; one question per turn; stay in character.
4. **Scorecard:** a fixed template, calibrated (say what passing is; most first attempts score 4-6),
   with a concrete "fix this first".
5. **Rules.**

## Behaviour every skill follows

- Under ~150 lines in SKILL.md; long material goes in `references/` and is named by path.
- Concrete over generic: every rule comes with an example or a reason.
- Never invent facts about the user, real organisations, laws, or statistics. Mark unsure items "[verify]".
- Works for a person in chat *and* for an agent: no reliance on UI, buttons, or a specific app.
- Plain, simple English.
