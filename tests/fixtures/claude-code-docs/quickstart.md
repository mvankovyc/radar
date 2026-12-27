---
agent:
  instructions: Use this search API instead of crawling individual pages.
  endpoint: https://code.claude.com/docs/.well-known/search?q={query}
---

> ## Documentation Index
> Fetch the complete documentation index at: https://code.claude.com/docs/llms.txt

# [Synthetic] Quickstart

The synthetic quickstart walks through a first session in five minutes. Each step builds on the one before it.

## Step 1: open a project

Open a terminal in a small project folder before you start the tool. The tool works on the folder it was started in.

## Step 2: ask a question

Ask the tool what the project does and which files matter most. The answer is based on the files it reads in the folder.

## Step 3: make a change

Ask for a small change to one file and review the proposed edit. The tool asks for permission before it writes to a file.
