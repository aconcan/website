---
title: "🚓 Lock Him Up Boys! Least-Privilege Sandboxing for Autonomous Agent Development"
date: 2026-12-06
description: "Getting autonomous work done securely; building an agent sandbox, and some easy pitfalls."
---

*Building a secure sandbox for your agent, so that it never has to ask your permission, (and some of the jack in the boxes I found along the way).*

I've been playing with loop engineering over the weekend using Geoffrey Huntley's Ralph Wiggum method, and it's pretty great. If you aren't familiar, I'd highly recommend reading his blog post [here](https://ghuntley.com/ralph/). The loop itself is pretty quick to set up, but building somewhere safe I felt comfortable leaving it run took much longer.

Although using the `--dangerously-skip-permissions` flag for Ralph loops (or equivalent full-bypass flag for whatever agent you're using) isn't *essential*, I didn't want the loop to stall waiting for manual approvals. So having a tightly restricted sandbox for the agent to run in was super important.

## Why the sandbox matters
Normally Claude stops and asks permission before it runs a shell command, edits a file or hits the network. `--dangerously-skip-permissions` turns all of that off. Raw dogging this loop on your personal laptop unsandboxed means the process running **as you**, with your shell, your filesystem and your network, doing whatever it decides is a good idea. To be specific, it can do all of the following:

- **Read system credentials.** `~/.ssh`, `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `.env` files in other projects, and any token you've exported in your shell. Nothing in the OS stops a process running as you from reading files owned by you.
- **Use those creds.** It can `git push --force` to any repo you have access to, `gh repo delete`, or run `aws` against whatever account your default profile points at.
- **Talk to the whole internet.** It can `curl` anything out and `curl | sh` anything in. With an unrestricted network, sending data out is one command away.
- **Install things.** `npm install`, `pip install` and `brew install` all run arbitrary install scripts. One hallucinated or typosquatted package name, and someone else's code is running on your machine.
- **Persist.** It can add a line to `~/.zshrc`, a launch agent or a git hook, and that change outlives the session.
- **Nuke your life.** `rm -rf` the wrong path, `DROP` the wrong database, kill processes, or fill your disk with build artefacts.

You're also at risk of prompt injection. An agent running unsupervised with access to everything, is inevitably going to read things neither you nor it wrote. It will action anything that reads like a fresh set of instructions. Even with no attacker at all, a model that's confused and determined to make the build pass will find creative shortcuts when left unsupervised.

It's not really a question of if, and more a question of when something is going to go wrong. Over enough iterations, you can safely assume something will. 

The sandbox is designed to close off all of the above possible eventualities.

## The sandbox setup
Everything runs in a Docker container built by local scripts on my Mac:

```
ralph-sandbox/
├── Dockerfile
├── db-reset
├── entrypoint.sh
├── init-firewall.sh
├── ralph-setup.sh
└── run.sh
```

Inside it, Ralph runs as a non-root user. The secrets he needs are pulled from macOS Keychain. Outbound traffic is heavily restricted with an iptables/ipset firewall that only allows access to the services the agent needs to function; claude, github, gradle and maven central etc. The agent works against its own `git clone` of the repo, that is cloned anew at first start. Any PR opened by the agent is gated by CI. Nothing else from the host is mounted to the container at all.

- **Secrets come from macOS Keychain** and get injected as env vars at `docker run`. No home directory, `~/.ssh` or `~/.aws` is mounted. The github token the agent has access to is a PAT with fine-grained permissions for a repo that contains this project only.
- **The firewall is default-deny.** The entrypoint (initially root) allows outbound traffic only, to the sites mentioned above. It then self-tests: calls to `example.com` must fail and calls to github must succeed, or the container doesn't start.
- **Ralph runs as a non-root user.** The entrypoint `runuser`s to `ralph`, and the container runs with `no-new-privileges`.
- **Postgres 18 runs inside the container,** so the build needs nothing from the host (more on the importance of this later).
- **The repo is cloned at startup, not mounted into the container.** Also important, also more on this below.


## Gotcha 1: The Docker socket is a skeleton key
This one is easy to walk into blindly when your project requires the Docker CLI, things like bringing up and down the database etc. Nobody mounts the Docker socket by accident, but it's easy to mount it without realising what it gives away. Say your build needs Docker to bring the database up and down, and it's failing with "Cannot connect to the Docker daemon". Every answer (Stack Overflow, the Testcontainers docs, Claude itself) says to add ``-v /var/run/docker.sock:/var/run/docker.sock`. It's in loads of devcontainer setups and reads like boilerplate.

Mounting the Docker socket is the standard answer.

```bash
-v /var/run/docker.sock:/var/run/docker.sock
```

It looks harmless, and in most dev setups it's fine. In a sandbox it isn't. Whoever can talk to that socket can ask the Docker daemon to do anything, including starting a brand new container that has none of the restrictions:

```bash
docker run --privileged -v /:/host -it ubuntu chroot /host
```

The non-root user, `no-new-privileges` and firewall are immediately vaporised. The new container has none of these restrictions. On Docker Desktop for Mac, "the host" is the Linux VM, which also has file sharing into `/Users`, so that means the home directory, SSH keys, pictures of my beautiful wife, everything gets mounted.

**Access to the Docker socket is root access.** It just doesn't look like it.

The fix for me in this scenario was to simply install and run Postgres inside the container and have the agent bring the database up and down directly, but in general it's an interesting reminder of how easy it is to accidentally introduce a gap in your sandbox environment.

## Gotcha 2: Don't let the agent touch your `.git`
The most obvious way to give Ralph access to code is to bind-mount the project folder you're working on. I didn't, for two reasons:

**Isolation.** A bind mount gives Ralph direct write access to the project files on my Mac. Anything Ralph writes, edits or deletes there happens to the real files immediately. Any uncommitted changes I'm working on will be lost. Better to have him work on his own version. (Unlikely I'll be making many changes myself but better safe than sorry).

**Git hooks.** This is the sneaky one. Anything in `.git/hooks/` runs on *my Mac* the next time I commit, check out or merge in that folder. A bind-mounted repo means Ralph can write a shell script that I end up executing outside the sandbox, without ever noticing. (`.git/config` has the same problem: `core.hooksPath` and `core.fsmonitor` can both point git at arbitrary commands.)

Hooks and local config don't travel through `push` and `pull`. So the clone Ralph gets inside the container on creation prevents this delayed sandbox escape.

## Gotcha 3: This isolation means you have to push and pull manually
This is minor, and an expected behaviour of having the agent work off its own copy of the repo, but changes made by the agent won't show up locally for me, nor will changes merged by me asynchronously show up for the agent. We're working separately on our own cloned versions of the repo. This has implications in the sense that **if I want to tweak a spec locally mid-run, Ralph won't see that**. I have to push, and Ralph's next iteration has to `git pull` before it reads `specs/`. In practice:

- `PROMPT.md` tells Ralph to `git pull` at the start of every iteration.
- I treat spec edits like any other change: commit, push, and let the loop pick them up.
- It's easier for me to think of it not as "my repo with an agent in it" but as a colleague who happens to be very fast and very literal.

```
Mac ──run.sh──▶ container (ralph, firewalled) ──push/PR──▶ GitHub ──CI──▶ master
                   ▲                                                       │
                   └────────────── git pull ───────────────────────────────┘
```

I mean, the whole point of having an agent like this is that it does all the work anyway without intervention, so I doubt this boundary will cause any issues for people. However, it's worth pointing out for cases like mid-run spec edits. 

## What's still not airtight
I'm learning as I go here, so I'm not expecting everything about this approach to be perfect. The following are tradeoffs I feel somewhat uncomfortable about:

- **Ralph can read its own tokens.** Right now, the agent's github and claude tokens sit in env vars, so `env` will print them. The real control is token scoping, but I still really don't like this and intend on changing it ASAP. Possibly using an internal proxy that Ralph routes to but doesn't have any access to himself. Still mining the internet for data on this, more to come. 
- **GitHub is allowed through the firewall,** which makes it a possible route for exfiltration: issues, PR comments, pushes. This kind of can't be helped, but the repo is private, token scope is restricted and the only files in the container are what's been pulled from the repo at startup, so I don't feel *too* badly about this one (once the above token fix is made).

That said, there is a degree of fud that you need to be comfortable with given the minimum required permissions an autonomous model needs to be able to do its job effectively. If you want a stronger boundary, run all of this inside a dedicated VM. For a personal project, the container is enough for me.

## The takeaway
The Ralph loop is only tenish lines. The real work is in the two things around it: **specs** good enough that a goldfish could act on them, and a **sandbox** strong enough that it doesn't matter if that goldfish loses its mind.

Ralph is a sweetheart. I just wouldn't give him the keys to the house.

## Reading 
I did a lot of reading about existing solutions before beginning. I ultimately decided to go from scratch instead using of `/sandbox`, cloning [sandbox-runtime](https://github.com/anthropics/sandbox-runtime), or cloning [devcontainer](https://github.com/anthropics/claude-code/tree/main/.devcontainer). This was mostly for learning purposes and higher customisability. Either way, here's what I read:

- [Anthropic: Making Claude Code more secure and autonomous](https://www.anthropic.com/research/claude-code-sandboxing)
- [Choose a sandbox environment](https://code.claude.com/docs/en/sandbox-environments)
- [Other LLM gateways](https://code.claude.com/docs/en/llm-gateway)
- [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/)
- [11 Tips For AI Coding With Ralph Wiggum](https://www.aihero.dev/tips-for-ai-coding-with-ralph-wiggum)
