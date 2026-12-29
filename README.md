# FLOP miner lookup

An unofficial, read-only lookup for FLOP Testnet miners. Type a miner's SS58 address to see:

- its settled and timed out sessions, settle rate and last payment,
- three ranks: among all live miners, among miners on the same model, and among miners on the same GPU (or cards with similar memory),
- a timeline of its recent sessions with known network incident windows shaded, and how many of its timeouts fell inside them,
- which models miners on the same GPU run, and how each does for them.

Page: https://pavlovicmilan.github.io/flop-lookup/

## How it works

A GitHub Actions job is scheduled every 10 minutes, but GitHub skips many of those and can leave hours between runs. It reads only public data:

- live session offers and each miner's reliability counts from the public session-offer indexer,
- each miner's declared GPU, worker version and recent sessions from FLOPScan (re-read when more than 2 hours old),
- the model list from the gateway and Flop's release list, and the fee multiplier from the chain's public RPC,
- incident windows from public issue reports (`incidents.json`).

It writes `data/lookup.json` and publishes it with the page to GitHub Pages. The page runs in your browser and searches that file. When you look up a miner, it also reads that miner's current offers and session counts live from the public indexer. FLOPScan doesn't allow reads from a web page, so the GPU, worker version and session list are as old as the last job. Nothing is stored in this repository's history except code.

It uses no keys, signs nothing, never asks for a wallet and has no server.

## Limits

- Offers change while the job reads them, so a few can be missed. Ranks are within the miners the job read.
- Sessions are the recent ones FLOPScan lists, not the full history.
- Incident windows come from public issues, miners' own reports on GitHub and one miner's logs. They are not an official record.
- It doesn't explain dispatch decisions and doesn't recommend a model.

## Tips from other miners

The page lists worker changes that lastbubble2035, snoodoodles and vinson-leow shared on flop-labs/network#2952, and one from this repo's owner, credited to each. They are those miners' own local changes, not approved by Flop.

## Related tools

- [flop-miner-doctor](https://github.com/necoweb3/flop-miner-doctor): health checks for a miner right now.
- [flopnode.com](https://flopnode.com/testnet): calibration, fees and earnings per miner.

Not affiliated with Flop Labs. MIT license.
