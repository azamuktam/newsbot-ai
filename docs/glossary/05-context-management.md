# Lesson 1.5 — Context management

## context engineering

Deciding what the model sees on each call: system prompt, tool schemas, history, tool results.

**Why it matters:** most agent quality problems are context problems, not model problems.

## context budget

The token allowance split across system prompt, tool schemas, conversation and tool results.

**Why it matters:** an oversized tool result silently steals room from the conversation.

## result caps

Per-tool ceilings on what is returned (rows, characters).

**Why it matters:** a global "4000 chars" cap is blind to relevance; caps by tool encode *what matters*.

## observation masking

Replacing old tool outputs with short notes (`[older tool result omitted: 2874 chars]`) while keeping the blocks, ids and order.

**Why it matters:** the loop resends everything each step; stale payloads are paid for again and again.

## compaction

Summarizing older turns into one shorter message.

**Why it matters:** the right tool for long conversations; masking is for short tool loops.

## context isolation

Keeping unrelated context out of a run (separate agents, separate sessions, sub-agents).

**Why it matters:** irrelevant context costs tokens and distracts the model.

## attention dilution

Long repetitive context lowers the model's ability to use the relevant parts (related to "lost in the middle").

**Why it matters:** "just send everything" is slower, pricier and often worse.

## token growth per step

Every step resends the full history, so input tokens grow with each round.

**Why it matters:** a 4-step run can cost 3–4× a single call; masking and caps are the control.
