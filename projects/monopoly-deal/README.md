# Monopoly Deal AI & RL Arena (Classic "With Mercy" + No Mercy G3071)

High-speed Rust dual-ruleset game engine, C-ABI vectorized environment, PyTorch GPU RL self-play trainer, evolutionary strategy optimizer, and multi-bot championship arena for:
- **Classic Monopoly Deal ("With Mercy")**: Official 106-card deck, 2–5 players.
- **Monopoly Deal: No Mercy (G3071)**: Official 115 playable cards + 15 Debt Chips (3 per player), 2–5 players.

## Quick Commands

```bash
cd projects/monopoly-deal
cargo test --release
cargo build --release
./target/release/md-arena verify
./target/release/md-arena bench
./target/release/md-arena tournament no_mercy 2 200
./target/release/md-arena tournament classic 2 200
./target/release/md-arena train-es no_mercy 2 20 24 40
```

## PyTorch GPU PPO Self-Play

```bash
uv venv && source .venv/bin/activate
uv pip install torch numpy
python python/ppo_selfplay.py --ruleset no_mercy --players 2 --iters 80 --episodes 80 --out checkpoints/ppo_nomercy_2p.mdn1
./target/release/md-arena tournament no_mercy 2 400 --mlp ppo_4090:checkpoints/ppo_nomercy_2p.mdn1
```
