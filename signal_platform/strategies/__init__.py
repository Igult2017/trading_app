from strategies.vix1 import Vix1Strategy
from strategies.bx_sd import BXStrategy
from strategies.pix import PIXStrategy
from strategies.cx import CXStrategy
from core import strategy_registry

strategy_registry.register(Vix1Strategy())
strategy_registry.register(BXStrategy())
# PIX — BTC/USD + XAU/USD, his skeleton (18 Nov 2026). Signals to the channel only; NOT in autotrade_strategies.
strategy_registry.register(PIXStrategy())
# CX — Chart Pattern Strategy (4HR/1HR patterns → 5M/1M entries)
strategy_registry.register(CXStrategy())
