---
name: tool-chaining
description: Why small models stall on two-step jobs (plan, stop, invented URLs) and how a tool can fetch its own inputs (auto-chain).
---

# Skill: tool chaining

## The failure
A job needs tool A then tool B (picture, then video). Weak tool-chainers (hermes3:8b, qwen3 14b) do one of these:
- say "first I will generate an image, then..." and end the turn after A (or ask the user "should I go ahead?");
- call B with an invented URL such as `/api/agent-media/1` or `image_url_from_generate_image`;
- repeat the same rejected call. Longer prompts do not fix it (measured: hermes 0/6, qwen 1/1 but 4 rounds).

## The fix: do not rely on the model to chain
Let B declare which input A can provide. The runtime then calls A itself, one call at a time, before B runs.
Code: `admin/app/utils/agent_tools/auto_chain.ts` (generic), `registry.ts` (`CHAIN_SPECS`). Off switch: `AGENT_AUTOCHAIN=0`.

## Declare a dependency for a new tool
1. In the tool's file export a `ChainSpec`: one rule per input.
   ```ts
   export const videoChain: ChainSpec = { prepare: expandShots, rules: [{
     items: 'shots', field: 'image',          // fill shots[].image
     valid: usableImage,                       // a real, existing /api/agent-media file is kept
     from: 'prompt', derive: fromTitleOrText,  // prompt the model wrote, else derived
     provider: 'generate_image',
     providerArgs: (prompt, args) => ({ prompt, width: 704, height: 1280, steps: 20 }),
     pick: (r) => JSON.parse(r.content).image_url,
     max: 4 }] }
   ```
2. List it in `CHAIN_SPECS` in registry.ts. 3. Describe the tool as "one call does it all; never invent URLs" in its schema
   and registry hint (short). 4. Test with a fake provider (see tests/unit/auto_chain.spec.ts).
Rules: the cap is explicit (an error, never a silent skip), identical prompts are made once, a valid input is never replaced,
a provider failure is returned to the model as the tool's answer.
