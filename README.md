# Shareloom app

Desktop app for Shareloom. People pool their machines into **looms**: a loom is a group of machines
that together run one open-weight AI model, and members use that model from their own machine.

Website: https://shareloom-d0d23.web.app (repo: https://github.com/denislavprinov/shareloom)

## Status

Planning done, implementation not started. The design and plans live in the website repo for now:

- Design: `docs/superpowers/specs/2026-10-30-looms-design.md`
- Mockup (design source for this app): `docs/design/shareloom-app-looms.html`
- Plans: `docs/superpowers/plans/2026-10-30-looms-overview.md`, then plans 1–4

## What it will do

- Browse public looms and local-network looms nearby; join private looms by loom ID.
- Create a loom: model, network mode (local network or internet), visibility, participant cap,
  minimum requirements (CPU, GPU, RAM, OS, internet speed).
- Test this machine against a loom's minimums before requesting to join. The owner approves
  every join.
- Serve the loom's model and use it through a chat and a local OpenAI-compatible endpoint.

## Stack

Tauri 2 (Rust) with React, TypeScript and Vite; Firebase Auth, Firestore and Realtime Database;
llama.cpp sidecars; iroh for peer connections; a small self-hosted relay. Node 26.
