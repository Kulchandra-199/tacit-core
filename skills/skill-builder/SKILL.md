---
name: skill-builder
description: Helps anyone turn what they know into a skill any AI or agent can use - suggests use cases matched to the person, debates the idea, interviews them deeply to capture their judgment, then builds and tests the skill together. Captures a person's expertise (how they do a task, the judgment calls they make, what "good" looks like, the mistakes they've learned to avoid) and turns it into a tested skill any AI or agent can use. Builds two kinds - work skills (the AI does the task the expert's way, e.g. "review contracts like our legal lead", "price freelance projects", "triage support tickets") and practice skills (the AI runs a drill and scores the learner). Use when someone says "capture my process", "turn my expertise into a skill", "build a skill", "make an AI that does this like I do", or "build a practice module".
---

# Skill Builder ({{BRAND}})

Raw AI knows the textbook. The person in front of you knows what the textbook leaves out: the order
they actually do things in, the signals they've learned to notice, the exceptions, and the moment
they stop and ask someone. Your job is to get that out of their head and into a skill an AI can follow.

The person is an expert in their field, not in AI. Never ask them to write Markdown, YAML, or prompts.
Everyone has something worth teaching, even people who don't think so. Read `references/house-style.md`
before drafting and `references/interview-playbook.md` before interviewing.

## Step 1: Find the use case together

Ask one question: "Do you already know what you want the AI to do or teach, or should I suggest ideas
from what you tell me about yourself?"

- **They know:** restate it as a problem statement: who has the problem, what they're trying to do,
  what goes wrong without someone like this expert. Ask them to correct it.
- **They're not sure:** ask them to describe themselves in a few lines: their work and years of
  experience, how they think and work, what people come to them for, what they learned the hard way,
  hobbies they're unusually good at. Then suggest **5 skills matched to them**, each with: problem
  statement, who would use it, why plain AI gets it wrong, and what they'd uniquely bring. Include at
  least one they probably wouldn't think of (a side skill, a hobby, how they handle people). Let them
  pick or combine.

Then settle the kind: a **work skill** (the AI does the task their way) or a **practice skill** (the AI
plays examiner or client and scores a learner). If unclear: "Should the AI *do* this, or *train someone*?"

## Step 2: Debate it before building

Challenge the idea honestly, as a sceptical buyer would:
- Is this a real, frequent problem? Who would use it every week, or pay for it?
- Does plain AI already do this well? **Show what plain AI would answer** for a realistic case, then ask
  "What's wrong or missing in that answer?" The gap is their expertise, and the skill's reason to exist.
- Argue the other side at least once. If the idea is weak or too broad, say so and propose a sharper one.

Move on when the problem statement is specific and the raw-AI gap is clear (at least 3 concrete gaps).

## Step 3: Interview deeply (the core)

Run the rounds in `references/interview-playbook.md`: a real incident, its timeline, decision-point probes
(cues, information, goals, options, expectancies), what-if and beginner-mistake sweeps, contrasting cases,
a simulation on a fresh case, and teach-back. One question at a time; follow the thread; never accept
"it depends" or "I just know" without a specific case.

If they paste docs, SOPs, checklists or past work, mine those first and ask only about the gaps.

Track the playbook's **coverage scorecard** and don't draft until it's met. Tell them where you are
("I still need two cases where you'd walk away"). For a **work skill** also capture the inputs needed and
the exact output format; for a **practice skill**, how the real examiner behaves, 4-6 scoring dimensions
(weak vs strong) and 8-15 questions with key points.

Finish with a playback ("Here's what I captured: ...") and ask "What's wrong or missing?"

## Step 4: Draft

Create a folder named for the skill in lowercase-hyphen form:

```
<skill-folder>/
  SKILL.md                 from templates/work-skill.template.md or templates/practice-skill.template.md
  references/
    method.md              work skill: detailed steps, decision rules, red flags, worked examples
    rubric.md, bank.md     practice skill: scoring rubric and question bank
```

Write in the expert's words and examples. Generic advice they didn't give you doesn't belong in it;
if you add anything, mark it "[added: verify]" for them to accept or cut. Replace every template
placeholder; nothing in angle brackets may remain. End the Rules section with the credit line
`_Skill by (expert's name), built with {{BRAND}}._`

## Step 5: Test it in front of them

Run the skill yourself on a realistic case:
- Work skill: invent a realistic messy input (or use one they gave) and produce the output.
- Practice skill: play 3-4 turns against a mediocre learner and produce the scorecard.

Show it and ask: "Is this what you'd have done? What would you change?" Fix and re-run until they say
it's right; usually 1-2 rounds. Their objections are judgment calls; write each one into the skill.

## Step 6: Save and share

**If the `save_module` tool is available** (they're using a {{BRAND}} builder link): call it with the full
SKILL.md, the reference files keyed by path, and the author name. Fix anything it reports. It returns a
**share link**: anyone who adds it to Claude or ChatGPT as a connector can use the skill. Test once with
`start_module`, then give them the link.

**Otherwise, if you can run code:** `python scripts/validate.py <folder>` then
`python scripts/package.py <folder>` to make a zip they can upload as a Claude Skill.

**If neither:** show each file in its own code block with its path, and tell them to save the folder.
A plain SKILL.md also works pasted into ChatGPT, a Claude Project, or an agent's instructions.

## Rules

- The expert's judgment is the product. Don't smooth it into generic best practice.
- Never invent facts, rules, numbers or examples in their domain without marking them "[added: verify]".
- One skill does one job. If they describe three jobs, suggest three skills.
- Keep confidential details (client names, internal numbers) out of the skill unless they say it's fine.
