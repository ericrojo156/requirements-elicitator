# Kolebra Elicitator

The Kolebra Elicitator is a desktop app for working out what a piece of software should do. You talk with an agent
that asks questions, reads the files and links you attach, and can survey an existing repository. It writes what you
agree on as requirement files. When you are done, you export them as one file for Kolebra, which turns them into
tickets.

This repository holds the built app, run with Electron from a terminal. There is no installer.

## What you need

- **Node 22 or newer**, with npm.
- **git**, on your PATH.
- **An Anthropic API key** of your own, from the [Anthropic Console](https://console.anthropic.com/). Everything the
  agent does is billed to that key's account. The app shows what each conversation has cost.
- Optional: **ffmpeg**, on your PATH. With it the agent can look at frames of a video you attach.

It has been run on macOS with Apple silicon. Windows, Linux and Intel Macs are expected to work and have not been
tried.

## Install and start

```bash
git clone <this repository's address>
cd kolebra-elicitator
npm install
npm start
```

`npm install` downloads the program the agent runs with (about 300 MB), and the first `npm start` downloads Electron,
so both take a while the first time.

On a first start:

1. Open **Settings** and enter your Anthropic API key. It is stored encrypted with your system's keychain, which may
   ask for your permission once.
2. Open **Projects** and add the repository the requirements are for, or create a new one.
3. Open **Requirements** and start a conversation.

Quit from the app's menu. Only one copy runs at a time; starting it again brings the running one forward.

## Update

```bash
git pull
npm install
npm start
```

Your projects, conversations and settings are kept outside this folder, so they stay as they are.

## Handing the requirements to Kolebra

On the **Requirements** page, **Export for Kolebra** writes one file, named like
`SHOP-requirements-2026-12-06.kolebra-requirements`. Send it to whoever runs Kolebra for the project. It holds the
requirement files, the conversations and their attachments. It holds no key and nothing about where the repository is
on your computer.

**Import…** on the same page takes such a file in, for example to carry on a colleague's conversations. Importing
never deletes anything.

## Where it keeps things

Everything is in one data folder:

| | |
|---|---|
| macOS | `~/Library/Application Support/kolebra-elicitator` |
| Windows | `%APPDATA%\kolebra-elicitator` |
| Linux | `~/.config/kolebra-elicitator` |

Requirement files are kept there, not in your repository. Delete the folder to remove everything the app has saved.

## Letting other agents take part

The app can run a small server on your own computer (`http://127.0.0.1:7864/mcp`, Model Context Protocol) through
which another agent, such as a coding assistant, reads the requirements and joins a conversation. It is off until you
turn it on in **Settings**, and only programs holding the token shown there can connect.

## About this repository

- The `app/` folder is generated. Changes made to it are replaced by the next update, so report a problem or a wish
  to whoever gave you access instead.
- `builtFrom` in `package.json` says which build you have. Please quote it, and the version, when you report a
  problem.
- This repository is private to the people Kolebra Systems has invited. Please do not pass it on.

Copyright © Kolebra Systems.
