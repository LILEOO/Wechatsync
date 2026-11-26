---
name: style-extractor
description: "Extract a reusable writing style Skill from 1-N reference articles (local files, pasted text, or URLs). Generates SKILL.md, style-profile.yaml, and archived examples under <CONTENT_STUDIO_HOME>/styles/<style-name>/ after showing a 1-paragraph sample preview for user approval. Use when the user wants to learn a writing style from reference articles, clone an editorial voice, or create a new style template (范文提炼风格 / 提取写作风格 / 学习参考文章风格 / 沉淀风格技能)."
---

# Style Extractor

Turn 1–N reference articles into a reusable, structured writing style Skill stored in `<CONTENT_STUDIO_HOME>/styles/<style-name>/` (default `~/.content-studio/styles/<style-name>/`).

## Workspace Resolution

- Resolve `<CONTENT_STUDIO_HOME>` from the `CONTENT_STUDIO_HOME` environment variable, falling back to `~/.content-studio`.
- Never write reference articles or extracted styles inside the Wechatsync source repo; always store them under `<CONTENT_STUDIO_HOME>/styles/<style-name>/`.

## Workflow

### Step 1: Collect Inputs (Ask Only for What Is Missing)

Gather:
1. **Reference articles (1–N)**: local file path(s), pasted Markdown/text, or web URL(s).
2. **Style slug (`<style-name>`)**: lowercase kebab-case identifier (e.g., `founder-memo`, `b2b-case-study`). Suggest a sensible slug if the user didn't provide one.
3. **Optional preferences**: target audience tweaks, stricter word-count limits, or custom prohibitions (e.g., "no emojis", "no marketing buzzwords").

If no reference article has been provided yet, ask the user to paste text, supply file paths, or share URLs before proceeding.

### Step 2: Analyze Across 7 Style Dimensions

Read all reference articles carefully and extract concrete, verifiable patterns (avoid generic platitudes like "engaging tone"):

1. **Audience & POV (读者画像与视角)**: who is speaking, who is reading, pronoun usage (第一/第二/第三人称), assumed domain knowledge.
2. **Opening Hook Patterns (开篇钩子模式)**: how the first 1–3 paragraphs create tension or relevance (e.g., concrete micro-scene, counter-intuitive stat, direct pain question).
3. **Title Formulas (标题公式)**: exact structural templates, length bounds, punctuation patterns, and what makes titles click-worthy without being clickbait.
4. **Paragraph Rhythm & Word-Count Range (段落节奏与字数区间)**: typical article length (min–max characters/words), average sentence/paragraph length, subheading cadence, list vs prose ratio.
5. **Argument / Closure Structure (论证与闭环结构)**: section-by-section blueprint from opening through body to ending/CTA.
6. **Language Voice & Signature Phrasings (语言风格与高频句式)**: register (colloquial / analytical / journalistic), recurring transitions, rhetorical devices, concrete examples of phrasing.
7. **Strict Prohibitions (严格禁用项)**: AI clichés to ban, banned formatting/punctuation, claims or tones that break the persona.

### Step 3: Present Summary & 1-Paragraph Sample Preview (Mandatory Approval Gate)

**Do NOT write the final files until the user approves.** Present:
1. A concise summary of the 7 extracted dimensions.
2. A **1-paragraph sample preview** written in the extracted style on a fresh mini-topic (not copied from the reference articles) so the user can judge whether the voice feels authentic rather than generic AI prose.
3. Ask the user to approve or request adjustments (e.g., "more concise", "less formal", "ban rhetorical questions"). Iterate until approved.

### Step 4: Write Style Package to `<CONTENT_STUDIO_HOME>/styles/<style-name>/`

Once approved, create the following files:

```text
<CONTENT_STUDIO_HOME>/styles/<style-name>/
├── SKILL.md             # Executable writing Skill with frontmatter, rules, structure, and self-check list
├── style-profile.yaml   # Structured machine-readable fingerprint of the 7 dimensions
└── examples/            # Original reference articles preserved verbatim (example-01.md, ...)
```

#### `SKILL.md` Requirements
- YAML frontmatter with `name: <style-name>` and a clear `description`.
- Actionable writing instructions covering all 7 dimensions.
- A concrete **Self-Check Checklist (质量自检清单)** at the end so `content-studio` can run automated quality checks in `auto_draft` mode.

#### `style-profile.yaml` Requirements
```yaml
name: <style-name>
version: 1
extractedAt: "<ISO-8601 timestamp>"
sourceCount: <N>
audience:
  reader: "..."
  pov: "..."
length:
  minChars: 1200
  maxChars: 2500
  avgParagraphSentences: 3
titleFormulas:
  - "..."
openingHooks:
  - "..."
structure:
  - "..."
voiceAndPhrasing:
  tone: "..."
  signaturePatterns:
    - "..."
prohibitions:
  - "..."
```

### Step 5: Confirm Activation

Report the created file paths and tell the user the style is now immediately discoverable by `content-studio` via `list_styles_and_materials`.
