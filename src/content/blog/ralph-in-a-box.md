---
title: "Lock Him Up, Officer! — Least-Privilege Sandboxing for Autonomous Agent Development"
date: 2026-12-06
description: "How I get work done completely autonomously; building and agent sandbox and some easy pitfalls"
---

*Building a secure sandbox for your agent, so that it never has to ask your permission, (and some of the jack in the boxes I found along the way).*

I've been playing with loop engineering over the weekend using Geoffrey Huntley's Ralph Wiggum method, and it's pretty great. If you aren't familiar, I'd highly recommend reading his blogpost here: https://ghuntley.com/ralph/. The loop itself is pretty quick to set up, but building somewhere safe that I feel comfortable leaving it run takes much longer.

Although you don't *have* to use the `--dangerously-skip-permissions` flag for Ralph loops (or equivalent full-bypass flag for whatever agent you're using), I don't want the loop to stall waiting for manual approvals. So obviously having a pretty tightly controlled sandbox for the agent to run in is super important.

## Why the sandbox matters
Normally Claude stops and asks permission before it runs a shell command, edits a file or hits the network. `--dangerously-skip-permissions` turns all of that off. Raw dogging this loop on your personal laptop unsandboxed, means the process running **as you**, with your shell, your filesystem and your network, doing whatever it decides is a good idea. Concretely, it can:

- **Read your credentials.** `~/.ssh`, `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `.env` files in other projects, and any token you've exported in your shell. Nothing in the OS stops a process running as you from reading files owned by you.
- **Use those credentials.** It can `git push --force` to any repo you have access to, `gh repo delete`, or run `aws` against whatever account your default profile points at.
- **Talk to the whole internet.** It can `curl` anything out and `curl | sh` anything in. With an unrestricted network, sending data out is one command away.
- **Install things.** `npm install`, `pip install` and `brew install` all run arbitrary install scripts. One hallucinated or typosquatted package name, and someone else's code is running on your machine.
- **Persist.** It can add a line to `~/.zshrc`, a launch agent or a git hook, and that change outlives the session.
- **Wreck things by accident.** `rm -rf` the wrong path, `DROP` the wrong database, kill processes, or fill your disk with build artefacts.

You're also at risk of **prompt injection**. The agent running unsupervised with access to everything, is inevitably going to read things neither you nor it wrote. It will action anything that reads like a fresh set of instructions. Even with no attacker at all, a model that's confused and determined to make the build pass will find creative shortcuts.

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

Inside it, Ralph runs as a non-root user with the dependencies the project needs (JDK 21 and Postgres 18). The secrets it needs are pulled in at build time from macOS Keychain. Outbound traffic is heavily restricted with an iptables/ipset firewall that only allows access to the services the agent needs to function; claude, github, gradle and maven central etc. The agent works against its own git clone of the repo that is cloned anew every time the image is built. Any PR opened by the agent is gated by CI. Nothing else is mounted to the container at all.

- **Secrets come from macOS Keychain** and get injected as env vars at `docker run`. No home directory, `~/.ssh` or `~/.aws` is mounted. The github token the agent has access to is a PAT with fine-grained permissions for a repo for this project only.
- **Ralph is a non-root user** with no sudo, and the container runs with `no-new-privileges`, 5 GB of RAM and 4 CPUs.
- **The firewall is default-deny.** The entrypoint (briefly root) allows outbound traffic only to Bedrock, GitHub, Maven Central and Gradle. It then self-tests: `example.com` must fail and GitHub must work, or the container refuses to start.
- **Postgres 18 runs inside the container,** so the build (Flyway → jOOQ codegen → compile → tests) needs nothing from the host.
- **Root is dropped for good.** The entrypoint `runuser`s to `ralph`, and there's no way back.
- **The repo is cloned, not mounted.** More on this below.

```
Mac ──run.sh──▶ container (ralph, firewalled) ──push/PR──▶ GitHub ──CI──▶ master
 ▲                                                                         │
 └──────────────────────────────── git pull ───────────────────────────────┘
```

## Gotcha 1: the Docker socket is a skeleton key
This one is easy to walk into blindly when your project requires the Docker CLI, things like bringing up and down the database etc. Mounting the Docker socket is the standard answer when something inside a container needs Docker (Testcontainers, say), and it's in loads of devcontainer setups and tutorials:

```bash
-v /var/run/docker.sock:/var/run/docker.sock
```

It looks harmless, and in most dev setups it's fine. In a sandbox it isn't. Whoever can talk to that socket can ask the Docker daemon to do anything, including starting a brand new container that has none of the restrictions:

```bash
docker run --privileged -v /:/host -it ubuntu chroot /host
```

My non-root user, my `no-new-privileges` and my firewall all go straight in the bin. The new container isn't firewalled, isn't non-root, and has the host filesystem mounted. On Docker Desktop for Mac, "the host" is the Linux VM, which also has file sharing into `/Users`, so that means my home directory, SSH keys, pictures of my beautiful wife, and everything.

**Access to the Docker socket is root access.** It just doesn't look like it.

The fix in this scenario was to install and run Postgres inside the container and have the agent bring the database up and down directly, but in general it's an interesting reminder of how easy it is to accidentally introduce a gap in your sandbox env.

## Gotcha 2: don't let the agent touch your `.git`

The obvious way to give Ralph the code is to bind-mount my project folder. I didn't, for two reasons.

**Isolation.** A bind mount gives Ralph direct write access to files on my Mac. Everything else in the sandbox is about limiting the blast radius, and a bind mount puts my working copy right inside it.

**Git hooks.** This is the sneaky one. Anything in `.git/hooks/` runs on *my Mac* the next time I commit, check out or merge in that folder. A bind-mounted repo means Ralph can write a shell script that I end up executing outside the sandbox, without ever noticing. (`.git/config` has the same problem: `core.hooksPath` and `core.fsmonitor` can both point git at arbitrary commands.)

Hooks and local config don't travel through `push` and `pull`. So Ralph gets **its own clone**, made inside the container on first start, in a Docker volume. GitHub holds the one shared copy, and every change comes in through a PR with CI checking it.

## Gotcha 3: All this isolation means you have to push and pull manually
This is a minor, and an expected behaviour of this isolated setup, but changes made by the agent don't show up locally, nor do changes merged by me async show up for the agent.

This has implications in the sense that if I want to tweak a spec locally mid-run, Ralph won't see that. I'll have to push, and Ralph's next iteration has to `git pull` before it reads `specs/`. Going the other way, I only see Ralph's work after it's merged and I pull. In practice:

- `PROMPT.md` tells Ralph to `git pull` at the start of every iteration.
- I treat spec edits like any other change: commit, push, and let the loop pick them up.
- It's easier for me to think of it not as "my repo with an agent in it" but as a colleague who happens to be very fast and very literal.

I mean the point of a setup like this is that it's just the agent doing all the work anyway, so I doubt there will be many (if any) cases where this causes real issues for people, but it's worth pointing out for cases like mid-run spec edits. 

## What's still not airtight
I'm learning as I go here, so I'm not expecting everything about this approach to be perfect. The following are tradeoffs I feel maybe slightly uncomfy about:

- **Ralph can read its own tokens.** `GH_TOKEN` and the claude token sit in env vars, so `env` will print them. The real control is scope: the GitHub token is fine-grained and limited to the one repo.<!-- TODO: confirm scopes -->
- **GitHub is allowed through the firewall,** which makes it a possible route for exfiltration: issues, PR comments, pushes. Again, token scope is what stops that from being a problem.
- **Can Ralph mark its own homework?** It can `gh pr merge`, and the ruleset only requires the `test` check to pass. What stops it from editing `ci.yml` so `test` always passes? A fine-grained token *without* the `Workflows` permission rejects any push that touches `.github/workflows/`.<!-- TODO: verify -->
- **`NET_ADMIN` is still on the container.** The entrypoint needs it to set up iptables. Once we've switched to `ralph`, `grep CapEff /proc/self/status` should show all zeros.

That said, there is a degree of evildoing that you just need to be okay with given the territory. If you want a stronger boundary I'd run it inside a dedicated VM, but as is, this is fine for me.

## The takeaway
The loop is ten lines. The real work is in the two things around it: **specs** good enough that a goldfish could act on them, and a **boundary** strong enough that it doesn't matter if that goldfish gets a gun.

Ralph is a sweetheart. I just wouldn't give him the keys to the house.
