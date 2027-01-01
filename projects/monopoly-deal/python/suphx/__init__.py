"""DealSuphx: asymmetric-critic deep RL for Monopoly Deal on top of the Rust engine."""

import os

# Without this the Fortran runtime inside PyTorch aborts on Ctrl-C and Ctrl-Break before Python sees them.
os.environ.setdefault("FOR_DISABLE_CONSOLE_CTRL_HANDLER", "1")
