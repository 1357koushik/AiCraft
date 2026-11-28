# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting instead: on the repository page, open the "Security" tab and choose "Report a vulnerability".

Include what you found, how to reproduce it, and what an attacker could do with it. You will get a reply within a week.

## What counts

AiCraft runs a bot that obeys chat messages and calls an LLM with an API key. Problems worth reporting include:

- a way for a player who is not in `agent.owners` to make the bot act
- a way to make the bot attack an owner, or to break a rule the code is meant to enforce
- an API key or other secret leaking into logs, chat or run folders
- the test harness exposing RCON or the server beyond the local machine

## Supported versions

Only the latest commit on `main` is supported.
